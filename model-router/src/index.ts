/**
 * Code Studio Model Router — public API.
 *
 * Quick start:
 *
 * ```ts
 * import { ModelRouter, CircuitBreakerRegistry, executeWithFailover } from '@code-studio/model-router';
 *
 * const breaker = new CircuitBreakerRegistry();
 * const router = new ModelRouter({ health: breaker });
 *
 * const decision = router.route({
 *   taskType: 'code-generation',
 *   estimatedInputTokens: 4_200,
 *   requiredCapabilities: ['tools', 'streaming'],
 *   priority: 'balanced',
 * });
 *
 * const result = await executeWithFailover(decision, async ({ model }) => {
 *   // Your existing provider SDK call — the router never makes it for you.
 *   return callProvider(model.provider, model.providerModelId, payload);
 * }, { breaker });
 * ```
 */

// --- Core types -------------------------------------------------------------
export type {
  Capability,
  Clock,
  ComponentScores,
  HealthProvider,
  LatencyClass,
  ModelDescriptor,
  ModelLatency,
  ModelPricing,
  ModelQuality,
  ModelTier,
  Priority,
  ProviderId,
  QualityDimension,
  Rejection,
  RejectionReason,
  RoutingDecision,
  RoutingRequest,
  ScoreDimension,
  ScoreWeights,
  ScoredCandidate,
  TaskType,
  TieBreaker,
  TokenEstimate,
  WellKnownTaskType,
} from './types.js';
export { CAPABILITIES, PROVIDER_IDS, SCORE_DIMENSIONS, systemClock } from './types.js';

// --- Errors -----------------------------------------------------------------
export {
  AllCandidatesFailedError,
  NoEligibleModelError,
  PolicyValidationError,
  RouterError,
  UnknownModelError,
  describeError,
} from './errors.js';

// --- Catalog ----------------------------------------------------------------
export {
  CATALOG_VERSION,
  DEFAULT_CATALOG,
  ModelCatalog,
  PRICING_AS_OF,
  defaultCatalog,
} from './catalog/index.js';
export type { CatalogFilter } from './catalog/index.js';

// --- Policy -----------------------------------------------------------------
export {
  DEFAULT_POLICY,
  DEFAULT_RESILIENCE,
  DEFAULT_TASK_POLICIES,
  DEFAULT_WEIGHT_PROFILES,
} from './policy/defaults.js';
export type {
  BackoffConfig,
  BreakerConfig,
  PolicyOverlay,
  ResilienceConfig,
  RouterConfigFile,
  RoutingPolicy,
  TaskPolicy,
} from './policy/types.js';
export {
  applyConfig,
  checkPolicy,
  loadConfigFile,
  mergePolicy,
  parseConfig,
  parseConfigText,
} from './policy/load.js';
export type { LoadedConfig, PolicyCheck } from './policy/load.js';
export {
  catalogOverlayEntrySchema,
  formatZodIssues,
  policyOverlaySchema,
  routerConfigFileSchema,
  taskPolicySchema,
} from './policy/schema.js';

// --- Routing ----------------------------------------------------------------
export { ModelRouter } from './routing/router.js';
export type { ModelRouterOptions } from './routing/router.js';
export { resolveRequest, normalizeWeights } from './routing/resolve.js';
export type { ResolvedRequest } from './routing/resolve.js';
export { filterCandidates } from './routing/filter.js';
export type { EligibleCandidate, FilterResult } from './routing/filter.js';
export { scoreCandidates } from './routing/score.js';
export { explainDecision, explainModel } from './routing/explain.js';
export type { ExplainOptions } from './routing/explain.js';

// --- Cost / tokens ----------------------------------------------------------
export {
  detectContentKind,
  estimateCost,
  estimateLatencyMs,
  estimateTokens,
  formatUsd,
} from './cost.js';
export type { ContentKind, CostBreakdown } from './cost.js';

// --- Resilience -------------------------------------------------------------
export { executeWithFailover } from './resilience/execute.js';
export type { ExecuteOptions } from './resilience/execute.js';
export { CircuitBreakerRegistry, alwaysHealthy } from './resilience/breaker.js';
export { classifyError } from './resilience/classify.js';
export { computeBackoffMs, systemRandom, systemSleep } from './resilience/backoff.js';
export type { RandomFn, SleepFn } from './resilience/backoff.js';
export type {
  AttemptRecord,
  BreakerSnapshot,
  CircuitState,
  ExecutionResult,
  FailureAction,
  FailureClassification,
  InvokeContext,
  InvokeFn,
} from './resilience/types.js';

// --- Telemetry --------------------------------------------------------------
export { safeTelemetry } from './telemetry/hooks.js';
export type {
  AttemptEvent,
  BreakerStateChangeEvent,
  DecisionEvent,
  ExecutionCompleteEvent,
  FailoverEvent,
  NoEligibleModelEvent,
  TelemetryHooks,
} from './telemetry/hooks.js';
