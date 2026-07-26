import type {
  Capability,
  ModelTier,
  Priority,
  ProviderId,
  QualityDimension,
  ScoreWeights,
  TaskType,
  TieBreaker,
} from '../types.js';

/**
 * Per-task-type policy. Every field is optional; anything omitted falls back to
 * the policy-level default.
 *
 * Precedence for a given field is: request > task policy > policy default.
 */
export interface TaskPolicy {
  /** Weight profile to start from for this task. */
  priority?: Priority;
  /** Overrides merged over the selected profile's weights. */
  weights?: Partial<ScoreWeights>;
  /** Which quality dimension this task should be scored on. */
  qualityDimension?: QualityDimension;

  /** Hard requirements — candidates lacking these are rejected. */
  requiredCapabilities?: readonly Capability[];
  /** Soft preferences — feed the `capability` score dimension. */
  preferredCapabilities?: readonly Capability[];

  /** Hard floor on task-weighted quality, 0–100. */
  minQuality?: number;
  /** Hard ceiling on estimated request cost, USD. */
  maxCostPerRequestUsd?: number;
  /** Hard ceiling on estimated latency, milliseconds. */
  maxLatencyMs?: number;

  /** When present, only these model IDs are eligible for this task. */
  allowedModels?: readonly string[];
  deniedModels?: readonly string[];
  allowedTiers?: readonly ModelTier[];
  /** Providers that receive an affinity bonus, in descending preference. */
  preferredProviders?: readonly ProviderId[];

  /** Always use this model when it survives hard filtering. */
  pinnedModel?: string;

  /** Assumed completion length when the request does not supply one. */
  expectedOutputTokens?: number;
}

export interface ResilienceConfig {
  /** Attempts per candidate before failing over. 1 = no retry. */
  maxAttemptsPerCandidate: number;
  /** Total attempts across all candidates. Caps worst-case latency and spend. */
  maxTotalAttempts: number;
  /** Candidates to consider from the ranked list. Extra candidates are ignored. */
  maxCandidates: number;
  backoff: BackoffConfig;
  breaker: BreakerConfig;
  /**
   * Honour a server-advised `Retry-After` even when it exceeds the computed
   * backoff. Capped by `backoff.maxDelayMs`.
   */
  respectRetryAfter: boolean;
}

export interface BackoffConfig {
  /** Delay before the second attempt, milliseconds. */
  baseDelayMs: number;
  /** Multiplier applied per attempt. */
  factor: number;
  /** Upper bound on any single delay. */
  maxDelayMs: number;
  /**
   * Jitter as a fraction of the computed delay, 0–1. `0.2` means the actual
   * delay is uniform in [0.8d, 1.2d]. Prevents thundering-herd retries.
   */
  jitterRatio: number;
}

export interface BreakerConfig {
  /** Consecutive health-counting failures that open the breaker. */
  failureThreshold: number;
  /** Window over which failures are counted, milliseconds. */
  rollingWindowMs: number;
  /** How long the breaker stays open before allowing a probe. */
  openDurationMs: number;
  /** Concurrent probes permitted while half-open. */
  halfOpenMaxProbes: number;
  /** Successful probes required to close the breaker. */
  successesToClose: number;
  /** Breaker granularity: per provider, or per individual model. */
  scope: 'provider' | 'model';
}

export interface RoutingPolicy {
  name: string;
  version: string;

  /** Weight profile used when neither request nor task policy specifies one. */
  defaultPriority: Priority;
  /** One weight set per priority. All four must be present. */
  weightProfiles: Record<Priority, ScoreWeights>;
  /** Quality dimension used when a task policy does not override it. */
  defaultQualityDimension: QualityDimension;

  /** Per-task-type overrides, keyed by task type. */
  tasks: Record<string, TaskPolicy>;

  /** Providers blocked for every request in this deployment. */
  blockedProviders: readonly ProviderId[];
  /** Model IDs blocked for every request in this deployment. */
  blockedModels: readonly string[];
  /** Models carrying any of these tags are rejected. */
  blockedTags: readonly string[];

  defaults: {
    /** Assumed completion length when neither request nor task supplies one. */
    expectedOutputTokens: number;
    /**
     * Extra output-token headroom required when checking the context window,
     * so a model is not selected that can only just fit the input.
     */
    outputTokenReserve: number;
    /**
     * Fraction of the context window that may be consumed by input + reserved
     * output. `0.9` keeps 10% headroom for tokenizer estimation error.
     */
    contextUtilizationLimit: number;
  };

  /** Applied in order to break score ties. Always ends deterministically. */
  tieBreakers: readonly TieBreaker[];

  resilience: ResilienceConfig;
}

/** A deep-partial policy, as produced by a JSON/YAML overlay file. */
export interface PolicyOverlay {
  name?: string;
  version?: string;
  defaultPriority?: Priority;
  weightProfiles?: Partial<Record<Priority, Partial<ScoreWeights>>>;
  defaultQualityDimension?: QualityDimension;
  tasks?: Record<string, TaskPolicy>;
  blockedProviders?: readonly ProviderId[];
  blockedModels?: readonly string[];
  blockedTags?: readonly string[];
  defaults?: Partial<RoutingPolicy['defaults']>;
  tieBreakers?: readonly TieBreaker[];
  resilience?: {
    maxAttemptsPerCandidate?: number;
    maxTotalAttempts?: number;
    maxCandidates?: number;
    respectRetryAfter?: boolean;
    backoff?: Partial<BackoffConfig>;
    breaker?: Partial<BreakerConfig>;
  };
}

/** Shape of a combined policy + catalog-overlay configuration file. */
export interface RouterConfigFile {
  policy?: PolicyOverlay;
  /** Catalog patches, merged over the default catalog by `id`. */
  catalog?: unknown[];
  catalogVersion?: string;
  pricingAsOf?: string;
}

export type { TaskType };
