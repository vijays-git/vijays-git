import { detectContentKind, estimateTokens } from '../cost.js';
import type { RoutingPolicy, TaskPolicy } from '../policy/types.js';
import type {
  Capability,
  ModelTier,
  Priority,
  ProviderId,
  QualityDimension,
  RoutingRequest,
  ScoreWeights,
  TokenEstimate,
} from '../types.js';
import { SCORE_DIMENSIONS } from '../types.js';

/**
 * The fully-resolved constraint set for one request, after applying
 * request > task policy > policy default precedence. Everything downstream
 * (filtering, scoring, tracing) reads only this — never the raw request.
 */
export interface ResolvedRequest {
  taskType: string;
  priority: Priority;
  weights: ScoreWeights;
  qualityDimension: QualityDimension;
  tokens: TokenEstimate;

  requiredCapabilities: Capability[];
  preferredCapabilities: Capability[];

  minQuality?: number;
  maxCostPerRequestUsd?: number;
  maxLatencyMs?: number;

  /** Union of policy-level and task-level allow-lists. Empty = no restriction. */
  allowedModels: Set<string>;
  deniedModels: Set<string>;
  allowedTiers?: ModelTier[];
  blockedProviders: Set<ProviderId>;
  blockedTags: Set<string>;

  preferredProviders: ProviderId[];
  restrictToPreferredProviders: boolean;

  pinnedModel?: string;
  allowDeprecated: boolean;

  /** Minimum context window a candidate must have, derived from token estimates. */
  requiredContextWindow: number;
  /** Minimum output cap a candidate must have. */
  requiredOutputTokens: number;
}

export function resolveRequest(
  request: RoutingRequest,
  policy: RoutingPolicy,
): ResolvedRequest {
  const task: TaskPolicy = policy.tasks[request.taskType] ?? {};

  const priority = request.priority ?? task.priority ?? policy.defaultPriority;
  const qualityDimension =
    task.qualityDimension ?? policy.defaultQualityDimension;

  // Weights: profile -> task override -> request override.
  const weights = normalizeWeights({
    ...policy.weightProfiles[priority],
    ...task.weights,
    ...request.weights,
  });

  const tokens = resolveTokens(request, task, policy);

  const requiredCapabilities = unique([
    ...(task.requiredCapabilities ?? []),
    ...(request.requiredCapabilities ?? []),
  ]);
  // A capability that is hard-required is not also a soft preference — it would
  // give every surviving candidate the same bonus and waste the dimension.
  const preferredCapabilities = unique([
    ...(task.preferredCapabilities ?? []),
    ...(request.preferredCapabilities ?? []),
  ]).filter((c) => !requiredCapabilities.includes(c));

  const requiredOutputTokens = tokens.outputTokens;
  const requiredContextWindow = Math.ceil(
    (tokens.inputTokens + policy.defaults.outputTokenReserve + tokens.outputTokens) /
      policy.defaults.contextUtilizationLimit,
  );

  return {
    taskType: request.taskType,
    priority,
    weights,
    qualityDimension,
    tokens,

    requiredCapabilities,
    preferredCapabilities,

    // The tighter of the two bounds always wins — a request may only narrow a
    // policy constraint, never widen it.
    minQuality: maxDefined(task.minQuality, request.minQuality),
    maxCostPerRequestUsd: minDefined(
      task.maxCostPerRequestUsd,
      request.maxCostPerRequestUsd,
    ),
    maxLatencyMs: minDefined(task.maxLatencyMs, request.maxLatencyMs),

    allowedModels: new Set(task.allowedModels ?? []),
    deniedModels: new Set([
      ...policy.blockedModels,
      ...(task.deniedModels ?? []),
      ...(request.excludedModels ?? []),
    ]),
    allowedTiers: task.allowedTiers ? [...task.allowedTiers] : undefined,
    blockedProviders: new Set<ProviderId>([
      ...policy.blockedProviders,
      ...(request.excludedProviders ?? []),
    ]),
    blockedTags: new Set(policy.blockedTags),

    preferredProviders: [
      ...(request.preferredProviders ?? task.preferredProviders ?? []),
    ],
    restrictToPreferredProviders: request.restrictToPreferredProviders ?? false,

    pinnedModel: request.pinnedModel ?? task.pinnedModel,
    allowDeprecated: request.allowDeprecated ?? false,

    requiredContextWindow,
    requiredOutputTokens,
  };
}

function resolveTokens(
  request: RoutingRequest,
  task: TaskPolicy,
  policy: RoutingPolicy,
): TokenEstimate {
  let inputTokens = request.estimatedInputTokens;
  let inputEstimated = false;

  if (inputTokens == null) {
    if (request.prompt != null) {
      inputTokens = estimateTokens(request.prompt, detectContentKind(request.prompt));
      inputEstimated = true;
    } else {
      inputTokens = 0;
    }
  }

  const outputTokens =
    request.expectedOutputTokens ??
    task.expectedOutputTokens ??
    policy.defaults.expectedOutputTokens;

  const cachedInputTokens = Math.min(request.cachedInputTokens ?? 0, inputTokens);

  return { inputTokens, outputTokens, cachedInputTokens, inputEstimated };
}

/**
 * Scale weights so they sum to 1, making a total score directly comparable
 * across weight profiles and interpretable as a 0–1 quality-of-fit figure.
 */
export function normalizeWeights(weights: ScoreWeights): ScoreWeights {
  const total = SCORE_DIMENSIONS.reduce((sum, d) => sum + Math.max(0, weights[d]), 0);
  if (total <= 0) {
    // Degenerate policy; fall back to uniform rather than dividing by zero.
    const uniform = 1 / SCORE_DIMENSIONS.length;
    return SCORE_DIMENSIONS.reduce(
      (acc, d) => ({ ...acc, [d]: uniform }),
      {} as ScoreWeights,
    );
  }
  return SCORE_DIMENSIONS.reduce(
    (acc, d) => ({ ...acc, [d]: Math.max(0, weights[d]) / total }),
    {} as ScoreWeights,
  );
}

function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

function minDefined(a?: number, b?: number): number | undefined {
  if (a == null) return b;
  if (b == null) return a;
  return Math.min(a, b);
}

function maxDefined(a?: number, b?: number): number | undefined {
  if (a == null) return b;
  if (b == null) return a;
  return Math.max(a, b);
}
