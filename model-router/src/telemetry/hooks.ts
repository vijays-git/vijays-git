import type { AttemptRecord, BreakerSnapshot } from '../resilience/types.js';
import type {
  ModelDescriptor,
  Rejection,
  RoutingDecision,
  RoutingRequest,
} from '../types.js';

/**
 * Telemetry is a set of synchronous callbacks, not a logging framework.
 *
 * The router imposes no dependency on how you observe it — wire these to
 * OpenTelemetry, a metrics client, structured logs, or nothing at all. Hooks
 * must not throw; `safeTelemetry` wraps a set so a broken hook cannot take down
 * a routing decision.
 */
export interface TelemetryHooks {
  /** A routing decision completed successfully. */
  onDecision?(event: DecisionEvent): void;
  /** No candidate survived hard filtering. */
  onNoEligibleModel?(event: NoEligibleModelEvent): void;
  /** One provider invocation finished (success, failure or skip). */
  onAttempt?(event: AttemptEvent): void;
  /** Execution moved from one candidate to the next. */
  onFailover?(event: FailoverEvent): void;
  /** A circuit breaker changed state. */
  onBreakerStateChange?(event: BreakerStateChangeEvent): void;
  /** Execution finished, successfully or not. */
  onExecutionComplete?(event: ExecutionCompleteEvent): void;
}

export interface DecisionEvent {
  request: RoutingRequest;
  decision: RoutingDecision;
  /** Wall-clock time spent computing the decision, milliseconds. */
  durationMs: number;
}

export interface NoEligibleModelEvent {
  request: RoutingRequest;
  rejected: readonly Rejection[];
  candidatesConsidered: number;
}

export interface AttemptEvent {
  requestId?: string;
  attempt: AttemptRecord;
}

export interface FailoverEvent {
  requestId?: string;
  from: ModelDescriptor;
  to: ModelDescriptor;
  reason: string;
  attemptsSoFar: number;
}

export interface BreakerStateChangeEvent {
  snapshot: BreakerSnapshot;
  previousState: BreakerSnapshot['state'];
  reason: string;
}

export interface ExecutionCompleteEvent {
  requestId?: string;
  outcome: 'success' | 'failure';
  model?: ModelDescriptor;
  attempts: readonly AttemptRecord[];
  totalDurationMs: number;
  failedOver: boolean;
}

/**
 * Wrap hooks so a throwing hook is swallowed rather than failing the request.
 * A telemetry bug must never become a routing outage.
 */
export function safeTelemetry(hooks: TelemetryHooks = {}): Required<TelemetryHooks> {
  const wrap = <T>(fn: ((event: T) => void) | undefined) =>
    (event: T): void => {
      if (!fn) return;
      try {
        fn(event);
      } catch {
        // Intentionally ignored — see above.
      }
    };

  return {
    onDecision: wrap(hooks.onDecision),
    onNoEligibleModel: wrap(hooks.onNoEligibleModel),
    onAttempt: wrap(hooks.onAttempt),
    onFailover: wrap(hooks.onFailover),
    onBreakerStateChange: wrap(hooks.onBreakerStateChange),
    onExecutionComplete: wrap(hooks.onExecutionComplete),
  };
}
