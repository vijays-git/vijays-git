import type { ModelDescriptor, TokenEstimate } from './types.js';

/**
 * Average characters per token, by content kind.
 *
 * These are deliberately crude heuristics. Code tokenizes denser than prose
 * (punctuation, identifiers, indentation), so it gets a lower divisor. When an
 * accurate count matters, pass `estimatedInputTokens` from a real tokenizer
 * instead of relying on this.
 */
const CHARS_PER_TOKEN = {
  prose: 4.0,
  code: 3.2,
} as const;

export type ContentKind = keyof typeof CHARS_PER_TOKEN;

/** Heuristic marker density above which text is treated as code. */
const CODE_MARKER_RATIO = 0.02;

/**
 * Guess whether text is code or prose by the density of characters that are
 * common in source and rare in English.
 */
export function detectContentKind(text: string): ContentKind {
  if (text.length === 0) return 'prose';
  let markers = 0;
  for (const ch of text) {
    if (
      ch === '{' ||
      ch === '}' ||
      ch === ';' ||
      ch === '(' ||
      ch === ')' ||
      ch === '=' ||
      ch === '<' ||
      ch === '>' ||
      ch === '_'
    ) {
      markers++;
    }
  }
  return markers / text.length >= CODE_MARKER_RATIO ? 'code' : 'prose';
}

/** Estimate token count for a string. Never returns less than 1 for non-empty input. */
export function estimateTokens(text: string, kind?: ContentKind): number {
  if (text.length === 0) return 0;
  const divisor = CHARS_PER_TOKEN[kind ?? detectContentKind(text)];
  return Math.max(1, Math.ceil(text.length / divisor));
}

export interface CostBreakdown {
  inputUsd: number;
  cachedInputUsd: number;
  outputUsd: number;
  totalUsd: number;
}

/**
 * Compute estimated request cost from a token estimate and catalog pricing.
 *
 * Cached input tokens are billed at `cachedInputPerMTok` when the model
 * publishes one, and at the normal input rate otherwise (i.e. no discount is
 * assumed for a model whose cache pricing we do not know).
 */
export function estimateCost(
  model: ModelDescriptor,
  tokens: Pick<TokenEstimate, 'inputTokens' | 'outputTokens' | 'cachedInputTokens'>,
): CostBreakdown {
  const { pricing } = model;
  const cached = Math.min(tokens.cachedInputTokens, tokens.inputTokens);
  const uncached = tokens.inputTokens - cached;
  const cachedRate = pricing.cachedInputPerMTok ?? pricing.inputPerMTok;

  const inputUsd = (uncached / 1_000_000) * pricing.inputPerMTok;
  const cachedInputUsd = (cached / 1_000_000) * cachedRate;
  const outputUsd = (tokens.outputTokens / 1_000_000) * pricing.outputPerMTok;

  return {
    inputUsd,
    cachedInputUsd,
    outputUsd,
    totalUsd: inputUsd + cachedInputUsd + outputUsd,
  };
}

/**
 * Estimate wall-clock latency: time to first token plus streamed generation of
 * `outputTokens` at the model's median throughput.
 */
export function estimateLatencyMs(
  model: ModelDescriptor,
  outputTokens: number,
): number {
  const generationMs = (outputTokens / model.latency.tokensPerSecond) * 1000;
  return Math.round(model.latency.ttftMs + generationMs);
}

/** Format a USD amount for CLI/log output, keeping sub-cent amounts legible. */
export function formatUsd(usd: number): string {
  if (usd === 0) return '$0';
  if (usd < 0.01) return `$${usd.toFixed(6)}`;
  if (usd < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}
