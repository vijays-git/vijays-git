import { DEFAULT_RESILIENCE } from '../policy/defaults.js';
import type { BreakerConfig } from '../policy/types.js';
import { safeTelemetry, type TelemetryHooks } from '../telemetry/hooks.js';
import type { Clock, HealthProvider, ProviderId } from '../types.js';
import { systemClock } from '../types.js';
import type { BreakerSnapshot, CircuitState } from './types.js';

interface BreakerEntry {
  state: CircuitState;
  /** Timestamps of health-counting failures, within the rolling window. */
  failureTimes: number[];
  /** Consecutive successes since entering half-open. */
  halfOpenSuccesses: number;
  /** Probes currently in flight while half-open. */
  inFlightProbes: number;
  openedAt?: number;
  retryAt?: number;
}

/**
 * Per-provider (or per-model) circuit breaker.
 *
 * Implements `HealthProvider`, so a registry instance can be handed straight to
 * `ModelRouter` — an open breaker removes its models from consideration during
 * *routing*, not just during execution. That is the point: once a provider is
 * known bad, requests should stop being routed to it at all rather than paying
 * a failed attempt first.
 *
 * State machine:
 *
 *   closed ──(failureThreshold failures within rollingWindowMs)──▶ open
 *   open   ──(openDurationMs elapsed)──────────────────────────▶ half-open
 *   half-open ──(successesToClose successes)────────────────────▶ closed
 *   half-open ──(any failure)───────────────────────────────────▶ open
 *
 * All mutable state lives here and nowhere else, which keeps `ModelRouter.route`
 * a pure function of its inputs plus this snapshot.
 */
export class CircuitBreakerRegistry implements HealthProvider {
  private readonly config: BreakerConfig;
  private readonly clock: Clock;
  private readonly telemetry: Required<TelemetryHooks>;
  private readonly entries = new Map<string, BreakerEntry>();

  constructor(
    options: {
      config?: Partial<BreakerConfig>;
      clock?: Clock;
      telemetry?: TelemetryHooks;
    } = {},
  ) {
    this.config = { ...DEFAULT_RESILIENCE.breaker, ...options.config };
    this.clock = options.clock ?? systemClock;
    this.telemetry = safeTelemetry(options.telemetry);
  }

  /** Breaker key for a model, honouring the configured scope. */
  keyFor(modelId: string, provider: ProviderId): string {
    return this.config.scope === 'model' ? modelId : provider;
  }

  // --- HealthProvider ------------------------------------------------------

  isAvailable(modelId: string, provider: ProviderId): boolean {
    const key = this.keyFor(modelId, provider);
    const entry = this.get(key);
    this.maybeTransitionToHalfOpen(key, entry);

    if (entry.state === 'closed') return true;
    if (entry.state === 'open') return false;
    // Half-open: admit only a bounded number of probes.
    return entry.inFlightProbes < this.config.halfOpenMaxProbes;
  }

  /**
   * A graded health signal for scoring.
   *
   * Closed and clean is 1. Closed with recent failures degrades linearly toward
   * 0.2 as failures approach the threshold, so the scorer starts preferring
   * healthier providers *before* the breaker actually trips. Half-open is 0.3 —
   * usable, but not a first choice.
   */
  healthScore(modelId: string, provider: ProviderId): number {
    const key = this.keyFor(modelId, provider);
    const entry = this.get(key);
    this.maybeTransitionToHalfOpen(key, entry);

    if (entry.state === 'open') return 0;
    if (entry.state === 'half-open') return 0.3;

    const recent = this.pruneFailures(entry).length;
    if (recent === 0) return 1;
    const ratio = Math.min(1, recent / this.config.failureThreshold);
    return Math.max(0.2, 1 - ratio * 0.8);
  }

  // --- Outcome recording ---------------------------------------------------

  /** Record a probe starting while half-open, so concurrency stays bounded. */
  probeStarted(modelId: string, provider: ProviderId): void {
    const entry = this.get(this.keyFor(modelId, provider));
    if (entry.state === 'half-open') entry.inFlightProbes++;
  }

  recordSuccess(modelId: string, provider: ProviderId): void {
    const key = this.keyFor(modelId, provider);
    const entry = this.get(key);

    if (entry.state === 'half-open') {
      entry.inFlightProbes = Math.max(0, entry.inFlightProbes - 1);
      entry.halfOpenSuccesses++;
      if (entry.halfOpenSuccesses >= this.config.successesToClose) {
        this.transition(key, entry, 'closed', 'probe succeeded');
      }
      return;
    }

    // A success in the closed state clears accumulated failures — we only care
    // about consecutive-ish trouble, not lifetime totals.
    entry.failureTimes = [];
  }

  /**
   * Record a failure.
   *
   * `countsAgainstHealth` comes from the failure classification: a 400 is our
   * bug and must not trip the provider's breaker, while a 529 must.
   */
  recordFailure(
    modelId: string,
    provider: ProviderId,
    countsAgainstHealth = true,
  ): void {
    const key = this.keyFor(modelId, provider);
    const entry = this.get(key);

    if (entry.state === 'half-open') {
      entry.inFlightProbes = Math.max(0, entry.inFlightProbes - 1);
      if (countsAgainstHealth) {
        this.transition(key, entry, 'open', 'probe failed while half-open');
      }
      return;
    }

    if (!countsAgainstHealth) return;

    const now = this.clock.now();
    entry.failureTimes.push(now);
    this.pruneFailures(entry);

    if (entry.failureTimes.length >= this.config.failureThreshold) {
      this.transition(
        key,
        entry,
        'open',
        `${entry.failureTimes.length} failure(s) within ` +
          `${this.config.rollingWindowMs}ms`,
      );
    }
  }

  // --- Introspection -------------------------------------------------------

  snapshot(key: string): BreakerSnapshot {
    const entry = this.get(key);
    this.maybeTransitionToHalfOpen(key, entry);
    return {
      key,
      state: entry.state,
      failures: this.pruneFailures(entry).length,
      successes: entry.halfOpenSuccesses,
      openedAt: entry.openedAt,
      retryAt: entry.retryAt,
    };
  }

  snapshots(): BreakerSnapshot[] {
    return [...this.entries.keys()].map((key) => this.snapshot(key));
  }

  /** Force a breaker open — for drills, or to drain a provider deliberately. */
  trip(key: string, reason = 'manually tripped'): void {
    this.transition(key, this.get(key), 'open', reason);
  }

  /** Clear one breaker, or all of them when no key is given. */
  reset(key?: string): void {
    if (key == null) {
      this.entries.clear();
      return;
    }
    this.entries.delete(key);
  }

  // --- Internals -----------------------------------------------------------

  private get(key: string): BreakerEntry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        state: 'closed',
        failureTimes: [],
        halfOpenSuccesses: 0,
        inFlightProbes: 0,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private pruneFailures(entry: BreakerEntry): number[] {
    const cutoff = this.clock.now() - this.config.rollingWindowMs;
    entry.failureTimes = entry.failureTimes.filter((t) => t >= cutoff);
    return entry.failureTimes;
  }

  private maybeTransitionToHalfOpen(key: string, entry: BreakerEntry): void {
    if (entry.state !== 'open') return;
    if (entry.retryAt != null && this.clock.now() >= entry.retryAt) {
      this.transition(key, entry, 'half-open', 'open duration elapsed');
    }
  }

  private transition(
    key: string,
    entry: BreakerEntry,
    next: CircuitState,
    reason: string,
  ): void {
    const previousState = entry.state;
    if (previousState === next) return;

    entry.state = next;
    const now = this.clock.now();

    switch (next) {
      case 'open':
        entry.openedAt = now;
        entry.retryAt = now + this.config.openDurationMs;
        entry.halfOpenSuccesses = 0;
        entry.inFlightProbes = 0;
        break;
      case 'half-open':
        entry.halfOpenSuccesses = 0;
        entry.inFlightProbes = 0;
        break;
      case 'closed':
        entry.failureTimes = [];
        entry.halfOpenSuccesses = 0;
        entry.inFlightProbes = 0;
        entry.openedAt = undefined;
        entry.retryAt = undefined;
        break;
    }

    this.telemetry.onBreakerStateChange({
      snapshot: {
        key,
        state: entry.state,
        failures: entry.failureTimes.length,
        successes: entry.halfOpenSuccesses,
        openedAt: entry.openedAt,
        retryAt: entry.retryAt,
      },
      previousState,
      reason,
    });
  }
}

/** A `HealthProvider` that reports everything healthy. Useful in tests. */
export const alwaysHealthy: HealthProvider = {
  healthScore: () => 1,
  isAvailable: () => true,
};
