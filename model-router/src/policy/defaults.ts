import type { Priority, ScoreWeights } from '../types.js';
import type { ResilienceConfig, RoutingPolicy, TaskPolicy } from './types.js';

/**
 * Weight profiles.
 *
 * Weights are relative, not absolute — they are normalized to sum to 1 before
 * scoring, so `{quality: 5, cost: 1}` and `{quality: 50, cost: 10}` are the
 * same policy. `health` carries meaningful weight in every profile: routing to
 * a model whose provider is failing is never the right trade.
 */
export const DEFAULT_WEIGHT_PROFILES: Record<Priority, ScoreWeights> = {
  cost: {
    quality: 0.15,
    cost: 0.5,
    latency: 0.1,
    capability: 0.1,
    affinity: 0.05,
    health: 0.1,
  },
  latency: {
    quality: 0.15,
    cost: 0.1,
    latency: 0.5,
    capability: 0.1,
    affinity: 0.05,
    health: 0.1,
  },
  quality: {
    quality: 0.55,
    cost: 0.08,
    latency: 0.07,
    capability: 0.15,
    affinity: 0.05,
    health: 0.1,
  },
  balanced: {
    quality: 0.3,
    cost: 0.25,
    latency: 0.2,
    capability: 0.1,
    affinity: 0.05,
    health: 0.1,
  },
};

/**
 * Task policies for the well-known task types.
 *
 * These encode the actual product judgements — an autocomplete must be fast and
 * cheap and does not need reasoning; a refactor needs tool calling, long
 * context and the best coding model available.
 */
export const DEFAULT_TASK_POLICIES: Record<string, TaskPolicy> = {
  'code-completion': {
    priority: 'latency',
    qualityDimension: 'coding',
    maxLatencyMs: 1200,
    minQuality: 65,
    expectedOutputTokens: 96,
    preferredCapabilities: ['fim', 'streaming'],
    allowedTiers: ['economy', 'balanced'],
  },
  'title-generation': {
    priority: 'cost',
    qualityDimension: 'instructionFollowing',
    minQuality: 60,
    expectedOutputTokens: 24,
    maxLatencyMs: 3000,
    allowedTiers: ['economy'],
  },
  'commit-message': {
    priority: 'cost',
    qualityDimension: 'instructionFollowing',
    minQuality: 70,
    expectedOutputTokens: 128,
    allowedTiers: ['economy', 'balanced'],
  },
  classification: {
    priority: 'cost',
    qualityDimension: 'instructionFollowing',
    minQuality: 70,
    expectedOutputTokens: 32,
    preferredCapabilities: ['structured-output', 'json-mode'],
    allowedTiers: ['economy', 'balanced'],
  },
  chat: {
    priority: 'balanced',
    qualityDimension: 'general',
    minQuality: 75,
    expectedOutputTokens: 800,
    preferredCapabilities: ['streaming'],
  },
  'code-explanation': {
    priority: 'balanced',
    qualityDimension: 'coding',
    minQuality: 75,
    expectedOutputTokens: 700,
    preferredCapabilities: ['streaming'],
  },
  'doc-generation': {
    priority: 'balanced',
    qualityDimension: 'general',
    minQuality: 78,
    expectedOutputTokens: 1500,
  },
  'code-generation': {
    priority: 'balanced',
    qualityDimension: 'coding',
    minQuality: 85,
    expectedOutputTokens: 2000,
    preferredCapabilities: ['streaming', 'tools'],
  },
  'code-edit': {
    priority: 'balanced',
    qualityDimension: 'coding',
    minQuality: 85,
    expectedOutputTokens: 1200,
    preferredCapabilities: ['streaming'],
  },
  'test-generation': {
    priority: 'balanced',
    qualityDimension: 'coding',
    minQuality: 85,
    expectedOutputTokens: 2000,
  },
  'bug-fix': {
    priority: 'quality',
    qualityDimension: 'reasoning',
    minQuality: 88,
    expectedOutputTokens: 2000,
    preferredCapabilities: ['reasoning', 'tools'],
  },
  'code-review': {
    priority: 'quality',
    qualityDimension: 'coding',
    minQuality: 88,
    expectedOutputTokens: 2500,
    preferredCapabilities: ['reasoning', 'long-context'],
  },
  refactor: {
    priority: 'quality',
    qualityDimension: 'coding',
    minQuality: 90,
    expectedOutputTokens: 8000,
    requiredCapabilities: ['tools'],
    preferredCapabilities: ['long-context', 'reasoning', 'prompt-caching'],
    allowedTiers: ['frontier', 'balanced'],
  },
  'agentic-tool-use': {
    priority: 'quality',
    qualityDimension: 'reasoning',
    minQuality: 90,
    expectedOutputTokens: 8000,
    requiredCapabilities: ['tools', 'streaming'],
    preferredCapabilities: ['parallel-tool-calls', 'reasoning', 'prompt-caching'],
    allowedTiers: ['frontier'],
  },
};

export const DEFAULT_RESILIENCE: ResilienceConfig = {
  maxAttemptsPerCandidate: 2,
  maxTotalAttempts: 5,
  maxCandidates: 3,
  respectRetryAfter: true,
  backoff: {
    baseDelayMs: 500,
    factor: 2,
    maxDelayMs: 20_000,
    jitterRatio: 0.25,
  },
  breaker: {
    failureThreshold: 5,
    rollingWindowMs: 60_000,
    openDurationMs: 30_000,
    halfOpenMaxProbes: 1,
    successesToClose: 2,
    scope: 'provider',
  },
};

/** The shipped default policy. Deep-clone before mutating. */
export const DEFAULT_POLICY: RoutingPolicy = {
  name: 'code-studio-default',
  version: '1.0.0',

  defaultPriority: 'balanced',
  weightProfiles: DEFAULT_WEIGHT_PROFILES,
  defaultQualityDimension: 'general',

  tasks: DEFAULT_TASK_POLICIES,

  blockedProviders: [],
  blockedModels: [],
  blockedTags: [],

  defaults: {
    expectedOutputTokens: 1000,
    outputTokenReserve: 1024,
    contextUtilizationLimit: 0.9,
  },

  // Cost first: among models that scored identically, the cheaper one is the
  // better default. Then quality, then ID for absolute determinism.
  tieBreakers: ['cost-asc', 'quality-desc', 'id-asc'],

  resilience: DEFAULT_RESILIENCE,
};
