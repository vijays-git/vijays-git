import type { ModelDescriptor, ProviderId } from '../types.js';

/** How the executor should react to a thrown error. */
export type FailureAction =
  | 'retry-same-model'
  | 'try-next-model'
  | 'fatal';

/** Normalized classification of a provider failure. */
export interface FailureClassification {
  action: FailureAction;
  /** Coarse kind, used for telemetry and breaker accounting. */
  kind:
    | 'rate-limited'
    | 'overloaded'
    | 'server-error'
    | 'timeout'
    | 'network'
    | 'auth'
    | 'model-not-found'
    | 'context-length'
    | 'invalid-request'
    | 'content-filter'
    | 'unknown';
  /** HTTP status, when one could be determined. */
  status?: number;
  /** Server-advised wait, milliseconds, from `Retry-After` or equivalent. */
  retryAfterMs?: number;
  /**
   * Whether this failure counts against the provider's circuit breaker.
   * Caller errors (400, content filter) do not — they are our bug, not the
   * provider being unhealthy.
   */
  countsAgainstHealth: boolean;
}

export interface AttemptRecord {
  /** 1-based across the whole execution, not per candidate. */
  attempt: number;
  modelId: string;
  provider: ProviderId;
  /** Rank of the candidate in the routing decision. */
  candidateRank: number;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  outcome: 'success' | 'failure' | 'skipped';
  /** Present when `outcome` is `failure`. */
  classification?: FailureClassification;
  /** Present when `outcome` is `failure`. */
  error?: unknown;
  /** Present when `outcome` is `skipped` — why the candidate was not tried. */
  skipReason?: 'circuit-open' | 'budget-exhausted' | 'deadline-exceeded';
  /** Backoff applied *before* this attempt. */
  waitedMs: number;
}

/**
 * The caller-supplied function that actually talks to a provider.
 *
 * The router never imports a provider SDK; this is the seam. Throw on failure —
 * the executor classifies the thrown error and decides whether to retry the
 * same model, fail over, or give up.
 */
export type InvokeFn<T> = (context: InvokeContext) => Promise<T>;

export interface InvokeContext {
  model: ModelDescriptor;
  /** 1-based rank of this candidate in the routing decision. */
  candidateRank: number;
  /** 1-based attempt number for *this* candidate. */
  attemptForCandidate: number;
  /** 1-based attempt number across the whole execution. */
  attempt: number;
  /** Milliseconds remaining before `deadlineMs` elapses, if one was set. */
  remainingMs?: number;
  /** Aborted when the overall deadline elapses, if `deadlineMs` was set. */
  signal?: AbortSignal;
}

export interface ExecutionResult<T> {
  value: T;
  /** The model that ultimately succeeded. */
  model: ModelDescriptor;
  /** Every attempt made, in order — including skips and failures. */
  attempts: AttemptRecord[];
  /** True when the successful model was not the router's first choice. */
  failedOver: boolean;
  totalDurationMs: number;
}

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface BreakerSnapshot {
  key: string;
  state: CircuitState;
  failures: number;
  successes: number;
  /** When the breaker last opened, epoch ms. */
  openedAt?: number;
  /** When the breaker will next allow a probe, epoch ms. */
  retryAt?: number;
}
