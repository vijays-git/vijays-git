import { describe, expect, it } from 'vitest';

import { ModelCatalog, defaultCatalog } from '../src/catalog/index.js';
import { PolicyValidationError } from '../src/errors.js';
import { DEFAULT_POLICY } from '../src/policy/defaults.js';
import {
  applyConfig,
  checkPolicy,
  mergePolicy,
  parseConfig,
  parseConfigText,
} from '../src/policy/load.js';
import type { RoutingPolicy } from '../src/policy/types.js';
import { estimateCost, estimateLatencyMs, estimateTokens, formatUsd } from '../src/cost.js';
import { buildTestCatalog, testModel } from './helpers.js';

describe('mergePolicy', () => {
  it('returns the base policy when there is no overlay', () => {
    expect(mergePolicy(DEFAULT_POLICY, undefined)).toBe(DEFAULT_POLICY);
  });

  it('merges scalars and nested defaults without dropping siblings', () => {
    const merged = mergePolicy(DEFAULT_POLICY, {
      name: 'tenant-a',
      defaults: { expectedOutputTokens: 250 },
    });
    expect(merged.name).toBe('tenant-a');
    expect(merged.defaults.expectedOutputTokens).toBe(250);
    expect(merged.defaults.outputTokenReserve).toBe(
      DEFAULT_POLICY.defaults.outputTokenReserve,
    );
  });

  it('merges weight profiles per dimension', () => {
    const merged = mergePolicy(DEFAULT_POLICY, {
      weightProfiles: { cost: { cost: 0.9 } },
    });
    expect(merged.weightProfiles.cost.cost).toBe(0.9);
    expect(merged.weightProfiles.cost.quality).toBe(
      DEFAULT_POLICY.weightProfiles.cost.quality,
    );
    expect(merged.weightProfiles.quality).toEqual(DEFAULT_POLICY.weightProfiles.quality);
  });

  it('field-merges an existing task and adds new ones', () => {
    const merged = mergePolicy(DEFAULT_POLICY, {
      tasks: {
        'code-completion': { minQuality: 90 },
        'my-custom-task': { priority: 'cost' },
      },
    });
    expect(merged.tasks['code-completion']!.minQuality).toBe(90);
    // Untouched sibling fields survive.
    expect(merged.tasks['code-completion']!.priority).toBe('latency');
    expect(merged.tasks['my-custom-task']!.priority).toBe('cost');
    // Other tasks are untouched.
    expect(merged.tasks['refactor']).toEqual(DEFAULT_POLICY.tasks['refactor']);
  });

  it('replaces array fields rather than concatenating them', () => {
    const base: RoutingPolicy = { ...DEFAULT_POLICY, blockedModels: ['a', 'b'] };
    const merged = mergePolicy(base, { blockedModels: ['c'] });
    expect(merged.blockedModels).toEqual(['c']);
  });

  it('merges resilience sub-objects independently', () => {
    const merged = mergePolicy(DEFAULT_POLICY, {
      resilience: { maxCandidates: 5, backoff: { baseDelayMs: 42 } },
    });
    expect(merged.resilience.maxCandidates).toBe(5);
    expect(merged.resilience.backoff.baseDelayMs).toBe(42);
    expect(merged.resilience.backoff.factor).toBe(
      DEFAULT_POLICY.resilience.backoff.factor,
    );
    expect(merged.resilience.breaker).toEqual(DEFAULT_POLICY.resilience.breaker);
  });

  it('does not mutate the base policy', () => {
    const snapshot = JSON.stringify(DEFAULT_POLICY);
    mergePolicy(DEFAULT_POLICY, {
      name: 'x',
      tasks: { chat: { minQuality: 1 } },
      weightProfiles: { cost: { cost: 0 } },
    });
    expect(JSON.stringify(DEFAULT_POLICY)).toBe(snapshot);
  });
});

describe('config validation', () => {
  it('accepts a minimal valid config', () => {
    expect(() => parseConfig({ policy: { name: 'ok' } })).not.toThrow();
  });

  it('rejects an unknown key rather than ignoring it', () => {
    expect(() => parseConfig({ policy: { nmae: 'typo' } })).toThrowError(
      PolicyValidationError,
    );
  });

  it('rejects an out-of-range quality floor', () => {
    expect(() =>
      parseConfig({ policy: { tasks: { chat: { minQuality: 500 } } } }),
    ).toThrowError(PolicyValidationError);
  });

  it('rejects an unknown capability', () => {
    expect(() =>
      parseConfig({
        policy: { tasks: { chat: { requiredCapabilities: ['telepathy'] } } },
      }),
    ).toThrowError(PolicyValidationError);
  });

  it('rejects an unknown provider', () => {
    expect(() => parseConfig({ policy: { blockedProviders: ['skynet'] } })).toThrowError(
      PolicyValidationError,
    );
  });

  it('reports the offending path in the error message', () => {
    try {
      parseConfig({ policy: { tasks: { chat: { minQuality: -1 } } } });
      expect.unreachable();
    } catch (err) {
      expect((err as PolicyValidationError).issues.join()).toContain(
        'policy.tasks.chat.minQuality',
      );
    }
  });

  it('parses YAML', () => {
    const config = parseConfigText(
      ['policy:', '  name: from-yaml', '  defaultPriority: cost'].join('\n'),
      'policy.yaml',
    );
    expect(config.policy?.name).toBe('from-yaml');
    expect(config.policy?.defaultPriority).toBe('cost');
  });

  it('parses JSON', () => {
    const config = parseConfigText('{"policy":{"name":"from-json"}}', 'policy.json');
    expect(config.policy?.name).toBe('from-json');
  });

  it('surfaces a parse failure as a PolicyValidationError', () => {
    expect(() => parseConfigText('{not json', 'policy.json')).toThrowError(
      PolicyValidationError,
    );
  });

  it('rejects a non-object top level', () => {
    expect(() => parseConfigText('[1,2,3]', 'policy.json')).toThrowError(
      PolicyValidationError,
    );
  });
});

describe('applyConfig', () => {
  it('applies a policy overlay and a catalog price patch together', () => {
    const { policy, catalog } = applyConfig(
      {
        policy: { name: 'overlaid', blockedProviders: ['openrouter'] },
        catalog: [{ id: 'anthropic/claude-sonnet-5', pricing: { inputPerMTok: 1.23 } }],
        pricingAsOf: '2026-07-20',
      },
      { baseCatalog: defaultCatalog },
    );

    expect(policy.name).toBe('overlaid');
    expect(policy.blockedProviders).toEqual(['openrouter']);
    const patched = catalog.require('anthropic/claude-sonnet-5');
    expect(patched.pricing.inputPerMTok).toBe(1.23);
    // Unpatched sibling fields survive the merge.
    expect(patched.pricing.outputPerMTok).toBe(15);
    expect(patched.contextWindow).toBe(1_000_000);
    expect(catalog.pricingAsOf).toBe('2026-07-20');
  });

  it('updates catalog metadata without a catalog patch', () => {
    const { catalog } = applyConfig({ catalogVersion: 'ops-1' });
    expect(catalog.version).toBe('ops-1');
    expect(catalog.size()).toBe(defaultCatalog.size());
  });

  it('leaves the default catalog untouched', () => {
    const before = defaultCatalog.require('anthropic/claude-sonnet-5').pricing.inputPerMTok;
    applyConfig({
      catalog: [{ id: 'anthropic/claude-sonnet-5', pricing: { inputPerMTok: 99 } }],
    });
    expect(defaultCatalog.require('anthropic/claude-sonnet-5').pricing.inputPerMTok).toBe(
      before,
    );
  });
});

describe('ModelCatalog', () => {
  it('rejects duplicate model IDs', () => {
    expect(() => new ModelCatalog([testModel({ id: 'x' }), testModel({ id: 'x' })])).toThrow(
      /Duplicate model id/,
    );
  });

  it('requires a complete descriptor when an overlay adds a new model', () => {
    expect(() =>
      defaultCatalog.withOverlay([{ id: 'brand/new', pricing: { inputPerMTok: 1, outputPerMTok: 2 } }]),
    ).toThrow(/missing required field/);
  });

  it('requires an id on every overlay entry', () => {
    expect(() => defaultCatalog.withOverlay([{ displayName: 'nameless' }])).toThrow(
      /must include an "id"/,
    );
  });

  it('filters by capability, tier and context window', () => {
    const catalog = buildTestCatalog();
    expect(catalog.filter({ capability: 'tools' }).map((m) => m.id)).toEqual([
      'test/mid',
      'test/premium-slow',
    ]);
    expect(catalog.filter({ tier: 'economy' }).map((m) => m.id)).toEqual([
      'test/cheap-fast',
    ]);
    expect(catalog.filter({ minContextWindow: 500_000 }).map((m) => m.id)).toEqual([
      'test/premium-slow',
    ]);
  });

  it('excludes deprecated models unless asked', () => {
    const catalog = new ModelCatalog([
      testModel({ id: 'live' }),
      testModel({ id: 'old', deprecated: true }),
    ]);
    expect(catalog.filter().map((m) => m.id)).toEqual(['live']);
    expect(catalog.filter({ includeDeprecated: true })).toHaveLength(2);
  });

  it('throws a typed error for an unknown model', () => {
    expect(() => defaultCatalog.require('nope/nope')).toThrow(/not present in the catalog/);
  });
});

describe('checkPolicy', () => {
  const catalog = buildTestCatalog();

  it('passes a coherent policy', () => {
    const policy: RoutingPolicy = {
      ...DEFAULT_POLICY,
      tasks: { chat: { allowedModels: ['test/mid'] } },
    };
    expect(checkPolicy(policy, catalog).errors).toEqual([]);
  });

  it('errors on a dangling allowedModels reference', () => {
    const policy: RoutingPolicy = {
      ...DEFAULT_POLICY,
      tasks: { chat: { allowedModels: ['test/ghost'] } },
    };
    expect(checkPolicy(policy, catalog).errors.join()).toContain('unknown model');
  });

  it('errors on a dangling pinnedModel', () => {
    const policy: RoutingPolicy = {
      ...DEFAULT_POLICY,
      tasks: { chat: { pinnedModel: 'test/ghost' } },
    };
    expect(checkPolicy(policy, catalog).errors.join()).toContain('pinnedModel');
  });

  it('errors when allow and deny lists contradict', () => {
    const policy: RoutingPolicy = {
      ...DEFAULT_POLICY,
      tasks: { chat: { allowedModels: ['test/mid'], deniedModels: ['test/mid'] } },
    };
    expect(checkPolicy(policy, catalog).errors.join()).toContain('both');
  });

  it('errors when a task can never be satisfied by any catalog model', () => {
    const policy: RoutingPolicy = {
      ...DEFAULT_POLICY,
      tasks: { chat: { requiredCapabilities: ['vision'] } },
    };
    expect(checkPolicy(policy, catalog).errors.join()).toContain('no feasible model');
  });

  it('errors on an all-zero weight profile', () => {
    const policy: RoutingPolicy = {
      ...DEFAULT_POLICY,
      tasks: {},
      weightProfiles: {
        ...DEFAULT_POLICY.weightProfiles,
        cost: {
          quality: 0,
          cost: 0,
          latency: 0,
          capability: 0,
          affinity: 0,
          health: 0,
        },
      },
    };
    expect(checkPolicy(policy, catalog).errors.join()).toContain('summing to 0');
  });

  it('errors when maxDelayMs is below baseDelayMs', () => {
    const policy: RoutingPolicy = {
      ...DEFAULT_POLICY,
      tasks: {},
      resilience: {
        ...DEFAULT_POLICY.resilience,
        backoff: { ...DEFAULT_POLICY.resilience.backoff, maxDelayMs: 1 },
      },
    };
    expect(checkPolicy(policy, catalog).errors.join()).toContain('maxDelayMs');
  });

  it('warns when total attempts cannot cover per-candidate retries', () => {
    const policy: RoutingPolicy = {
      ...DEFAULT_POLICY,
      tasks: {},
      resilience: {
        ...DEFAULT_POLICY.resilience,
        maxAttemptsPerCandidate: 4,
        maxTotalAttempts: 2,
      },
    };
    expect(checkPolicy(policy, catalog).warnings.join()).toContain('maxTotalAttempts');
  });

  it('warns about catalog entries with unverified pricing', () => {
    const withUnverified = new ModelCatalog([
      testModel({ id: 'test/only', pricingUnverified: true }),
    ]);
    const policy: RoutingPolicy = { ...DEFAULT_POLICY, tasks: {} };
    expect(checkPolicy(policy, withUnverified).warnings.join()).toContain(
      'unverified pricing',
    );
  });

  it('warns when catalog pricing is stale', () => {
    const policy: RoutingPolicy = { ...DEFAULT_POLICY, tasks: {} };
    const result = checkPolicy(policy, catalog, {
      today: '2027-01-01',
      maxPricingAgeDays: 30,
    });
    expect(result.warnings.join()).toContain('stale prices');
  });

  it('validates the shipped default policy against the shipped catalog', () => {
    const result = checkPolicy(DEFAULT_POLICY, defaultCatalog);
    expect(result.errors).toEqual([]);
  });
});

describe('cost and token estimation', () => {
  it('estimates code tokens more densely than prose', () => {
    const text = 'a'.repeat(1_000);
    expect(estimateTokens(text, 'code')).toBeGreaterThan(estimateTokens(text, 'prose'));
  });

  it('returns 0 tokens for empty input', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('computes cost from per-MTok pricing', () => {
    const model = testModel({
      id: 'm',
      pricing: { inputPerMTok: 10, outputPerMTok: 100 },
    });
    const cost = estimateCost(model, {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cachedInputTokens: 0,
    });
    expect(cost.inputUsd).toBe(10);
    expect(cost.outputUsd).toBe(100);
    expect(cost.totalUsd).toBe(110);
  });

  it('bills cached input at the cached rate when published', () => {
    const model = testModel({
      id: 'm',
      pricing: { inputPerMTok: 10, outputPerMTok: 0, cachedInputPerMTok: 1 },
    });
    const cost = estimateCost(model, {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedInputTokens: 1_000_000,
    });
    expect(cost.totalUsd).toBeCloseTo(1, 10);
  });

  it('assumes no cache discount when the model publishes no cached rate', () => {
    const model = testModel({ id: 'm', pricing: { inputPerMTok: 10, outputPerMTok: 0 } });
    const cost = estimateCost(model, {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedInputTokens: 1_000_000,
    });
    expect(cost.totalUsd).toBeCloseTo(10, 10);
  });

  it('estimates latency as ttft plus streamed generation', () => {
    const model = testModel({
      id: 'm',
      latency: { class: 'medium', ttftMs: 500, tokensPerSecond: 100 },
    });
    expect(estimateLatencyMs(model, 200)).toBe(2_500);
  });

  it('formats sub-cent amounts without collapsing to zero', () => {
    expect(formatUsd(0)).toBe('$0');
    expect(formatUsd(0.000123)).toBe('$0.000123');
    expect(formatUsd(0.5)).toBe('$0.5000');
    expect(formatUsd(12.3456)).toBe('$12.35');
  });
});

describe('shipped catalog integrity', () => {
  it('has unique, provider-prefixed IDs', () => {
    for (const model of defaultCatalog.all()) {
      expect(model.id.startsWith(`${model.provider}/`)).toBe(true);
    }
  });

  it('has a positive output cap no larger than the context window', () => {
    for (const model of defaultCatalog.all()) {
      expect(model.maxOutputTokens).toBeGreaterThan(0);
      expect(model.maxOutputTokens).toBeLessThanOrEqual(model.contextWindow);
    }
  });

  it('prices output at least as high as input', () => {
    for (const model of defaultCatalog.all()) {
      expect(model.pricing.outputPerMTok).toBeGreaterThanOrEqual(
        model.pricing.inputPerMTok,
      );
    }
  });

  it('keeps quality scores within 0-100', () => {
    for (const model of defaultCatalog.all()) {
      for (const value of Object.values(model.quality)) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(100);
      }
    }
  });

  it('flags every non-Anthropic entry as pricing-unverified', () => {
    for (const model of defaultCatalog.all()) {
      if (model.provider === 'anthropic') {
        expect(model.pricingUnverified).toBeUndefined();
      } else {
        expect(model.pricingUnverified).toBe(true);
      }
    }
  });

  it('covers every supported provider', () => {
    const providers = new Set(defaultCatalog.all().map((m) => m.provider));
    expect(providers).toEqual(
      new Set(['anthropic', 'openai', 'azure-openai', 'google', 'openrouter']),
    );
  });
});
