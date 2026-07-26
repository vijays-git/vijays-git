import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { main } from '../src/cli/index.js';

let out: string[];
let err: string[];

beforeEach(() => {
  out = [];
  err = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    err.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const stdout = () => out.join('');
const stderr = () => err.join('');

function tempFile(name: string, contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'model-router-test-'));
  const path = join(dir, name);
  writeFileSync(path, contents, 'utf8');
  return path;
}

describe('help', () => {
  it('prints usage with no arguments', () => {
    expect(main([])).toBe(0);
    expect(stdout()).toContain('model-router — routing policy dry-run harness');
  });

  it('exits 2 on an unknown command', () => {
    expect(main(['frobnicate'])).toBe(2);
    expect(stderr()).toContain('Unknown command');
  });
});

describe('route', () => {
  it('reports a decision for a valid request', () => {
    expect(main(['route', '--task', 'code-generation', '--input-tokens', '4000'])).toBe(0);
    const text = stdout();
    expect(text).toContain('Routing decision');
    expect(text).toContain('Selected');
    expect(text).toContain('Ranked candidates');
    expect(text).toContain('Trace');
  });

  it('omits the trace with --no-trace', () => {
    main(['route', '--task', 'chat', '--input-tokens', '100', '--no-trace']);
    expect(stdout()).not.toContain('\nTrace\n');
  });

  it('emits JSON with --json', () => {
    expect(main(['route', '--task', 'chat', '--input-tokens', '100', '--json'])).toBe(0);
    const parsed = JSON.parse(stdout());
    expect(parsed.selected.model.id).toBeTypeOf('string');
    expect(parsed.candidates.length).toBeGreaterThan(0);
  });

  it('requires --task', () => {
    expect(main(['route'])).toBe(2);
    expect(stderr()).toContain('--task');
  });

  it('rejects a non-numeric numeric flag', () => {
    expect(main(['route', '--task', 'chat', '--input-tokens', 'lots'])).toBe(2);
    expect(stderr()).toContain('must be a number');
  });

  it('rejects an invalid priority', () => {
    expect(main(['route', '--task', 'chat', '--priority', 'vibes'])).toBe(2);
    expect(stderr()).toContain('--priority must be one of');
  });

  it('exits 1 and lists rejections when nothing is eligible', () => {
    expect(
      main(['route', '--task', 'chat', '--input-tokens', '100', '--max-cost', '0.0000001']),
    ).toBe(1);
    expect(stderr()).toContain('No eligible model');
    expect(stderr()).toContain('over-cost-budget');
  });

  it('honours a cost priority', () => {
    main(['route', '--task', 'chat', '--input-tokens', '5000', '--priority', 'cost', '--json']);
    const parsed = JSON.parse(stdout());
    expect(parsed.priority).toBe('cost');
    expect(parsed.selected.model.tier).toBe('economy');
  });

  it('reads a prompt from a file', () => {
    const path = tempFile('prompt.txt', 'function add(a, b) { return a + b; }\n'.repeat(50));
    main(['route', '--task', 'code-edit', '--prompt-file', path, '--json']);
    const parsed = JSON.parse(stdout());
    expect(parsed.tokens.inputEstimated).toBe(true);
    expect(parsed.tokens.inputTokens).toBeGreaterThan(100);
  });

  it('applies a config overlay', () => {
    const path = tempFile(
      'policy.yaml',
      ['policy:', '  name: cli-overlay', '  blockedProviders:', '    - openrouter'].join('\n'),
    );
    main(['route', '--task', 'chat', '--input-tokens', '100', '--config', path, '--json']);
    const parsed = JSON.parse(stdout());
    expect(parsed.policyName).toBe('cli-overlay');
    expect(parsed.selected.model.provider).not.toBe('openrouter');
  });
});

describe('explain', () => {
  it('explains a winning candidate with its score breakdown', () => {
    main([
      'explain',
      '--task',
      'chat',
      '--input-tokens',
      '1000',
      '--priority',
      'quality',
      '--model',
      'anthropic/claude-fable-5',
    ]);
    const text = stdout();
    expect(text).toContain('anthropic/claude-fable-5');
    expect(text).toContain('dimension');
    expect(text).toContain('contribution');
  });

  it('explains why a model lost', () => {
    main([
      'explain',
      '--task',
      'chat',
      '--input-tokens',
      '1000',
      '--priority',
      'cost',
      '--model',
      'anthropic/claude-fable-5',
    ]);
    expect(stdout()).toContain('lost to');
  });

  it('explains a rejection', () => {
    main([
      'explain',
      '--task',
      'chat',
      '--input-tokens',
      '1000',
      '--require',
      'fim',
      '--model',
      'anthropic/claude-opus-5',
    ]);
    const text = stdout();
    expect(text).toContain('rejected');
    expect(text).toContain('missing-required-capability');
  });

  it('requires --model', () => {
    expect(main(['explain', '--task', 'chat'])).toBe(2);
    expect(stderr()).toContain('--model');
  });
});

describe('catalog', () => {
  it('lists every model by default', () => {
    expect(main(['catalog'])).toBe(0);
    expect(stdout()).toContain('anthropic/claude-opus-5');
    expect(stdout()).toContain('pricing unverified');
  });

  it('filters by capability and tier', () => {
    main(['catalog', '--tier', 'economy', '--json']);
    const parsed = JSON.parse(stdout());
    expect(parsed.length).toBeGreaterThan(0);
    for (const model of parsed) expect(model.tier).toBe('economy');
  });

  it('filters by provider', () => {
    main(['catalog', '--provider', 'anthropic', '--json']);
    const parsed = JSON.parse(stdout());
    for (const model of parsed) expect(model.provider).toBe('anthropic');
  });
});

describe('validate', () => {
  it('passes the built-in defaults, warning about unverified pricing', () => {
    expect(main(['validate'])).toBe(0);
    expect(stdout()).toContain('WARNING');
    expect(stdout()).toContain('unverified pricing');
  });

  it('exits 1 under --strict when warnings exist', () => {
    expect(main(['validate', '--strict'])).toBe(1);
  });

  it('exits 1 on a semantic error', () => {
    const path = tempFile(
      'bad.yaml',
      [
        'policy:',
        '  tasks:',
        '    chat:',
        '      allowedModels:',
        '        - does/not-exist',
      ].join('\n'),
    );
    expect(main(['validate', '--config', path])).toBe(1);
    expect(stdout()).toContain('ERROR');
    expect(stdout()).toContain('unknown model');
  });

  it('exits 1 on a schema error', () => {
    const path = tempFile('bad.json', '{"policy":{"defaultPriority":"whatever"}}');
    expect(main(['validate', '--config', path])).toBe(1);
    expect(stderr()).toContain('Invalid policy configuration');
  });

  it('emits JSON with --json', () => {
    main(['validate', '--json']);
    const parsed = JSON.parse(stdout());
    expect(Array.isArray(parsed.errors)).toBe(true);
    expect(Array.isArray(parsed.warnings)).toBe(true);
  });
});

describe('simulate', () => {
  const corpus = JSON.stringify([
    { taskType: 'code-completion', estimatedInputTokens: 1500, count: 10000 },
    { taskType: 'commit-message', estimatedInputTokens: 900, count: 500 },
    {
      taskType: 'refactor',
      estimatedInputTokens: 120000,
      requiredCapabilities: ['tools'],
      count: 20,
    },
  ]);

  it('reports distribution and forecast spend', () => {
    const path = tempFile('corpus.json', corpus);
    expect(main(['simulate', '--requests', path])).toBe(0);
    const text = stdout();
    expect(text).toContain('Simulation over 3 request definition(s)');
    expect(text).toContain('Forecast total:');
    expect(text).toContain('Provider distribution:');
  });

  it('scales counts with --repeat', () => {
    const path = tempFile('corpus.json', corpus);
    main(['simulate', '--requests', path, '--repeat', '2', '--json']);
    const parsed = JSON.parse(stdout());
    expect(parsed.requestsRouted).toBe((10000 + 500 + 20) * 2);
  });

  it('requires --requests', () => {
    expect(main(['simulate'])).toBe(2);
    expect(stderr()).toContain('--requests');
  });

  it('rejects a corpus that is not an array', () => {
    const path = tempFile('corpus.json', '{"taskType":"chat"}');
    expect(main(['simulate', '--requests', path])).toBe(2);
    expect(stderr()).toContain('JSON array');
  });

  it('rejects a corpus entry without a taskType', () => {
    const path = tempFile('corpus.json', '[{"estimatedInputTokens":10}]');
    expect(main(['simulate', '--requests', path])).toBe(2);
    expect(stderr()).toContain('taskType');
  });

  it('exits 1 and reports requests that could not be routed', () => {
    const path = tempFile(
      'corpus.json',
      JSON.stringify([{ taskType: 'chat', requiredCapabilities: ['fim'], minQuality: 99 }]),
    );
    expect(main(['simulate', '--requests', path])).toBe(1);
    expect(stdout()).toContain('could not be routed');
  });
});
