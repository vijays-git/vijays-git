import { AllCandidatesFailedError, describeError } from '../errors.js';
import { DEFAULT_RESILIENCE } from '../policy/defaults.js';
import type { ResilienceConfig } from '../policy/types.js';
import { safeTelemetry, type TelemetryHooks } from '../telemetry/hooks.js';
import type { Clock, RoutingDecision } from '../types.js';
import { systemClock } from '../types.js';
import {
  computeBackoffMs,
  systemRandom,
  systemSleep,
  type RandomFn,
  type SleepFn,
} from './backoff.js';
import { classifyError as defaultClassifyError } from './classify.js';
import type { CircuitBreakerRegistry } from './breaker.js';
import type {
  AttemptRecord,
  ExecutionResult,
  FailureClassification,
  InvokeFn,
} from './types.js';

export interface ExecuteOptions {
  /** Overrides for the policy's resilience config. */
  resilience?: Partial<ResilienceConfig>;
  /** Breaker to record outcomes into. Usually the same one given to the router. */
  breaker?: CircuitBreakerRegistry;
  /** Custom error classifier — key off provider SDK error types if you prefer. */
  classifyError?: (error: unknown) => FailureClassification;
  /** Overall wall-clock budget for the whole execution, milliseconds. */
  deadlineMs?: number;
  /** External cancellation. Aborting stops retries immediately. */
  signal?: AbortSignal;
  telemetry?: TelemetryHooks;
  clock?: Clock;
  sleep?: SleepFn;
  random?: RandomFn;
}

/**
 * Walk a decision's ranked candidates until one succeeds.
 *
 * This is the resilience half of the router. It owns retry, backoff, failover
 * and breaker accounting; it does NOT own the provider call — `invoke` does.
 * That split is deliberate: Code Studio services keep their own SDK usage, auth
 * and streaming, and the router stays free of provider dependencies.
 *
 * Control flow per candidate:
 *   1. Skip if its breaker is open, or the deadline has passed.
 *   2. Call `invoke`. On success, record it and return.
 *   3. On failure, classify:
 *      - `retry-same-model` → back off and retry, up to `maxAttemptsPerCandidate`
 *      - `try-next-model`   → abandon this candidate immediately, fail over
 *      - `fatal`            → stop everything and rethrow (our bug, not theirs)
 *
 * @throws the original error for a `fatal` classification, so callers see the
 *   provider's own 400 rather than a wrapper.
 * @throws {AllCandidatesFailedError} when the chain is exhausted.
 */
export async function executeWithFailover<T>(
  decision: RoutingDecision,
  invoke: InvokeFn<T>,
  options: ExecuteOptions = {},
): Promise<ExecutionResult<T>> {
  const config: ResilienceConfig = {
    ...DEFAULT_RESILIENCE,
    ...options.resilience,
    backoff: { ...DEFAULT_RESILIENCE.backoff, ...options.resilience?.backoff },
    breaker: { ...DEFAULT_RESILIENCE.breaker, ...options.resilience?.breaker },
  };

  const clock = options.clock ?? systemClock;
  const sleep = options.sleep ?? systemSleep;
  const random = options.random ?? systemRandom;
  const classify = options.classifyError ?? defaultClassifyError;
  const telemetry = safeTelemetry(options.telemetry);
  const { breaker } = options;
  const requestId = decision.requestId;

  const startedAt = clock.now();
  const deadlineAt =
    options.deadlineMs != null ? startedAt + options.deadlineMs : undefined;

  const candidates = decision.candidates.slice(0, config.maxCandidates);
  const attempts: AttemptRecord[] = [];
  let attemptCounter = 0;
  let lastError: unknown;

  const finish = (
    outcome: 'success' | 'failure',
    model?: ExecutionResult<T>['model'],
    failedOver = false,
  ) => {
    telemetry.onExecutionComplete({
      requestId,
      outcome,
      model,
      attempts,
      totalDurationMs: clock.now() - startedAt,
      failedOver,
    });
  };

  const pushAttempt = (record: AttemptRecord) => {
    attempts.push(record);
    telemetry.onAttempt({ requestId, attempt: record });
  };

  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]!;
    const { model } = candidate;

    if (options.signal?.aborted) {
      lastError = options.signal.reason ?? new Error('Aborted');
      break;
    }

    if (attemptCounter >= config.maxTotalAttempts) {
      pushAttempt(
        skipRecord(clock, model, candidate.rank, attemptCounter, 'budget-exhausted'),
      );
      break;
    }

    if (deadlineAt != null && clock.now() >= deadlineAt) {
      pushAttempt(
        skipRecord(clock, model, candidate.rank, attemptCounter, 'deadline-exceeded'),
      );
      break;
    }

    if (breaker && !breaker.isAvailable(model.id, model.provider)) {
      pushAttempt(skipRecord(clock, model, candidate.rank, attemptCounter, 'circuit-open'));
      continue;
    }

    for (
      let attemptForCandidate = 1;
      attemptForCandidate <= config.maxAttemptsPerCandidate;
      attemptForCandidate++
    ) {
      if (attemptCounter >= config.maxTotalAttempts) {
        break;
      }

      let waitedMs = 0;
      if (attemptForCandidate > 1) {
        const previous = attempts[attempts.length - 1];
        waitedMs = computeBackoffMs({
          attemptForCandidate,
          retryAfterMs: previous?.classification?.retryAfterMs,
          config: config.backoff,
          respectRetryAfter: config.respectRetryAfter,
          random,
        });

        if (deadlineAt != null && clock.now() + waitedMs >= deadlineAt) {
          pushAttempt(
            skipRecord(clock, model, candidate.rank, attemptCounter, 'deadline-exceeded'),
          );
          break;
        }

        try {
          await sleep(waitedMs, options.signal);
        } catch (err) {
          lastError = err;
          finish('failure');
          throw err instanceof Error ? err : new Error(String(err));
        }
      }

      attemptCounter++;
      const attemptStartedAt = clock.now();
      breaker?.probeStarted(model.id, model.provider);

      const remainingMs =
        deadlineAt != null ? Math.max(0, deadlineAt - attemptStartedAt) : undefined;

      try {
        const value = await invoke({
          model,
          candidateRank: candidate.rank,
          attemptForCandidate,
          attempt: attemptCounter,
          remainingMs,
          signal: options.signal,
        });

        const finishedAt = clock.now();
        breaker?.recordSuccess(model.id, model.provider);
        pushAttempt({
          attempt: attemptCounter,
          modelId: model.id,
          provider: model.provider,
          candidateRank: candidate.rank,
          startedAt: attemptStartedAt,
          finishedAt,
          durationMs: finishedAt - attemptStartedAt,
          outcome: 'success',
          waitedMs,
        });

        const failedOver = candidate.rank !== 1;
        finish('success', model, failedOver);
        return {
          value,
          model,
          attempts,
          failedOver,
          totalDurationMs: clock.now() - startedAt,
        };
      } catch (error) {
        const finishedAt = clock.now();
        const classification = classify(error);
        lastError = error;

        breaker?.recordFailure(
          model.id,
          model.provider,
          classification.countsAgainstHealth,
        );

        pushAttempt({
          attempt: attemptCounter,
          modelId: model.id,
          provider: model.provider,
          candidateRank: candidate.rank,
          startedAt: attemptStartedAt,
          finishedAt,
          durationMs: finishedAt - attemptStartedAt,
          outcome: 'failure',
          classification,
          error,
          waitedMs,
        });

        if (classification.action === 'fatal') {
          finish('failure');
          throw error;
        }
        if (classification.action === 'try-next-model') {
          break;
        }
        // retry-same-model: fall through to the next iteration.
      }
    }

    // Reaching here means this candidate did not succeed (a success returns
    // directly). If another candidate remains, we are failing over to it.
    const next = candidates[index + 1];
    if (next) {
      telemetry.onFailover({
        requestId,
        from: model,
        to: next.model,
        reason: lastError ? describeError(lastError) : 'candidate exhausted',
        attemptsSoFar: attemptCounter,
      });
    }
  }

  finish('failure');
  throw new AllCandidatesFailedError(attempts, lastError);
}

function skipRecord(
  clock: Clock,
  model: ExecutionResult<unknown>['model'],
  candidateRank: number,
  attempt: number,
  skipReason: NonNullable<AttemptRecord['skipReason']>,
): AttemptRecord {
  const now = clock.now();
  return {
    attempt,
    modelId: model.id,
    provider: model.provider,
    candidateRank,
    startedAt: now,
    finishedAt: now,
    durationMs: 0,
    outcome: 'skipped',
    skipReason,
    waitedMs: 0,
  };
}
