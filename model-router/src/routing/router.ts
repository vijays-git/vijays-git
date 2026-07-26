import { ModelCatalog, defaultCatalog, type CatalogFilter } from '../catalog/index.js';
import { formatUsd } from '../cost.js';
import { NoEligibleModelError } from '../errors.js';
import { DEFAULT_POLICY } from '../policy/defaults.js';
import type { RoutingPolicy } from '../policy/types.js';
import { safeTelemetry, type TelemetryHooks } from '../telemetry/hooks.js';
import type {
  Clock,
  HealthProvider,
  ModelDescriptor,
  RoutingDecision,
  RoutingRequest,
} from '../types.js';
import { systemClock } from '../types.js';
import { filterCandidates } from './filter.js';
import { resolveRequest, type ResolvedRequest } from './resolve.js';
import { scoreCandidates } from './score.js';

export interface ModelRouterOptions {
  catalog?: ModelCatalog | readonly ModelDescriptor[];
  policy?: RoutingPolicy;
  /** Live health signals. `CircuitBreakerRegistry` is the usual choice. */
  health?: HealthProvider;
  telemetry?: TelemetryHooks;
  /** Injectable clock — only used to time decisions for telemetry. */
  clock?: Clock;
}

/**
 * The routing engine.
 *
 * `route()` is a pure function of (catalog, policy, request, health snapshot).
 * It performs no I/O, no network calls and no mutation, so one instance is safe
 * to share across concurrent requests.
 */
export class ModelRouter {
  readonly catalog: ModelCatalog;
  readonly policy: RoutingPolicy;
  private readonly health?: HealthProvider;
  private readonly telemetry: Required<TelemetryHooks>;
  private readonly clock: Clock;

  constructor(options: ModelRouterOptions = {}) {
    this.catalog =
      options.catalog instanceof ModelCatalog
        ? options.catalog
        : options.catalog
          ? new ModelCatalog(options.catalog)
          : defaultCatalog;
    this.policy = options.policy ?? DEFAULT_POLICY;
    this.health = options.health;
    this.telemetry = safeTelemetry(options.telemetry);
    this.clock = options.clock ?? systemClock;
  }

  /**
   * Decide which model to use.
   *
   * @throws {NoEligibleModelError} when no catalog entry satisfies the
   *   request's hard constraints. The error carries every rejection reason.
   */
  route(request: RoutingRequest): RoutingDecision {
    const startedAt = this.clock.now();
    const trace: string[] = [];

    const resolved = resolveRequest(request, this.policy);
    this.traceResolution(trace, request, resolved);

    const { eligible, rejected } = filterCandidates(
      this.catalog.all(),
      resolved,
      this.health,
    );

    trace.push(
      `Filtered ${this.catalog.size()} catalog model(s) -> ${eligible.length} ` +
        `eligible, ${rejected.length} rejected`,
    );

    if (eligible.length === 0) {
      this.telemetry.onNoEligibleModel({
        request,
        rejected,
        candidatesConsidered: this.catalog.size(),
      });
      throw new NoEligibleModelError(request, rejected);
    }

    const candidates = scoreCandidates(eligible, resolved, this.policy.tieBreakers);
    const selected = candidates[0]!;

    trace.push(
      `Ranked ${candidates.length} candidate(s) with tie-breakers ` +
        `[${this.policy.tieBreakers.join(' -> ')}]`,
    );
    for (const c of candidates) {
      trace.push(
        `  #${c.rank} ${c.model.id} score=${c.score.toFixed(4)} ` +
          `cost=${formatUsd(c.estimatedCostUsd)} latency=${c.estimatedLatencyMs}ms ` +
          `quality=${c.effectiveQuality}` +
          (c.notes.length > 0 ? ` (${c.notes.join('; ')})` : ''),
      );
    }
    trace.push(
      `Selected ${selected.model.id} (${selected.model.provider}); ` +
        `failover chain: ${this.failoverChain(candidates).join(' -> ')}`,
    );

    const decision: RoutingDecision = {
      requestId: request.requestId,
      taskType: request.taskType,
      policyName: this.policy.name,
      policyVersion: this.policy.version,
      catalogVersion: this.catalog.version,
      priority: resolved.priority,
      weights: resolved.weights,
      qualityDimension: resolved.qualityDimension,
      tokens: resolved.tokens,
      selected,
      candidates,
      rejected,
      trace,
    };

    this.telemetry.onDecision({
      request,
      decision,
      durationMs: this.clock.now() - startedAt,
    });

    return decision;
  }

  /**
   * Route without throwing. Returns `undefined` when nothing was eligible —
   * useful in a fallback chain where "no model" is an expected outcome.
   */
  tryRoute(request: RoutingRequest): RoutingDecision | undefined {
    try {
      return this.route(request);
    } catch (err) {
      if (err instanceof NoEligibleModelError) return undefined;
      throw err;
    }
  }

  /** Resolve a request's effective constraints without ranking anything. */
  resolve(request: RoutingRequest): ResolvedRequest {
    return resolveRequest(request, this.policy);
  }

  /** Catalog passthrough, so callers need not hold both objects. */
  listModels(filter?: CatalogFilter): ModelDescriptor[] {
    return this.catalog.filter(filter);
  }

  /** Return a new router with a different policy, sharing catalog and hooks. */
  withPolicy(policy: RoutingPolicy): ModelRouter {
    return new ModelRouter({
      catalog: this.catalog,
      policy,
      health: this.health,
      clock: this.clock,
    });
  }

  private failoverChain(
    candidates: readonly { model: ModelDescriptor }[],
  ): string[] {
    return candidates
      .slice(0, this.policy.resilience.maxCandidates)
      .map((c) => c.model.id);
  }

  private traceResolution(
    trace: string[],
    request: RoutingRequest,
    resolved: ResolvedRequest,
  ): void {
    const known = this.policy.tasks[request.taskType] != null;
    trace.push(
      `Task "${request.taskType}"${known ? '' : ' (no task policy — using defaults)'}; ` +
        `priority=${resolved.priority}; quality dimension=${resolved.qualityDimension}`,
    );
    trace.push(
      `Tokens: input=${resolved.tokens.inputTokens}` +
        `${resolved.tokens.inputEstimated ? ' (estimated from prompt)' : ''}, ` +
        `output=${resolved.tokens.outputTokens}, ` +
        `cached=${resolved.tokens.cachedInputTokens}; ` +
        `required context window >= ${resolved.requiredContextWindow}`,
    );

    const constraints: string[] = [];
    if (resolved.requiredCapabilities.length > 0) {
      constraints.push(`requires [${resolved.requiredCapabilities.join(', ')}]`);
    }
    if (resolved.preferredCapabilities.length > 0) {
      constraints.push(`prefers [${resolved.preferredCapabilities.join(', ')}]`);
    }
    if (resolved.minQuality != null) constraints.push(`minQuality=${resolved.minQuality}`);
    if (resolved.maxCostPerRequestUsd != null) {
      constraints.push(`maxCost=${formatUsd(resolved.maxCostPerRequestUsd)}`);
    }
    if (resolved.maxLatencyMs != null) {
      constraints.push(`maxLatency=${resolved.maxLatencyMs}ms`);
    }
    if (resolved.allowedTiers) {
      constraints.push(`tiers=[${resolved.allowedTiers.join(', ')}]`);
    }
    if (resolved.pinnedModel) constraints.push(`pinned=${resolved.pinnedModel}`);
    if (resolved.preferredProviders.length > 0) {
      constraints.push(
        `preferredProviders=[${resolved.preferredProviders.join(', ')}]` +
          (resolved.restrictToPreferredProviders ? ' (hard)' : ''),
      );
    }
    trace.push(
      constraints.length > 0
        ? `Constraints: ${constraints.join('; ')}`
        : 'Constraints: none',
    );

    const weightSummary = Object.entries(resolved.weights)
      .filter(([, w]) => w > 0)
      .map(([d, w]) => `${d}=${w.toFixed(2)}`)
      .join(' ');
    trace.push(`Weights: ${weightSummary}`);
  }
}
