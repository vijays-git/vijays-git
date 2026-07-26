import { formatUsd } from '../cost.js';
import type { Rejection, RoutingDecision, ScoredCandidate } from '../types.js';
import { SCORE_DIMENSIONS } from '../types.js';

export interface ExplainOptions {
  /** Include the step-by-step decision trace. Default true. */
  includeTrace?: boolean;
  /** Include the per-model rejection list. Default true. */
  includeRejections?: boolean;
  /** Include per-dimension score contributions. Default true. */
  includeComponents?: boolean;
  /** Cap the rejection list. Default 20; use 0 for unlimited. */
  maxRejections?: number;
}

/**
 * Render a routing decision as a human-readable report.
 *
 * This is what makes "why did this request use the expensive model?" answerable
 * — the report shows the score breakdown per candidate and the exact reason
 * every other model was excluded.
 */
export function explainDecision(
  decision: RoutingDecision,
  options: ExplainOptions = {},
): string {
  const {
    includeTrace = true,
    includeRejections = true,
    includeComponents = true,
    maxRejections = 20,
  } = options;

  const lines: string[] = [];

  lines.push(bold('Routing decision'));
  lines.push(
    `  task            ${decision.taskType}` +
      (decision.requestId ? `   request ${decision.requestId}` : ''),
  );
  lines.push(`  policy          ${decision.policyName} v${decision.policyVersion}`);
  lines.push(`  catalog         ${decision.catalogVersion}`);
  lines.push(
    `  priority        ${decision.priority} (quality dimension: ${decision.qualityDimension})`,
  );
  lines.push(
    `  tokens          in=${decision.tokens.inputTokens}` +
      `${decision.tokens.inputEstimated ? '~' : ''} ` +
      `out=${decision.tokens.outputTokens} cached=${decision.tokens.cachedInputTokens}`,
  );
  lines.push(
    `  weights         ` +
      SCORE_DIMENSIONS.map((d) => `${d}=${decision.weights[d].toFixed(2)}`).join(' '),
  );
  lines.push('');

  lines.push(bold('Selected'));
  lines.push(`  ${decision.selected.model.displayName} (${decision.selected.model.id})`);
  lines.push(
    `  provider=${decision.selected.model.provider} ` +
      `tier=${decision.selected.model.tier} ` +
      `score=${decision.selected.score.toFixed(4)} ` +
      `cost=${formatUsd(decision.selected.estimatedCostUsd)} ` +
      `latency=~${decision.selected.estimatedLatencyMs}ms`,
  );
  lines.push('');

  lines.push(bold(`Ranked candidates (${decision.candidates.length})`));
  lines.push(...renderCandidateTable(decision.candidates));

  if (includeComponents) {
    lines.push('');
    lines.push(bold('Score contributions (weight x component)'));
    lines.push(...renderContributionTable(decision.candidates));
  }

  if (includeRejections && decision.rejected.length > 0) {
    lines.push('');
    lines.push(bold(`Rejected (${decision.rejected.length})`));
    lines.push(...renderRejections(decision.rejected, maxRejections));
  }

  if (includeTrace) {
    lines.push('');
    lines.push(bold('Trace'));
    for (const step of decision.trace) lines.push(`  ${step}`);
  }

  return lines.join('\n');
}

/**
 * Explain a single model's fate in a decision: its score breakdown if it was a
 * candidate, or the reason it was rejected.
 */
export function explainModel(decision: RoutingDecision, modelId: string): string {
  const candidate = decision.candidates.find((c) => c.model.id === modelId);
  if (candidate) {
    const lines = [
      bold(`${modelId} — rank #${candidate.rank} of ${decision.candidates.length}`),
      `  total score        ${candidate.score.toFixed(6)}`,
      `  estimated cost     ${formatUsd(candidate.estimatedCostUsd)}`,
      `  estimated latency  ~${candidate.estimatedLatencyMs}ms`,
      `  ${decision.qualityDimension} quality  ${candidate.effectiveQuality}`,
      '',
      '  dimension     weight   component   contribution',
    ];
    for (const d of SCORE_DIMENSIONS) {
      lines.push(
        `  ${pad(d, 12)}  ${decision.weights[d].toFixed(2).padStart(5)}   ` +
          `${candidate.components[d].toFixed(4).padStart(9)}   ` +
          `${candidate.contributions[d].toFixed(4).padStart(12)}`,
      );
    }
    if (candidate.notes.length > 0) {
      lines.push('', `  notes: ${candidate.notes.join('; ')}`);
    }
    if (candidate.rank > 1) {
      const winner = decision.candidates[0]!;
      lines.push(
        '',
        `  lost to ${winner.model.id} by ${(winner.score - candidate.score).toFixed(6)}`,
        ...biggestGaps(winner, candidate).map((g) => `    ${g}`),
      );
    }
    return lines.join('\n');
  }

  const rejection = decision.rejected.find((r) => r.modelId === modelId);
  if (rejection) {
    return [
      bold(`${modelId} — rejected`),
      `  reason  ${rejection.reason}`,
      `  detail  ${rejection.detail}`,
    ].join('\n');
  }

  return `${modelId} was not present in the catalog used for this decision.`;
}

/** The dimensions where the winner beat this candidate by the most. */
function biggestGaps(winner: ScoredCandidate, loser: ScoredCandidate): string[] {
  return SCORE_DIMENSIONS.map((d) => ({
    dimension: d,
    delta: winner.contributions[d] - loser.contributions[d],
  }))
    .filter((g) => g.delta > 0)
    .sort((a, b) => b.delta - a.delta)
    .slice(0, 3)
    .map((g) => `${g.dimension}: +${g.delta.toFixed(4)} for the winner`);
}

function renderCandidateTable(candidates: readonly ScoredCandidate[]): string[] {
  const header = [
    '  #  model                                     provider      tier      score    cost        latency  quality',
    '  -- ----------------------------------------- ------------- --------- -------- ----------- -------- -------',
  ];
  const rows = candidates.map((c) =>
    [
      `  ${String(c.rank).padStart(2)}`,
      pad(c.model.id, 41),
      pad(c.model.provider, 13),
      pad(c.model.tier, 9),
      c.score.toFixed(4).padStart(8),
      pad(formatUsd(c.estimatedCostUsd), 11),
      `${c.estimatedLatencyMs}ms`.padStart(8),
      String(c.effectiveQuality).padStart(7),
    ].join(' '),
  );
  return [...header, ...rows];
}

function renderContributionTable(candidates: readonly ScoredCandidate[]): string[] {
  const header =
    '  #  model                                     ' +
    SCORE_DIMENSIONS.map((d) => pad(d.slice(0, 8), 8)).join(' ');
  const divider =
    '  -- ----------------------------------------- ' +
    SCORE_DIMENSIONS.map(() => '--------').join(' ');
  const rows = candidates.map(
    (c) =>
      `  ${String(c.rank).padStart(2)} ${pad(c.model.id, 41)} ` +
      SCORE_DIMENSIONS.map((d) => c.contributions[d].toFixed(4).padStart(8)).join(' '),
  );
  return [header, divider, ...rows];
}

function renderRejections(
  rejected: readonly Rejection[],
  max: number,
): string[] {
  const byReason = new Map<string, Rejection[]>();
  for (const r of rejected) {
    const bucket = byReason.get(r.reason);
    if (bucket) bucket.push(r);
    else byReason.set(r.reason, [r]);
  }

  const lines: string[] = [];
  let shown = 0;
  for (const [reason, entries] of [...byReason.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  )) {
    lines.push(`  ${reason} (${entries.length})`);
    for (const entry of entries) {
      if (max > 0 && shown >= max) {
        lines.push(`    ... ${rejected.length - shown} more`);
        return lines;
      }
      lines.push(`    ${pad(entry.modelId, 41)} ${entry.detail}`);
      shown++;
    }
  }
  return lines;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text.slice(0, width) : text.padEnd(width);
}

function bold(text: string): string {
  // Plain text by default — the CLI decides whether to add ANSI colour, so this
  // output stays clean when piped to a file or a log aggregator.
  return text;
}
