import { describe, expect, it, vi } from 'vitest';

import { AllCandidatesFailedError } from '../src/errors.js';
import { DEFAULT_POLICY, DEFAULT_RESILIENCE } from '../src/policy/defaults.js';
import { computeBackoffMs, systemSleep } from '../src/resilience/backoff.js';
import { CircuitBreakerRegistry } from '../src/resilience/breaker.js';
import { classifyError } from '../src/resilience/classify.js';
import { executeWithFailover } from '../src/resilience/execute.js';
import { ModelRouter } from '../src/routing/router.js';
import type { RoutingDecision } from '../src/types.js';
import { FakeClock, buildTestCatalog, httpError, recordingSleep } from './helpers.js';

const catalog = buildTestCatalog();

function decisionFor(): RoutingDecision {
  const router = new ModelRouter({
    catalog,
    policy: { ...DEFAULT_POLICY, tasks: {} },
  });
  // quality priority gives a stable chain: premium -> mid -> cheap
  return router.route({
    taskType: 'chat',
    estimatedInputTokens: 1_000,
    priority: 'quality',
  });
}

describe('classifyError', () => {
  it.each([
    [429, 'rate-limited', 'retry-same-model', true],
    [500, 'server-error', 'retry-same-model', true],
    [503, 'overloaded', 'retry-same-model', true],
    [529, 'overloaded', 'retry-same-model', true],
    [408, 'timeout', 'retry-same-model', true],
  ] as const)('treats %i as %s / %s', (status, kind, action, counts) => {
    const c = classifyError(httpError(status));
    expect(c.kind).toBe(kind);
    expect(c.action).toBe(action);
    expect(c.countsAgainstHealth).toBe(counts);
  });

  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [404, 'model-not-found'],
    [413, 'context-length'],
  ] as const)('fails over on %i (%s) without blaming provider health', (status, kind) => {
    const c = classifyError(httpError(status));
    expect(c.kind).toBe(kind);
    expect(c.action).toBe('try-next-model');
    expect(c.countsAgainstHealth).toBe(false);
  });

  it('treats a generic 400 as fatal — the same request fails everywhere', () => {
    const c = classifyError(httpError(400));
    expect(c.action).toBe('fatal');
    expect(c.kind).toBe('invalid-request');
  });

  it('classifies network error codes as retryable', () => {
    const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const c = classifyError(err);
    expect(c.kind).toBe('network');
    expect(c.action).toBe('retry-same-model');
  });

  it('classifies an AbortError as a timeout', () => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    expect(classifyError(err).kind).toBe('timeout');
  });

  it('detects a context-length overflow from the message', () => {
    const c = classifyError(new Error("This model's maximum context length is 8192 tokens"));
    expect(c.kind).toBe('context-length');
    expect(c.action).toBe('try-next-model');
  });

  it('reads Retry-After seconds from headers', () => {
    const c = classifyError(httpError(429, 'slow down', { 'retry-after': '7' }));
    expect(c.retryAfterMs).toBe(7_000);
  });

  it('reads retry-after-ms from headers', () => {
    const c = classifyError(httpError(429, 'slow down', { 'retry-after-ms': '250' }));
    expect(c.retryAfterMs).toBe(250);
  });

  it('falls back to try-next-model for an unrecognized error', () => {
    const c = classifyError(new Error('who knows'));
    expect(c.action).toBe('try-next-model');
    expect(c.kind).toBe('unknown');
  });
});

describe('computeBackoffMs', () => {
  const config = { baseDelayMs: 100, factor: 2, maxDelayMs: 5_000, jitterRatio: 0 };

  it('grows exponentially from the first retry', () => {
    const delays = [2, 3, 4, 5].map((attemptForCandidate) =>
      computeBackoffMs({ attemptForCandidate, config, respectRetryAfter: false }),
    );
    expect(delays).toEqual([100, 200, 400, 800]);
  });

  it('caps at maxDelayMs', () => {
    expect(
      computeBackoffMs({ attemptForCandidate: 20, config, respectRetryAfter: false }),
    ).toBe(5_000);
  });

  it('keeps jitter within the configured band', () => {
    const jittered = { ...config, jitterRatio: 0.25 };
    for (const random of [() => 0, () => 0.5, () => 0.999]) {
      const delay = computeBackoffMs({
        attemptForCandidate: 3,
        config: jittered,
        respectRetryAfter: false,
        random,
      });
      expect(delay).toBeGreaterThanOrEqual(150);
      expect(delay).toBeLessThanOrEqual(250);
    }
  });

  it('honours Retry-After over the computed curve', () => {
    expect(
      computeBackoffMs({
        attemptForCandidate: 2,
        retryAfterMs: 3_000,
        config,
        respectRetryAfter: true,
      }),
    ).toBe(3_000);
  });

  it('clamps a hostile Retry-After to maxDelayMs', () => {
    expect(
      computeBackoffMs({
        attemptForCandidate: 2,
        retryAfterMs: 999_999,
        config,
        respectRetryAfter: true,
      }),
    ).toBe(5_000);
  });

  it('ignores Retry-After when the policy disables it', () => {
    expect(
      computeBackoffMs({
        attemptForCandidate: 2,
        retryAfterMs: 3_000,
        config,
        respectRetryAfter: false,
      }),
    ).toBe(100);
  });
});

describe('CircuitBreakerRegistry', () => {
  function setup() {
    const clock = new FakeClock();
    const breaker = new CircuitBreakerRegistry({
      clock,
      config: {
        failureThreshold: 3,
        rollingWindowMs: 10_000,
        openDurationMs: 5_000,
        halfOpenMaxProbes: 1,
        successesToClose: 2,
        scope: 'provider',
      },
    });
    return { clock, breaker };
  }

  it('starts closed and available', () => {
    const { breaker } = setup();
    expect(breaker.isAvailable('m', 'anthropic')).toBe(true);
    expect(breaker.healthScore('m', 'anthropic')).toBe(1);
  });

  it('opens after the failure threshold is reached', () => {
    const { breaker } = setup();
    breaker.recordFailure('m', 'anthropic');
    breaker.recordFailure('m', 'anthropic');
    expect(breaker.isAvailable('m', 'anthropic')).toBe(true);
    breaker.recordFailure('m', 'anthropic');
    expect(breaker.isAvailable('m', 'anthropic')).toBe(false);
    expect(breaker.snapshot('anthropic').state).toBe('open');
    expect(breaker.healthScore('m', 'anthropic')).toBe(0);
  });

  it('degrades the health score before actually tripping', () => {
    const { breaker } = setup();
    breaker.recordFailure('m', 'anthropic');
    const degraded = breaker.healthScore('m', 'anthropic');
    expect(degraded).toBeGreaterThan(0);
    expect(degraded).toBeLessThan(1);
  });

  it('ignores failures that do not count against health', () => {
    const { breaker } = setup();
    for (let i = 0; i < 10; i++) breaker.recordFailure('m', 'anthropic', false);
    expect(breaker.isAvailable('m', 'anthropic')).toBe(true);
  });

  it('forgets failures older than the rolling window', () => {
    const { breaker, clock } = setup();
    breaker.recordFailure('m', 'anthropic');
    breaker.recordFailure('m', 'anthropic');
    clock.advance(11_000);
    breaker.recordFailure('m', 'anthropic');
    expect(breaker.isAvailable('m', 'anthropic')).toBe(true);
  });

  it('clears accumulated failures on a success', () => {
    const { breaker } = setup();
    breaker.recordFailure('m', 'anthropic');
    breaker.recordFailure('m', 'anthropic');
    breaker.recordSuccess('m', 'anthropic');
    breaker.recordFailure('m', 'anthropic');
    breaker.recordFailure('m', 'anthropic');
    expect(breaker.isAvailable('m', 'anthropic')).toBe(true);
  });

  it('moves to half-open after the open duration, then closes on enough successes', () => {
    const { breaker, clock } = setup();
    for (let i = 0; i < 3; i++) breaker.recordFailure('m', 'anthropic');
    expect(breaker.snapshot('anthropic').state).toBe('open');

    clock.advance(5_001);
    expect(breaker.isAvailable('m', 'anthropic')).toBe(true);
    expect(breaker.snapshot('anthropic').state).toBe('half-open');
    expect(breaker.healthScore('m', 'anthropic')).toBe(0.3);

    breaker.probeStarted('m', 'anthropic');
    breaker.recordSuccess('m', 'anthropic');
    expect(breaker.snapshot('anthropic').state).toBe('half-open');
    breaker.probeStarted('m', 'anthropic');
    breaker.recordSuccess('m', 'anthropic');
    expect(breaker.snapshot('anthropic').state).toBe('closed');
    expect(breaker.healthScore('m', 'anthropic')).toBe(1);
  });

  it('re-opens immediately when a half-open probe fails', () => {
    const { breaker, clock } = setup();
    for (let i = 0; i < 3; i++) breaker.recordFailure('m', 'anthropic');
    clock.advance(5_001);
    breaker.isAvailable('m', 'anthropic');
    breaker.probeStarted('m', 'anthropic');
    breaker.recordFailure('m', 'anthropic');
    expect(breaker.snapshot('anthropic').state).toBe('open');
  });

  it('bounds concurrent probes while half-open', () => {
    const { breaker, clock } = setup();
    for (let i = 0; i < 3; i++) breaker.recordFailure('m', 'anthropic');
    clock.advance(5_001);
    expect(breaker.isAvailable('m', 'anthropic')).toBe(true);
    breaker.probeStarted('m', 'anthropic');
    expect(breaker.isAvailable('m', 'anthropic')).toBe(false);
  });

  it('scopes per model when configured to', () => {
    const clock = new FakeClock();
    const breaker = new CircuitBreakerRegistry({
      clock,
      config: { failureThreshold: 1, scope: 'model' },
    });
    breaker.recordFailure('model-a', 'anthropic');
    expect(breaker.isAvailable('model-a', 'anthropic')).toBe(false);
    expect(breaker.isAvailable('model-b', 'anthropic')).toBe(true);
  });

  it('emits telemetry on state change', () => {
    const clock = new FakeClock();
    const onBreakerStateChange = vi.fn();
    const breaker = new CircuitBreakerRegistry({
      clock,
      config: { failureThreshold: 1 },
      telemetry: { onBreakerStateChange },
    });
    breaker.recordFailure('m', 'anthropic');
    expect(onBreakerStateChange).toHaveBeenCalledOnce();
    expect(onBreakerStateChange.mock.calls[0]![0].snapshot.state).toBe('open');
    expect(onBreakerStateChange.mock.calls[0]![0].previousState).toBe('closed');
  });

  it('supports manual trip and reset', () => {
    const { breaker } = setup();
    breaker.trip('anthropic');
    expect(breaker.isAvailable('m', 'anthropic')).toBe(false);
    breaker.reset('anthropic');
    expect(breaker.isAvailable('m', 'anthropic')).toBe(true);
  });
});

describe('executeWithFailover', () => {
  const clock = () => new FakeClock();

  it('returns the first candidate result on success', async () => {
    const decision = decisionFor();
    const invoke = vi.fn().mockResolvedValue('ok');
    const result = await executeWithFailover(decision, invoke, { clock: clock() });

    expect(result.value).toBe('ok');
    expect(result.model.id).toBe(decision.selected.model.id);
    expect(result.failedOver).toBe(false);
    expect(invoke).toHaveBeenCalledOnce();
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]!.outcome).toBe('success');
  });

  it('retries the same model on a retryable error, then succeeds', async () => {
    const { sleep, waits } = recordingSleep();
    const invoke = vi
      .fn()
      .mockRejectedValueOnce(httpError(529))
      .mockResolvedValueOnce('ok');

    const result = await executeWithFailover(decisionFor(), invoke, {
      clock: clock(),
      sleep,
      random: () => 0.5,
    });

    expect(result.value).toBe('ok');
    expect(result.failedOver).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(0);
    expect(result.attempts.map((a) => a.outcome)).toEqual(['failure', 'success']);
  });

  it('fails over to the next candidate after exhausting retries', async () => {
    const decision = decisionFor();
    const { sleep } = recordingSleep();
    const invoke = vi.fn(async ({ model }: { model: { id: string } }) => {
      if (model.id === decision.candidates[0]!.model.id) throw httpError(500);
      return 'from-second';
    });

    const result = await executeWithFailover(decision, invoke, {
      clock: clock(),
      sleep,
      random: () => 0.5,
      resilience: { maxAttemptsPerCandidate: 2, maxTotalAttempts: 5 },
    });

    expect(result.value).toBe('from-second');
    expect(result.failedOver).toBe(true);
    expect(result.model.id).toBe(decision.candidates[1]!.model.id);
    expect(result.attempts.filter((a) => a.outcome === 'failure')).toHaveLength(2);
  });

  it('fails over immediately on a try-next-model classification', async () => {
    const decision = decisionFor();
    const invoke = vi.fn(async ({ model }: { model: { id: string } }) => {
      if (model.id === decision.candidates[0]!.model.id) throw httpError(404);
      return 'second';
    });

    const result = await executeWithFailover(decision, invoke, { clock: clock() });

    expect(result.value).toBe('second');
    // Exactly one attempt on candidate 1 — no wasted retry on a 404.
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('rethrows the original error on a fatal classification', async () => {
    const fatal = httpError(400, 'malformed request');
    const invoke = vi.fn().mockRejectedValue(fatal);

    await expect(
      executeWithFailover(decisionFor(), invoke, { clock: clock() }),
    ).rejects.toBe(fatal);
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('throws AllCandidatesFailedError when the chain is exhausted', async () => {
    const { sleep } = recordingSleep();
    const invoke = vi.fn().mockRejectedValue(httpError(500));

    await expect(
      executeWithFailover(decisionFor(), invoke, {
        clock: clock(),
        sleep,
        random: () => 0.5,
      }),
    ).rejects.toBeInstanceOf(AllCandidatesFailedError);
  });

  it('respects maxTotalAttempts across candidates', async () => {
    const { sleep } = recordingSleep();
    const invoke = vi.fn().mockRejectedValue(httpError(500));

    await expect(
      executeWithFailover(decisionFor(), invoke, {
        clock: clock(),
        sleep,
        random: () => 0.5,
        resilience: { maxAttemptsPerCandidate: 2, maxTotalAttempts: 3 },
      }),
    ).rejects.toBeInstanceOf(AllCandidatesFailedError);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('respects maxCandidates', async () => {
    const decision = decisionFor();
    const { sleep } = recordingSleep();
    const seen = new Set<string>();
    const invoke = vi.fn(async ({ model }: { model: { id: string } }) => {
      seen.add(model.id);
      throw httpError(500);
    });

    await expect(
      executeWithFailover(decision, invoke, {
        clock: clock(),
        sleep,
        random: () => 0.5,
        resilience: { maxCandidates: 1, maxAttemptsPerCandidate: 1 },
      }),
    ).rejects.toBeInstanceOf(AllCandidatesFailedError);
    expect(seen).toEqual(new Set([decision.candidates[0]!.model.id]));
  });

  it('skips a candidate whose breaker is open and records why', async () => {
    const decision = decisionFor();
    const fakeClock = clock();
    const breaker = new CircuitBreakerRegistry({ clock: fakeClock });
    breaker.trip(decision.candidates[0]!.model.provider);

    const invoke = vi.fn().mockResolvedValue('ok');
    const result = await executeWithFailover(decision, invoke, {
      clock: fakeClock,
      breaker,
    });

    expect(result.model.id).toBe(decision.candidates[1]!.model.id);
    expect(result.attempts[0]).toMatchObject({
      outcome: 'skipped',
      skipReason: 'circuit-open',
    });
  });

  it('records failures into the breaker, tripping it after the threshold', async () => {
    const decision = decisionFor();
    const fakeClock = clock();
    const breaker = new CircuitBreakerRegistry({
      clock: fakeClock,
      config: { failureThreshold: 2 },
    });
    const { sleep } = recordingSleep();
    const provider = decision.candidates[0]!.model.provider;

    await expect(
      executeWithFailover(decision, vi.fn().mockRejectedValue(httpError(500)), {
        clock: fakeClock,
        sleep,
        random: () => 0.5,
        breaker,
        resilience: { maxAttemptsPerCandidate: 2, maxCandidates: 1 },
      }),
    ).rejects.toBeInstanceOf(AllCandidatesFailedError);

    expect(breaker.snapshot(provider).state).toBe('open');
  });

  it('does not trip the breaker on caller-error failures', async () => {
    const decision = decisionFor();
    const fakeClock = clock();
    const breaker = new CircuitBreakerRegistry({
      clock: fakeClock,
      config: { failureThreshold: 1 },
    });
    const provider = decision.candidates[0]!.model.provider;

    const invoke = vi.fn(async ({ model }: { model: { id: string } }) => {
      if (model.id === decision.candidates[0]!.model.id) throw httpError(401);
      return 'ok';
    });

    await executeWithFailover(decision, invoke, { clock: fakeClock, breaker });
    expect(breaker.snapshot(provider).state).toBe('closed');
  });

  it('stops when the deadline elapses', async () => {
    const decision = decisionFor();
    const fakeClock = clock();
    // Each invoke consumes 400ms of the 500ms budget.
    const invoke = vi.fn(async () => {
      fakeClock.advance(400);
      throw httpError(500);
    });

    await expect(
      executeWithFailover(decision, invoke, {
        clock: fakeClock,
        sleep: async () => {},
        random: () => 0.5,
        deadlineMs: 500,
      }),
    ).rejects.toBeInstanceOf(AllCandidatesFailedError);

    const skipped = (await captureAttempts(decision, invoke, fakeClock)).filter(
      (a) => a.skipReason === 'deadline-exceeded',
    );
    expect(skipped.length).toBeGreaterThan(0);
  });

  it('surfaces remaining budget to the invoke function', async () => {
    const seen: (number | undefined)[] = [];
    await executeWithFailover(
      decisionFor(),
      async ({ remainingMs }) => {
        seen.push(remainingMs);
        return 'ok';
      },
      { clock: clock(), deadlineMs: 10_000 },
    );
    expect(seen[0]).toBe(10_000);
  });

  it('emits telemetry for attempts, failover and completion', async () => {
    const decision = decisionFor();
    const onAttempt = vi.fn();
    const onFailover = vi.fn();
    const onExecutionComplete = vi.fn();
    const { sleep } = recordingSleep();

    const invoke = vi.fn(async ({ model }: { model: { id: string } }) => {
      if (model.id === decision.candidates[0]!.model.id) throw httpError(404);
      return 'ok';
    });

    await executeWithFailover(decision, invoke, {
      clock: clock(),
      sleep,
      telemetry: { onAttempt, onFailover, onExecutionComplete },
    });

    expect(onAttempt).toHaveBeenCalledTimes(2);
    expect(onFailover).toHaveBeenCalledOnce();
    expect(onExecutionComplete).toHaveBeenCalledOnce();
    expect(onExecutionComplete.mock.calls[0]![0].outcome).toBe('success');
    expect(onExecutionComplete.mock.calls[0]![0].failedOver).toBe(true);
  });

  it('a throwing telemetry hook cannot fail the execution', async () => {
    const result = await executeWithFailover(decisionFor(), async () => 'ok', {
      clock: clock(),
      telemetry: {
        onAttempt: () => {
          throw new Error('telemetry exploded');
        },
      },
    });
    expect(result.value).toBe('ok');
  });

  it('uses a custom classifier when supplied', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('provider-specific'));
    await expect(
      executeWithFailover(decisionFor(), invoke, {
        clock: clock(),
        classifyError: () => ({
          action: 'fatal',
          kind: 'invalid-request',
          countsAgainstHealth: false,
        }),
      }),
    ).rejects.toThrow('provider-specific');
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('defaults match the shipped policy resilience config', () => {
    expect(DEFAULT_POLICY.resilience).toEqual(DEFAULT_RESILIENCE);
  });
});

/** Re-run an execution purely to inspect its attempt log. */
async function captureAttempts(
  decision: RoutingDecision,
  invoke: Parameters<typeof executeWithFailover>[1],
  fakeClock: FakeClock,
) {
  try {
    const result = await executeWithFailover(decision, invoke, {
      clock: fakeClock,
      sleep: async () => {},
      random: () => 0.5,
      deadlineMs: 1,
    });
    return result.attempts;
  } catch (err) {
    return err instanceof AllCandidatesFailedError ? [...err.attempts] : [];
  }
}

describe('systemSleep', () => {
  it('resolves after the requested delay', async () => {
    const start = Date.now();
    await systemSleep(20);
    expect(Date.now() - start).toBeGreaterThanOrEqual(15);
  });

  it('resolves immediately for a non-positive delay', async () => {
    await expect(systemSleep(0)).resolves.toBeUndefined();
    await expect(systemSleep(-5)).resolves.toBeUndefined();
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('nope'));
    await expect(systemSleep(1_000, controller.signal)).rejects.toThrow('nope');
  });

  it('rejects when aborted mid-sleep, without waiting out the delay', async () => {
    const controller = new AbortController();
    const start = Date.now();
    const pending = systemSleep(5_000, controller.signal);
    setTimeout(() => controller.abort(new Error('cancelled')), 10);
    await expect(pending).rejects.toThrow('cancelled');
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});

describe('executeWithFailover cancellation', () => {
  it('stops before the first attempt when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled upstream'));
    const invoke = vi.fn();

    await expect(
      executeWithFailover(decisionFor(), invoke, {
        clock: new FakeClock(),
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(AllCandidatesFailedError);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('propagates an abort raised during backoff', async () => {
    const invoke = vi.fn().mockRejectedValue(httpError(500));
    await expect(
      executeWithFailover(decisionFor(), invoke, {
        clock: new FakeClock(),
        sleep: async () => {
          throw new Error('aborted during backoff');
        },
      }),
    ).rejects.toThrow('aborted during backoff');
  });
});
