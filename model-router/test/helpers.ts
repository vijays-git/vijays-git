import { ModelCatalog } from '../src/catalog/index.js';
import type { Clock, ModelDescriptor } from '../src/types.js';

/** A controllable clock for deterministic breaker/backoff tests. */
export class FakeClock implements Clock {
  private current: number;

  constructor(start = 1_000_000) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  advance(ms: number): void {
    this.current += ms;
  }

  set(ms: number): void {
    this.current = ms;
  }
}

/**
 * A tiny, fully-specified test catalog.
 *
 * Tests assert on this rather than the shipped catalog so a price change in the
 * real catalog cannot break unrelated assertions.
 */
export function testModel(overrides: Partial<ModelDescriptor> & { id: string }): ModelDescriptor {
  return {
    provider: 'anthropic',
    providerModelId: overrides.id,
    displayName: overrides.id,
    family: 'test',
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
    capabilities: ['tools', 'streaming'],
    pricing: { inputPerMTok: 1, outputPerMTok: 5 },
    latency: { class: 'medium', ttftMs: 500, tokensPerSecond: 100 },
    quality: { general: 80, coding: 80, reasoning: 80, instructionFollowing: 80 },
    tier: 'balanced',
    ...overrides,
  };
}

/**
 * Three models spanning the cost/quality/latency trade-off, so a single
 * catalog exercises every weight profile:
 *  - `test/cheap-fast`     — cheapest, fastest, lowest quality, no tools
 *  - `test/mid`            — middle on everything, has tools
 *  - `test/premium-slow`   — most expensive, slowest, highest quality, long context
 */
export function buildTestCatalog(): ModelCatalog {
  return new ModelCatalog(
    [
      testModel({
        id: 'test/cheap-fast',
        tier: 'economy',
        capabilities: ['streaming', 'fim'],
        contextWindow: 100_000,
        maxOutputTokens: 4_096,
        pricing: { inputPerMTok: 0.2, outputPerMTok: 1.0 },
        latency: { class: 'fast', ttftMs: 200, tokensPerSecond: 200 },
        quality: { general: 70, coding: 68, reasoning: 60, instructionFollowing: 72 },
      }),
      testModel({
        id: 'test/mid',
        tier: 'balanced',
        provider: 'openai',
        capabilities: ['tools', 'streaming', 'json-mode'],
        contextWindow: 200_000,
        maxOutputTokens: 16_000,
        pricing: { inputPerMTok: 2.0, outputPerMTok: 10.0 },
        latency: { class: 'medium', ttftMs: 800, tokensPerSecond: 100 },
        quality: { general: 85, coding: 86, reasoning: 82, instructionFollowing: 85 },
      }),
      testModel({
        id: 'test/premium-slow',
        tier: 'frontier',
        provider: 'google',
        capabilities: [
          'tools',
          'streaming',
          'reasoning',
          'long-context',
          'prompt-caching',
        ],
        contextWindow: 1_000_000,
        maxOutputTokens: 64_000,
        pricing: { inputPerMTok: 10.0, outputPerMTok: 50.0, cachedInputPerMTok: 1.0 },
        latency: { class: 'slow', ttftMs: 2500, tokensPerSecond: 40 },
        quality: { general: 96, coding: 97, reasoning: 96, instructionFollowing: 94 },
      }),
    ],
    { version: 'test-catalog', pricingAsOf: '2026-07-01' },
  );
}

/** An error shaped like a provider SDK's HTTP error. */
export function httpError(
  status: number,
  message = `HTTP ${status}`,
  headers?: Record<string, string>,
): Error & { status: number; headers?: Record<string, string> } {
  const err = new Error(message) as Error & {
    status: number;
    headers?: Record<string, string>;
  };
  err.status = status;
  if (headers) err.headers = headers;
  return err;
}

/** A sleep that records requested durations without spending real time. */
export function recordingSleep(): {
  sleep: (ms: number) => Promise<void>;
  waits: number[];
} {
  const waits: number[] = [];
  return {
    waits,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  };
}
