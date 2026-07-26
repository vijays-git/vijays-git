import { estimateCost, estimateLatencyMs, formatUsd } from '../cost.js';
import type {
  HealthProvider,
  ModelDescriptor,
  Rejection,
  RejectionReason,
} from '../types.js';
import type { ResolvedRequest } from './resolve.js';

/** A candidate that survived filtering, with its precomputed derived metrics. */
export interface EligibleCandidate {
  model: ModelDescriptor;
  estimatedCostUsd: number;
  estimatedLatencyMs: number;
  effectiveQuality: number;
  healthScore: number;
}

export interface FilterResult {
  eligible: EligibleCandidate[];
  rejected: Rejection[];
}

/**
 * Apply every hard constraint.
 *
 * Order matters for the quality of the rejection message, not for correctness:
 * cheap identity checks (block-lists, pins) run before derived checks (cost,
 * latency) so the reported reason is the most specific and actionable one.
 *
 * A candidate is rejected on the FIRST failing constraint — the rejection list
 * has exactly one entry per excluded model, which keeps `explain` readable.
 */
export function filterCandidates(
  models: readonly ModelDescriptor[],
  resolved: ResolvedRequest,
  health?: HealthProvider,
): FilterResult {
  const eligible: EligibleCandidate[] = [];
  const rejected: Rejection[] = [];

  const reject = (model: ModelDescriptor, reason: RejectionReason, detail: string) => {
    rejected.push({ modelId: model.id, provider: model.provider, reason, detail });
  };

  for (const model of models) {
    if (resolved.pinnedModel && model.id !== resolved.pinnedModel) {
      reject(
        model,
        'pinned-model-mismatch',
        `request pinned "${resolved.pinnedModel}"`,
      );
      continue;
    }

    if (model.deprecated && !resolved.allowDeprecated) {
      reject(model, 'deprecated', 'model is marked deprecated in the catalog');
      continue;
    }

    if (resolved.blockedProviders.has(model.provider)) {
      reject(
        model,
        'provider-blocked-by-policy',
        `provider "${model.provider}" is blocked`,
      );
      continue;
    }

    if (resolved.deniedModels.has(model.id)) {
      reject(model, 'model-blocked-by-policy', 'model is on a deny-list');
      continue;
    }

    if (resolved.allowedModels.size > 0 && !resolved.allowedModels.has(model.id)) {
      reject(
        model,
        'not-in-allowed-models',
        `task "${resolved.taskType}" restricts models to an allow-list`,
      );
      continue;
    }

    const blockedTag = (model.tags ?? []).find((t) => resolved.blockedTags.has(t));
    if (blockedTag) {
      reject(model, 'tag-denied-by-policy', `carries blocked tag "${blockedTag}"`);
      continue;
    }

    if (resolved.allowedTiers && !resolved.allowedTiers.includes(model.tier)) {
      reject(
        model,
        'not-in-allowed-models',
        `tier "${model.tier}" not in allowed tiers [${resolved.allowedTiers.join(', ')}]`,
      );
      continue;
    }

    if (
      resolved.restrictToPreferredProviders &&
      resolved.preferredProviders.length > 0 &&
      !resolved.preferredProviders.includes(model.provider)
    ) {
      reject(
        model,
        'not-in-preferred-providers',
        `request restricted routing to [${resolved.preferredProviders.join(', ')}]`,
      );
      continue;
    }

    const missing = resolved.requiredCapabilities.filter(
      (c) => !model.capabilities.includes(c),
    );
    if (missing.length > 0) {
      reject(
        model,
        'missing-required-capability',
        `lacks required capability/capabilities: ${missing.join(', ')}`,
      );
      continue;
    }

    if (model.contextWindow < resolved.requiredContextWindow) {
      reject(
        model,
        'context-window-too-small',
        `context window ${fmt(model.contextWindow)} < required ` +
          `${fmt(resolved.requiredContextWindow)} tokens ` +
          `(${fmt(resolved.tokens.inputTokens)} input + output + reserve, ` +
          `scaled for utilization headroom)`,
      );
      continue;
    }

    if (model.maxOutputTokens < resolved.requiredOutputTokens) {
      reject(
        model,
        'output-cap-too-small',
        `max output ${fmt(model.maxOutputTokens)} < expected ` +
          `${fmt(resolved.requiredOutputTokens)} tokens`,
      );
      continue;
    }

    const effectiveQuality = model.quality[resolved.qualityDimension];
    if (resolved.minQuality != null && effectiveQuality < resolved.minQuality) {
      reject(
        model,
        'below-min-quality',
        `${resolved.qualityDimension} quality ${effectiveQuality} < minimum ` +
          `${resolved.minQuality}`,
      );
      continue;
    }

    if (health && !health.isAvailable(model.id, model.provider)) {
      reject(
        model,
        'circuit-open',
        `circuit breaker is open for ${model.provider}`,
      );
      continue;
    }

    const estimatedCostUsd = estimateCost(model, resolved.tokens).totalUsd;
    if (
      resolved.maxCostPerRequestUsd != null &&
      estimatedCostUsd > resolved.maxCostPerRequestUsd
    ) {
      reject(
        model,
        'over-cost-budget',
        `estimated ${formatUsd(estimatedCostUsd)} > budget ` +
          `${formatUsd(resolved.maxCostPerRequestUsd)}`,
      );
      continue;
    }

    const estimatedLatencyMs = estimateLatencyMs(model, resolved.tokens.outputTokens);
    if (resolved.maxLatencyMs != null && estimatedLatencyMs > resolved.maxLatencyMs) {
      reject(
        model,
        'over-latency-budget',
        `estimated ${estimatedLatencyMs}ms > budget ${resolved.maxLatencyMs}ms`,
      );
      continue;
    }

    const healthScore = health ? health.healthScore(model.id, model.provider) : 1;
    if (healthScore <= 0) {
      reject(model, 'unhealthy', 'health score is 0');
      continue;
    }

    eligible.push({
      model,
      estimatedCostUsd,
      estimatedLatencyMs,
      effectiveQuality,
      healthScore,
    });
  }

  return { eligible, rejected };
}

function fmt(n: number): string {
  return n.toLocaleString('en-US');
}
