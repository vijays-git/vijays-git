import type { BackoffConfig } from '../policy/types.js';

/** Injectable randomness, so jitter is deterministic under test. */
export type RandomFn = () => number;

export const systemRandom: RandomFn = () => Math.random();

export interface BackoffInput {
  /** 1-based attempt number for the current candidate. The delay applies *before* it. */
  attemptForCandidate: number;
  /** Server-advised delay, if the provider sent one. */
  retryAfterMs?: number;
  config: BackoffConfig;
  respectRetryAfter: boolean;
  random?: RandomFn;
}

/**
 * Compute the delay to apply before a retry.
 *
 * Exponential in the attempt number, capped at `maxDelayMs`, with symmetric
 * multiplicative jitter. A server-advised `Retry-After` takes precedence when
 * `respectRetryAfter` is set — the provider knows its own capacity better than
 * our curve does — but is still clamped by `maxDelayMs` so a hostile or
 * mistaken header cannot stall a request indefinitely.
 *
 * Jitter is applied to the exponential path only. When we honour an explicit
 * `Retry-After`, waiting *less* than instructed risks an immediate second 429.
 */
export function computeBackoffMs(input: BackoffInput): number {
  const { config, attemptForCandidate, retryAfterMs, respectRetryAfter } = input;
  const random = input.random ?? systemRandom;

  if (respectRetryAfter && retryAfterMs != null && retryAfterMs > 0) {
    return Math.min(retryAfterMs, config.maxDelayMs);
  }

  // attemptForCandidate 2 is the first retry, so exponent starts at 0.
  const exponent = Math.max(0, attemptForCandidate - 2);
  const raw = config.baseDelayMs * Math.pow(config.factor, exponent);
  const capped = Math.min(raw, config.maxDelayMs);

  if (config.jitterRatio <= 0) return Math.round(capped);

  // Uniform in [capped * (1 - r), capped * (1 + r)], then clamped.
  const spread = capped * config.jitterRatio;
  const jittered = capped - spread + random() * spread * 2;
  return Math.round(Math.min(Math.max(0, jittered), config.maxDelayMs));
}

/** Injectable sleep, so tests do not spend real time. */
export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export const systemSleep: SleepFn = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (ms <= 0) {
      resolve();
      return;
    }
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
