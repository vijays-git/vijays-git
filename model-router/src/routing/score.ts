import type { ComponentScores, ScoredCandidate, TieBreaker } from '../types.js';
import { SCORE_DIMENSIONS } from '../types.js';
import type { EligibleCandidate } from './filter.js';
import type { ResolvedRequest } from './resolve.js';

/**
 * Min–max normalize a value against the candidate set: 1 for the best value,
 * 0 for the worst, linear in between.
 *
 * When every candidate has the same value the dimension carries no information,
 * so all candidates get 1 — a neutral score. Returning 0 instead would let a
 * dimension nobody differs on drag every total score down.
 */
function normalize(value: number, min: number, max: number, invert: boolean): number {
  if (max === min) return 1;
  const t = (value - min) / (max - min);
  return invert ? 1 - t : t;
}

/**
 * Scores are floating-point sums; comparing them with `===` would make
 * tie-breaking depend on the last bit of a division. Anything closer than this
 * counts as a tie.
 */
const SCORE_EPSILON = 1e-9;

/**
 * Score every eligible candidate and return them ranked, best first.
 *
 * Dimensions:
 *  - `quality`    — task-weighted quality, higher is better
 *  - `cost`       — estimated request cost, lower is better (inverted)
 *  - `latency`    — estimated wall-clock latency, lower is better (inverted)
 *  - `capability` — fraction of *preferred* capabilities the model has
 *  - `affinity`   — provider preference position, or a pinned-model match
 *  - `health`     — live health signal from the `HealthProvider`
 *
 * All six are normalized to [0, 1] before weighting, so a total score is
 * directly comparable across candidates within one decision. Scores are NOT
 * comparable across different requests — the normalization baseline differs.
 */
export function scoreCandidates(
  candidates: readonly EligibleCandidate[],
  resolved: ResolvedRequest,
  tieBreakers: readonly TieBreaker[],
): ScoredCandidate[] {
  if (candidates.length === 0) return [];

  const costs = candidates.map((c) => c.estimatedCostUsd);
  const latencies = candidates.map((c) => c.estimatedLatencyMs);
  const qualities = candidates.map((c) => c.effectiveQuality);

  const minCost = Math.min(...costs);
  const maxCost = Math.max(...costs);
  const minLatency = Math.min(...latencies);
  const maxLatency = Math.max(...latencies);
  const minQuality = Math.min(...qualities);
  const maxQuality = Math.max(...qualities);

  const scored = candidates.map((candidate) => {
    const notes: string[] = [];

    const components: ComponentScores = {
      quality: normalize(candidate.effectiveQuality, minQuality, maxQuality, false),
      cost: normalize(candidate.estimatedCostUsd, minCost, maxCost, true),
      latency: normalize(candidate.estimatedLatencyMs, minLatency, maxLatency, true),
      capability: capabilityScore(candidate, resolved, notes),
      affinity: affinityScore(candidate, resolved, notes),
      health: clamp01(candidate.healthScore),
    };

    if (candidate.healthScore < 1) {
      notes.push(`degraded health (${candidate.healthScore.toFixed(2)})`);
    }

    const contributions = SCORE_DIMENSIONS.reduce((acc, dimension) => {
      acc[dimension] = resolved.weights[dimension] * components[dimension];
      return acc;
    }, {} as ComponentScores);

    const score = SCORE_DIMENSIONS.reduce((sum, d) => sum + contributions[d], 0);

    return {
      model: candidate.model,
      rank: 0, // assigned after sorting
      score,
      components,
      contributions,
      estimatedCostUsd: candidate.estimatedCostUsd,
      estimatedLatencyMs: candidate.estimatedLatencyMs,
      effectiveQuality: candidate.effectiveQuality,
      notes,
    } satisfies ScoredCandidate;
  });

  scored.sort(makeComparator(tieBreakers));
  scored.forEach((c, i) => {
    c.rank = i + 1;
  });

  return scored;
}

function capabilityScore(
  candidate: EligibleCandidate,
  resolved: ResolvedRequest,
  notes: string[],
): number {
  const preferred = resolved.preferredCapabilities;
  if (preferred.length === 0) return 1;

  const missing = preferred.filter((c) => !candidate.model.capabilities.includes(c));
  if (missing.length > 0) {
    notes.push(`missing preferred: ${missing.join(', ')}`);
  }
  return (preferred.length - missing.length) / preferred.length;
}

/**
 * Provider affinity, decaying with position in the preference list: the first
 * preferred provider scores 1, the second 0.75, and so on, floored at 0.25.
 * Providers absent from the list score 0. An explicitly pinned model gets 1.
 */
function affinityScore(
  candidate: EligibleCandidate,
  resolved: ResolvedRequest,
  notes: string[],
): number {
  if (resolved.pinnedModel && candidate.model.id === resolved.pinnedModel) {
    notes.push('pinned by request/policy');
    return 1;
  }

  const preferences = resolved.preferredProviders;
  if (preferences.length === 0) return 1;

  const index = preferences.indexOf(candidate.model.provider);
  if (index === -1) return 0;

  notes.push(
    index === 0
      ? 'preferred provider'
      : `preferred provider (rank ${index + 1} of ${preferences.length})`,
  );
  return Math.max(0.25, 1 - index * 0.25);
}

function makeComparator(
  tieBreakers: readonly TieBreaker[],
): (a: ScoredCandidate, b: ScoredCandidate) => number {
  return (a, b) => {
    if (Math.abs(a.score - b.score) > SCORE_EPSILON) {
      return b.score - a.score; // higher score first
    }
    for (const breaker of tieBreakers) {
      const result = applyTieBreaker(breaker, a, b);
      if (result !== 0) return result;
    }
    // Absolute last resort, so the sort is total and stable regardless of the
    // configured chain.
    return a.model.id.localeCompare(b.model.id);
  };
}

const TIER_RANK = { economy: 0, balanced: 1, frontier: 2 } as const;

function applyTieBreaker(
  breaker: TieBreaker,
  a: ScoredCandidate,
  b: ScoredCandidate,
): number {
  switch (breaker) {
    case 'cost-asc':
      return compare(a.estimatedCostUsd, b.estimatedCostUsd);
    case 'cost-desc':
      return compare(b.estimatedCostUsd, a.estimatedCostUsd);
    case 'quality-desc':
      return compare(b.effectiveQuality, a.effectiveQuality);
    case 'latency-asc':
      return compare(a.estimatedLatencyMs, b.estimatedLatencyMs);
    case 'context-desc':
      return compare(b.model.contextWindow, a.model.contextWindow);
    case 'tier-economy-first':
      return compare(TIER_RANK[a.model.tier], TIER_RANK[b.model.tier]);
    case 'tier-frontier-first':
      return compare(TIER_RANK[b.model.tier], TIER_RANK[a.model.tier]);
    case 'id-asc':
      return a.model.id.localeCompare(b.model.id);
    default:
      return 0;
  }
}

function compare(a: number, b: number): number {
  if (Math.abs(a - b) <= SCORE_EPSILON) return 0;
  return a - b;
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}
