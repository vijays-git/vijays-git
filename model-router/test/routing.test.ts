import { describe, expect, it } from 'vitest';

import { NoEligibleModelError } from '../src/errors.js';
import { DEFAULT_POLICY } from '../src/policy/defaults.js';
import type { RoutingPolicy } from '../src/policy/types.js';
import { ModelRouter } from '../src/routing/router.js';
import type { HealthProvider, RoutingRequest } from '../src/types.js';
import { buildTestCatalog } from './helpers.js';

const catalog = buildTestCatalog();

/** A minimal policy with no task opinions, so tests control every input. */
const bare: RoutingPolicy = {
  ...DEFAULT_POLICY,
  name: 'test',
  version: '0.0.0',
  tasks: {},
};

function router(policy: RoutingPolicy = bare, health?: HealthProvider): ModelRouter {
  return new ModelRouter({ catalog, policy, health });
}

const base: RoutingRequest = { taskType: 'chat', estimatedInputTokens: 1_000 };

describe('priority selects the intended trade-off', () => {
  it('cost priority picks the cheapest model', () => {
    const d = router().route({ ...base, priority: 'cost' });
    expect(d.selected.model.id).toBe('test/cheap-fast');
  });

  it('latency priority picks the fastest model', () => {
    const d = router().route({ ...base, priority: 'latency' });
    expect(d.selected.model.id).toBe('test/cheap-fast');
  });

  it('quality priority picks the highest-quality model', () => {
    const d = router().route({ ...base, priority: 'quality' });
    expect(d.selected.model.id).toBe('test/premium-slow');
  });

  it('ranks every eligible candidate, forming the failover chain', () => {
    const d = router().route({ ...base, priority: 'quality' });
    expect(d.candidates).toHaveLength(3);
    expect(d.candidates.map((c) => c.rank)).toEqual([1, 2, 3]);
    expect(d.candidates[0]).toBe(d.selected);
  });

  it('scores descend monotonically down the ranking', () => {
    const d = router().route({ ...base, priority: 'balanced' });
    const scores = d.candidates.map((c) => c.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });
});

describe('determinism', () => {
  it('produces an identical ranking across repeated calls', () => {
    const r = router();
    const a = r.route({ ...base, priority: 'balanced' });
    const b = r.route({ ...base, priority: 'balanced' });
    expect(b.candidates.map((c) => c.model.id)).toEqual(
      a.candidates.map((c) => c.model.id),
    );
    expect(b.candidates.map((c) => c.score)).toEqual(a.candidates.map((c) => c.score));
  });

  it('breaks exact score ties deterministically via the tie-breaker chain', () => {
    // Zero every weight but affinity so all three models score identically,
    // forcing the tie-breaker chain (cost-asc first) to decide.
    const d = router().route({
      ...base,
      weights: {
        quality: 0,
        cost: 0,
        latency: 0,
        capability: 0,
        affinity: 1,
        health: 0,
      },
    });
    expect(d.candidates.map((c) => c.score)).toEqual([1, 1, 1]);
    expect(d.candidates.map((c) => c.model.id)).toEqual([
      'test/cheap-fast',
      'test/mid',
      'test/premium-slow',
    ]);
  });
});

describe('hard constraints are enforced, not traded away', () => {
  it('rejects models lacking a required capability', () => {
    const d = router().route({ ...base, priority: 'cost', requiredCapabilities: ['tools'] });
    expect(d.selected.model.id).not.toBe('test/cheap-fast');
    expect(d.rejected).toEqual([
      expect.objectContaining({
        modelId: 'test/cheap-fast',
        reason: 'missing-required-capability',
      }),
    ]);
  });

  it('rejects models whose context window cannot fit input + output + reserve', () => {
    // (150_000 input + 2_000 output + 1_024 reserve) / 0.9 utilization = 170_027
    // required, so the 100k-context model is out and the 200k one still fits.
    const d = router().route({
      taskType: 'chat',
      estimatedInputTokens: 150_000,
      expectedOutputTokens: 2_000,
    });
    expect(d.rejected).toEqual([
      expect.objectContaining({
        modelId: 'test/cheap-fast',
        reason: 'context-window-too-small',
      }),
    ]);
    expect(d.candidates.map((c) => c.model.id)).toContain('test/mid');
  });

  it('rejects models whose output cap is below the expected completion', () => {
    const d = router().route({ ...base, expectedOutputTokens: 20_000, priority: 'cost' });
    expect(d.selected.model.id).toBe('test/premium-slow');
    const reasons = new Set(d.rejected.map((r) => r.reason));
    expect(reasons.has('output-cap-too-small')).toBe(true);
  });

  it('enforces a cost ceiling even under quality priority', () => {
    const d = router().route({
      ...base,
      priority: 'quality',
      expectedOutputTokens: 1_000,
      maxCostPerRequestUsd: 0.005,
    });
    expect(d.selected.estimatedCostUsd).toBeLessThanOrEqual(0.005);
    expect(d.rejected.map((r) => r.reason)).toContain('over-cost-budget');
  });

  it('enforces a latency ceiling even under quality priority', () => {
    // At 200 output tokens: cheap-fast ~1200ms, mid ~2800ms, premium ~7500ms.
    // A 5s ceiling excludes the highest-quality model despite quality priority.
    const d = router().route({
      ...base,
      priority: 'quality',
      expectedOutputTokens: 200,
      maxLatencyMs: 5_000,
    });
    expect(d.selected.model.id).toBe('test/mid');
    expect(d.selected.estimatedLatencyMs).toBeLessThanOrEqual(5_000);
    expect(d.rejected).toEqual([
      expect.objectContaining({
        modelId: 'test/premium-slow',
        reason: 'over-latency-budget',
      }),
    ]);
  });

  it('enforces a minimum quality floor on the task-relevant dimension', () => {
    const d = router().route({ ...base, priority: 'cost', minQuality: 84 });
    expect(d.selected.effectiveQuality).toBeGreaterThanOrEqual(84);
    expect(d.rejected).toEqual([
      expect.objectContaining({ modelId: 'test/cheap-fast', reason: 'below-min-quality' }),
    ]);
  });

  it('throws NoEligibleModelError carrying every rejection reason', () => {
    expect(() =>
      router().route({ ...base, requiredCapabilities: ['vision'] }),
    ).toThrowError(NoEligibleModelError);

    try {
      router().route({ ...base, requiredCapabilities: ['vision'] });
    } catch (err) {
      const e = err as NoEligibleModelError;
      expect(e.rejected).toHaveLength(3);
      expect(new Set(e.rejected.map((r) => r.reason))).toEqual(
        new Set(['missing-required-capability']),
      );
    }
  });

  it('tryRoute returns undefined instead of throwing', () => {
    expect(router().tryRoute({ ...base, requiredCapabilities: ['vision'] })).toBeUndefined();
  });
});

describe('exclusions, pins and provider preferences', () => {
  it('honours excluded models', () => {
    const d = router().route({
      ...base,
      priority: 'cost',
      excludedModels: ['test/cheap-fast'],
    });
    expect(d.selected.model.id).toBe('test/mid');
    expect(d.rejected).toEqual([
      expect.objectContaining({
        modelId: 'test/cheap-fast',
        reason: 'model-blocked-by-policy',
      }),
    ]);
  });

  it('honours excluded providers', () => {
    const d = router().route({
      ...base,
      priority: 'quality',
      excludedProviders: ['google'],
    });
    expect(d.selected.model.id).toBe('test/mid');
  });

  it('a pinned model wins even against a better-scoring alternative', () => {
    const d = router().route({ ...base, priority: 'cost', pinnedModel: 'test/premium-slow' });
    expect(d.selected.model.id).toBe('test/premium-slow');
    expect(d.candidates).toHaveLength(1);
    expect(d.rejected.map((r) => r.reason)).toEqual([
      'pinned-model-mismatch',
      'pinned-model-mismatch',
    ]);
  });

  it('a pinned model that fails a hard constraint is still rejected', () => {
    expect(() =>
      router().route({
        ...base,
        pinnedModel: 'test/cheap-fast',
        requiredCapabilities: ['tools'],
      }),
    ).toThrowError(NoEligibleModelError);
  });

  it('preferred providers act as a soft bonus by default', () => {
    // Under balanced weights, cheap-fast normally wins; preferring google
    // should lift premium-slow's affinity without overriding hard limits.
    const withoutPreference = router().route({ ...base, priority: 'balanced' });
    const withPreference = router().route({
      ...base,
      priority: 'balanced',
      preferredProviders: ['google'],
    });
    const premiumBefore = withoutPreference.candidates.find(
      (c) => c.model.id === 'test/premium-slow',
    )!;
    const premiumAfter = withPreference.candidates.find(
      (c) => c.model.id === 'test/premium-slow',
    )!;
    expect(premiumAfter.components.affinity).toBeGreaterThan(
      premiumBefore.components.affinity - 1e-9,
    );
    expect(premiumAfter.components.affinity).toBe(1);
  });

  it('restrictToPreferredProviders makes the preference a hard allow-list', () => {
    const d = router().route({
      ...base,
      priority: 'cost',
      preferredProviders: ['google'],
      restrictToPreferredProviders: true,
    });
    expect(d.candidates.map((c) => c.model.id)).toEqual(['test/premium-slow']);
    expect(d.rejected.map((r) => r.reason)).toEqual([
      'not-in-preferred-providers',
      'not-in-preferred-providers',
    ]);
  });
});

describe('policy-level blocks', () => {
  it('blocks providers listed in the policy', () => {
    const policy: RoutingPolicy = { ...bare, blockedProviders: ['google'] };
    const d = router(policy).route({ ...base, priority: 'quality' });
    expect(d.selected.model.id).toBe('test/mid');
    expect(d.rejected).toEqual([
      expect.objectContaining({ reason: 'provider-blocked-by-policy' }),
    ]);
  });

  it('restricts to a task allow-list', () => {
    const policy: RoutingPolicy = {
      ...bare,
      tasks: { chat: { allowedModels: ['test/mid'] } },
    };
    const d = router(policy).route({ ...base, priority: 'cost' });
    expect(d.selected.model.id).toBe('test/mid');
    expect(d.rejected.map((r) => r.reason)).toContain('not-in-allowed-models');
  });

  it('restricts to allowed tiers', () => {
    const policy: RoutingPolicy = {
      ...bare,
      tasks: { chat: { allowedTiers: ['economy'] } },
    };
    const d = router(policy).route({ ...base, priority: 'quality' });
    expect(d.selected.model.id).toBe('test/cheap-fast');
  });
});

describe('constraint precedence', () => {
  it('a request may tighten but not loosen a task cost ceiling', () => {
    const policy: RoutingPolicy = {
      ...bare,
      tasks: { chat: { maxCostPerRequestUsd: 0.01 } },
    };
    const resolved = router(policy).resolve({ ...base, maxCostPerRequestUsd: 100 });
    expect(resolved.maxCostPerRequestUsd).toBe(0.01);
  });

  it('a request may raise but not lower a task quality floor', () => {
    const policy: RoutingPolicy = { ...bare, tasks: { chat: { minQuality: 80 } } };
    const resolved = router(policy).resolve({ ...base, minQuality: 10 });
    expect(resolved.minQuality).toBe(80);
  });

  it('request weights override task weights, which override the profile', () => {
    const policy: RoutingPolicy = {
      ...bare,
      tasks: { chat: { priority: 'cost', weights: { cost: 10 } } },
    };
    const fromTask = router(policy).resolve({ taskType: 'chat' });
    const fromRequest = router(policy).resolve({ taskType: 'chat', weights: { cost: 0 } });
    expect(fromTask.weights.cost).toBeGreaterThan(fromRequest.weights.cost);
    expect(fromRequest.weights.cost).toBe(0);
  });

  it('normalizes weights to sum to 1', () => {
    const resolved = router().resolve({
      ...base,
      weights: { quality: 3, cost: 1, latency: 0, capability: 0, affinity: 0, health: 0 },
    });
    const total = Object.values(resolved.weights).reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(1, 10);
    expect(resolved.weights.quality).toBeCloseTo(0.75, 10);
  });

  it('drops a hard-required capability from the preferred set', () => {
    const resolved = router().resolve({
      ...base,
      requiredCapabilities: ['tools'],
      preferredCapabilities: ['tools', 'reasoning'],
    });
    expect(resolved.preferredCapabilities).toEqual(['reasoning']);
  });
});

describe('token handling', () => {
  it('estimates input tokens from a prompt and marks them estimated', () => {
    const d = router().route({ taskType: 'chat', prompt: 'x'.repeat(4_000) });
    expect(d.tokens.inputEstimated).toBe(true);
    expect(d.tokens.inputTokens).toBeGreaterThan(500);
  });

  it('prefers a supplied token count over the prompt heuristic', () => {
    const d = router().route({
      taskType: 'chat',
      prompt: 'x'.repeat(4_000),
      estimatedInputTokens: 42,
    });
    expect(d.tokens.inputTokens).toBe(42);
    expect(d.tokens.inputEstimated).toBe(false);
  });

  it('caps cached input tokens at the input token count', () => {
    const d = router().route({
      taskType: 'chat',
      estimatedInputTokens: 100,
      cachedInputTokens: 500,
    });
    expect(d.tokens.cachedInputTokens).toBe(100);
  });

  it('cached input tokens lower the estimated cost for a caching model', () => {
    const uncached = router().route({
      taskType: 'chat',
      estimatedInputTokens: 100_000,
      expectedOutputTokens: 100,
      pinnedModel: 'test/premium-slow',
    });
    const cached = router().route({
      taskType: 'chat',
      estimatedInputTokens: 100_000,
      cachedInputTokens: 90_000,
      expectedOutputTokens: 100,
      pinnedModel: 'test/premium-slow',
    });
    expect(cached.selected.estimatedCostUsd).toBeLessThan(uncached.selected.estimatedCostUsd);
  });
});

describe('health integration', () => {
  it('removes candidates whose circuit is open', () => {
    const health: HealthProvider = {
      isAvailable: (id) => id !== 'test/cheap-fast',
      healthScore: () => 1,
    };
    const d = router(bare, health).route({ ...base, priority: 'cost' });
    expect(d.selected.model.id).toBe('test/mid');
    expect(d.rejected).toEqual([
      expect.objectContaining({ modelId: 'test/cheap-fast', reason: 'circuit-open' }),
    ]);
  });

  it('degraded health lowers a candidate score without excluding it', () => {
    const health: HealthProvider = {
      isAvailable: () => true,
      healthScore: (id) => (id === 'test/cheap-fast' ? 0.25 : 1),
    };
    const d = router(bare, health).route({ ...base, priority: 'balanced' });
    const degraded = d.candidates.find((c) => c.model.id === 'test/cheap-fast')!;
    expect(degraded.components.health).toBe(0.25);
    expect(degraded.notes.join(' ')).toContain('degraded health');
  });

  it('a zero health score excludes the candidate', () => {
    const health: HealthProvider = {
      isAvailable: () => true,
      healthScore: (id) => (id === 'test/cheap-fast' ? 0 : 1),
    };
    const d = router(bare, health).route({ ...base, priority: 'cost' });
    expect(d.rejected).toEqual([
      expect.objectContaining({ modelId: 'test/cheap-fast', reason: 'unhealthy' }),
    ]);
  });
});

describe('decision metadata', () => {
  it('carries policy, catalog and request identifiers', () => {
    const d = router().route({ ...base, requestId: 'req-123' });
    expect(d.requestId).toBe('req-123');
    expect(d.policyName).toBe('test');
    expect(d.catalogVersion).toBe('test-catalog');
  });

  it('records a non-empty, human-readable trace', () => {
    const d = router().route(base);
    expect(d.trace.length).toBeGreaterThan(3);
    expect(d.trace.join('\n')).toContain('Selected test/');
  });

  it('sums score contributions to the total score', () => {
    const d = router().route({ ...base, priority: 'balanced' });
    for (const c of d.candidates) {
      const sum = Object.values(c.contributions).reduce((a, b) => a + b, 0);
      expect(sum).toBeCloseTo(c.score, 10);
    }
  });
});

describe('shipped default policy sanity', () => {
  const production = new ModelRouter();

  it('routes code-completion to a fast, cheap model', () => {
    const d = production.route({ taskType: 'code-completion', estimatedInputTokens: 2_000 });
    expect(d.selected.model.tier).not.toBe('frontier');
    expect(d.selected.estimatedLatencyMs).toBeLessThanOrEqual(1_200);
  });

  it('routes a large agentic refactor to a frontier, tool-capable model', () => {
    const d = production.route({
      taskType: 'refactor',
      estimatedInputTokens: 180_000,
      requiredCapabilities: ['tools', 'streaming'],
    });
    expect(d.selected.model.capabilities).toContain('tools');
    expect(d.selected.model.contextWindow).toBeGreaterThanOrEqual(200_000);
  });

  it('routes commit-message generation to an economy-tier model', () => {
    const d = production.route({ taskType: 'commit-message', estimatedInputTokens: 1_500 });
    expect(['economy', 'balanced']).toContain(d.selected.model.tier);
  });

  it('falls back to policy defaults for an unknown task type', () => {
    const d = production.route({ taskType: 'something-nobody-configured' });
    expect(d.priority).toBe('balanced');
    expect(d.trace[0]).toContain('no task policy');
  });
});
