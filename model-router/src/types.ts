/**
 * Core domain types for the Code Studio model router.
 *
 * Everything here is data — no behaviour, no I/O. The router is a pure function
 * of (catalog, policy, request) -> decision.
 */

/** Providers the catalog knows how to describe. */
export type ProviderId =
  | 'anthropic'
  | 'openai'
  | 'azure-openai'
  | 'google'
  | 'openrouter';

export const PROVIDER_IDS: readonly ProviderId[] = [
  'anthropic',
  'openai',
  'azure-openai',
  'google',
  'openrouter',
];

/**
 * Capabilities a request can require (hard) or prefer (soft).
 *
 * Hard requirements are filters; preferred capabilities feed the `capability`
 * score dimension.
 */
export type Capability =
  | 'tools'
  | 'parallel-tool-calls'
  | 'streaming'
  | 'vision'
  | 'json-mode'
  | 'structured-output'
  | 'reasoning'
  | 'prompt-caching'
  | 'fim'
  | 'long-context';

export const CAPABILITIES: readonly Capability[] = [
  'tools',
  'parallel-tool-calls',
  'streaming',
  'vision',
  'json-mode',
  'structured-output',
  'reasoning',
  'prompt-caching',
  'fim',
  'long-context',
];

/**
 * Task types the shipped policy has opinions about. Callers may pass any
 * string — unknown task types fall through to the default weight profile.
 */
export type WellKnownTaskType =
  | 'chat'
  | 'code-completion'
  | 'code-generation'
  | 'code-edit'
  | 'refactor'
  | 'code-review'
  | 'test-generation'
  | 'bug-fix'
  | 'code-explanation'
  | 'commit-message'
  | 'doc-generation'
  | 'classification'
  | 'agentic-tool-use'
  | 'title-generation';

// The `string & {}` intersection keeps editor autocomplete for the well-known
// values while still accepting arbitrary task types.
export type TaskType = WellKnownTaskType | (string & {});

/** Which dimension the caller wants optimized. Selects a weight profile. */
export type Priority = 'cost' | 'latency' | 'quality' | 'balanced';

/** Coarse capability/price band, used for reporting and policy allow-lists. */
export type ModelTier = 'frontier' | 'balanced' | 'economy';

/** Coarse latency band, used for reporting and policy allow-lists. */
export type LatencyClass = 'fast' | 'medium' | 'slow';

/** USD per million tokens. */
export interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Price for input tokens served from a provider-side prompt cache. */
  cachedInputPerMTok?: number;
  /** Price for writing input tokens into a provider-side prompt cache. */
  cacheWriteInputPerMTok?: number;
}

export interface ModelLatency {
  class: LatencyClass;
  /** Median time to first token, milliseconds. */
  ttftMs: number;
  /** Median sustained output throughput. */
  tokensPerSecond: number;
}

/**
 * Authored quality priors on a 0–100 scale. These are judgements, not
 * measurements — override them with your own eval results.
 */
export interface ModelQuality {
  general: number;
  coding: number;
  reasoning: number;
  instructionFollowing: number;
}

export type QualityDimension = keyof ModelQuality;

export interface ModelDescriptor {
  /** Catalog-unique key. Convention: `<provider>/<providerModelId>`. */
  id: string;
  provider: ProviderId;
  /** The string to send in the provider's `model` field. */
  providerModelId: string;
  displayName: string;
  /** Model family, for grouping (e.g. `claude-opus`, `gpt-5`). */
  family: string;
  /** Max input tokens (context window). */
  contextWindow: number;
  maxOutputTokens: number;
  capabilities: readonly Capability[];
  pricing: ModelPricing;
  latency: ModelLatency;
  quality: ModelQuality;
  tier: ModelTier;
  /** Deprecated models are filtered out unless the request opts in. */
  deprecated?: boolean;
  releasedAt?: string;
  /** Free-form labels a policy can allow-list or deny-list against. */
  tags?: readonly string[];
  /**
   * True when this entry's pricing has NOT been verified against the
   * provider's published price list. Surfaced by `validate` as a warning.
   */
  pricingUnverified?: boolean;
}

/** Weights for the six score dimensions. Need not sum to 1 — they are normalized. */
export interface ScoreWeights {
  quality: number;
  cost: number;
  latency: number;
  capability: number;
  affinity: number;
  health: number;
}

export type ScoreDimension = keyof ScoreWeights;

export const SCORE_DIMENSIONS: readonly ScoreDimension[] = [
  'quality',
  'cost',
  'latency',
  'capability',
  'affinity',
  'health',
];

/** Ordered, deterministic tie-breakers applied to equal total scores. */
export type TieBreaker =
  | 'cost-asc'
  | 'cost-desc'
  | 'quality-desc'
  | 'latency-asc'
  | 'context-desc'
  | 'tier-economy-first'
  | 'tier-frontier-first'
  | 'id-asc';

/** Why a candidate was removed before scoring. */
export type RejectionReason =
  | 'missing-required-capability'
  | 'context-window-too-small'
  | 'output-cap-too-small'
  | 'over-cost-budget'
  | 'over-latency-budget'
  | 'below-min-quality'
  | 'provider-excluded-by-request'
  | 'model-excluded-by-request'
  | 'provider-blocked-by-policy'
  | 'model-blocked-by-policy'
  | 'not-in-allowed-models'
  | 'not-in-preferred-providers'
  | 'deprecated'
  | 'tag-denied-by-policy'
  | 'circuit-open'
  | 'unhealthy'
  | 'pinned-model-mismatch';

export interface Rejection {
  modelId: string;
  provider: ProviderId;
  reason: RejectionReason;
  /** Human-readable explanation, safe to log. */
  detail: string;
}

export interface RoutingRequest {
  taskType: TaskType;
  /**
   * Prompt text, used only to estimate input tokens when
   * `estimatedInputTokens` is absent. Never stored or transformed.
   */
  prompt?: string;
  /** Preferred over `prompt` — pass a real tokenizer's count when you have one. */
  estimatedInputTokens?: number;
  /** Expected completion length. Falls back to policy defaults. */
  expectedOutputTokens?: number;
  /** Input tokens expected to be served from a provider prompt cache. */
  cachedInputTokens?: number;

  requiredCapabilities?: readonly Capability[];
  preferredCapabilities?: readonly Capability[];

  /** Selects a weight profile. Falls back to task policy, then policy default. */
  priority?: Priority;
  /** Per-request weight overrides, merged over the selected profile. */
  weights?: Partial<ScoreWeights>;

  /** Bypass scoring and select this model, if it survives hard filtering. */
  pinnedModel?: string;

  /** Providers that receive an affinity bonus, in descending preference. */
  preferredProviders?: readonly ProviderId[];
  /** When true, `preferredProviders` becomes a hard allow-list. */
  restrictToPreferredProviders?: boolean;
  excludedProviders?: readonly ProviderId[];
  excludedModels?: readonly string[];

  maxCostPerRequestUsd?: number;
  maxLatencyMs?: number;
  /** Minimum task-weighted quality score, 0–100. */
  minQuality?: number;
  /** Allow deprecated models to be considered. Default false. */
  allowDeprecated?: boolean;

  /** Correlation id, echoed into the decision and telemetry events. */
  requestId?: string;
  tenantId?: string;
  metadata?: Record<string, unknown>;
}

/** Per-dimension normalized scores, each in [0, 1]. */
export type ComponentScores = Record<ScoreDimension, number>;

export interface ScoredCandidate {
  model: ModelDescriptor;
  /** 1-based position in the ranked list. Rank 1 is the selected model. */
  rank: number;
  /** Weighted total in [0, 1]. */
  score: number;
  components: ComponentScores;
  /** Weight × component, per dimension — shows what actually drove the score. */
  contributions: ComponentScores;
  estimatedCostUsd: number;
  estimatedLatencyMs: number;
  /** Task-weighted quality, 0–100. */
  effectiveQuality: number;
  /** Short human-readable notes, e.g. "preferred provider". */
  notes: string[];
}

export interface TokenEstimate {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** True when input tokens were estimated from `prompt` rather than supplied. */
  inputEstimated: boolean;
}

export interface RoutingDecision {
  requestId?: string;
  taskType: TaskType;
  policyName: string;
  policyVersion: string;
  catalogVersion: string;
  priority: Priority;
  /** Effective weights after profile + task + request merging. */
  weights: ScoreWeights;
  qualityDimension: QualityDimension;
  tokens: TokenEstimate;
  /** Rank 1. Same object as `candidates[0]`. */
  selected: ScoredCandidate;
  /** Full ranked list. This IS the failover chain. */
  candidates: ScoredCandidate[];
  rejected: Rejection[];
  /** Ordered, human-readable record of how the decision was made. */
  trace: string[];
}

/**
 * Supplies live health signals to the scorer. `CircuitBreakerRegistry`
 * implements this; so can any custom monitor.
 */
export interface HealthProvider {
  /** 0 (unusable) .. 1 (fully healthy). */
  healthScore(modelId: string, provider: ProviderId): number;
  /** False removes the candidate entirely with reason `circuit-open`. */
  isAvailable(modelId: string, provider: ProviderId): boolean;
}

/** Injectable time source, so tests are deterministic. */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };
