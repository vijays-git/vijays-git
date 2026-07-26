import type { ModelDescriptor } from '../types.js';

/**
 * Bump when the shape or contents of the default catalog change. Surfaced in
 * every `RoutingDecision` so a decision can be traced back to catalog data.
 */
export const CATALOG_VERSION = '2026.07.1';

/**
 * Date the pricing in this catalog was last reviewed (ISO 8601).
 *
 * Provider pricing changes frequently. Treat this catalog as a starting point:
 * overlay corrected prices at runtime (see `policy/load.ts`) rather than
 * waiting for a library release.
 */
export const PRICING_AS_OF = '2026-07-26';

/**
 * Anthropic models. Context windows, output caps and per-MTok pricing here are
 * taken from Anthropic's published model documentation.
 *
 * Note on Claude Sonnet 5 pricing: the standard rate is $3/$15 per MTok. An
 * introductory rate of $2/$10 applies through 2026-08-31 — the standard rate is
 * used here so cost routing does not become wrong the day the promo ends.
 */
const ANTHROPIC_MODELS: ModelDescriptor[] = [
  {
    id: 'anthropic/claude-fable-5',
    provider: 'anthropic',
    providerModelId: 'claude-fable-5',
    displayName: 'Claude Fable 5',
    family: 'claude-fable',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    capabilities: [
      'tools',
      'parallel-tool-calls',
      'streaming',
      'vision',
      'json-mode',
      'structured-output',
      'reasoning',
      'prompt-caching',
      'long-context',
    ],
    pricing: {
      inputPerMTok: 10.0,
      outputPerMTok: 50.0,
      cachedInputPerMTok: 1.0,
      cacheWriteInputPerMTok: 12.5,
    },
    latency: { class: 'slow', ttftMs: 2600, tokensPerSecond: 42 },
    quality: { general: 99, coding: 98, reasoning: 99, instructionFollowing: 97 },
    tier: 'frontier',
    tags: ['long-horizon', 'deep-reasoning'],
  },
  {
    id: 'anthropic/claude-opus-5',
    provider: 'anthropic',
    providerModelId: 'claude-opus-5',
    displayName: 'Claude Opus 5',
    family: 'claude-opus',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    capabilities: [
      'tools',
      'parallel-tool-calls',
      'streaming',
      'vision',
      'json-mode',
      'structured-output',
      'reasoning',
      'prompt-caching',
      'long-context',
    ],
    pricing: {
      inputPerMTok: 5.0,
      outputPerMTok: 25.0,
      cachedInputPerMTok: 0.5,
      cacheWriteInputPerMTok: 6.25,
    },
    latency: { class: 'medium', ttftMs: 1500, tokensPerSecond: 62 },
    quality: { general: 97, coding: 97, reasoning: 96, instructionFollowing: 96 },
    tier: 'frontier',
    tags: ['agentic-coding', 'default-frontier'],
  },
  {
    id: 'anthropic/claude-sonnet-5',
    provider: 'anthropic',
    providerModelId: 'claude-sonnet-5',
    displayName: 'Claude Sonnet 5',
    family: 'claude-sonnet',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    capabilities: [
      'tools',
      'parallel-tool-calls',
      'streaming',
      'vision',
      'json-mode',
      'structured-output',
      'reasoning',
      'prompt-caching',
      'long-context',
    ],
    pricing: {
      inputPerMTok: 3.0,
      outputPerMTok: 15.0,
      cachedInputPerMTok: 0.3,
      cacheWriteInputPerMTok: 3.75,
    },
    latency: { class: 'medium', ttftMs: 900, tokensPerSecond: 88 },
    quality: { general: 93, coding: 93, reasoning: 91, instructionFollowing: 93 },
    tier: 'balanced',
    tags: ['high-volume', 'default-balanced'],
  },
  {
    id: 'anthropic/claude-haiku-4-5',
    provider: 'anthropic',
    providerModelId: 'claude-haiku-4-5',
    displayName: 'Claude Haiku 4.5',
    family: 'claude-haiku',
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    capabilities: [
      'tools',
      'parallel-tool-calls',
      'streaming',
      'vision',
      'json-mode',
      'structured-output',
      'prompt-caching',
    ],
    pricing: {
      inputPerMTok: 1.0,
      outputPerMTok: 5.0,
      cachedInputPerMTok: 0.1,
      cacheWriteInputPerMTok: 1.25,
    },
    latency: { class: 'fast', ttftMs: 380, tokensPerSecond: 165 },
    quality: { general: 82, coding: 80, reasoning: 74, instructionFollowing: 84 },
    tier: 'economy',
    tags: ['low-latency', 'default-economy'],
  },
];

/**
 * Non-Anthropic entries.
 *
 * IMPORTANT: every entry below is marked `pricingUnverified`. The capability
 * flags, context windows and price points are best-effort and MUST be confirmed
 * against each provider's own pricing and model documentation before these are
 * used for production cost routing. Correct them via a runtime catalog overlay
 * (JSON/YAML) — `validate --strict` fails on unverified entries so this cannot
 * be shipped by accident.
 */
const OPENAI_MODELS: ModelDescriptor[] = [
  {
    id: 'openai/gpt-5.1',
    provider: 'openai',
    providerModelId: 'gpt-5.1',
    displayName: 'GPT-5.1',
    family: 'gpt-5',
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    capabilities: [
      'tools',
      'parallel-tool-calls',
      'streaming',
      'vision',
      'json-mode',
      'structured-output',
      'reasoning',
      'prompt-caching',
      'long-context',
    ],
    pricing: { inputPerMTok: 5.0, outputPerMTok: 20.0, cachedInputPerMTok: 0.5 },
    latency: { class: 'medium', ttftMs: 1400, tokensPerSecond: 70 },
    quality: { general: 94, coding: 93, reasoning: 94, instructionFollowing: 92 },
    tier: 'frontier',
    pricingUnverified: true,
  },
  {
    id: 'openai/gpt-5.1-mini',
    provider: 'openai',
    providerModelId: 'gpt-5.1-mini',
    displayName: 'GPT-5.1 mini',
    family: 'gpt-5',
    contextWindow: 400_000,
    maxOutputTokens: 64_000,
    capabilities: [
      'tools',
      'parallel-tool-calls',
      'streaming',
      'vision',
      'json-mode',
      'structured-output',
      'prompt-caching',
      'fim',
    ],
    pricing: { inputPerMTok: 0.5, outputPerMTok: 2.0, cachedInputPerMTok: 0.05 },
    latency: { class: 'fast', ttftMs: 420, tokensPerSecond: 150 },
    quality: { general: 81, coding: 80, reasoning: 73, instructionFollowing: 82 },
    tier: 'economy',
    tags: ['low-latency'],
    pricingUnverified: true,
  },
];

const AZURE_MODELS: ModelDescriptor[] = [
  {
    id: 'azure-openai/gpt-5.1',
    provider: 'azure-openai',
    providerModelId: 'gpt-5.1',
    displayName: 'GPT-5.1 (Azure)',
    family: 'gpt-5',
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    capabilities: [
      'tools',
      'parallel-tool-calls',
      'streaming',
      'vision',
      'json-mode',
      'structured-output',
      'reasoning',
      'prompt-caching',
      'long-context',
    ],
    pricing: { inputPerMTok: 5.0, outputPerMTok: 20.0, cachedInputPerMTok: 0.5 },
    // Azure deployments add a routing hop; assume slightly higher TTFT.
    latency: { class: 'medium', ttftMs: 1600, tokensPerSecond: 66 },
    quality: { general: 94, coding: 93, reasoning: 94, instructionFollowing: 92 },
    tier: 'frontier',
    tags: ['enterprise', 'data-residency'],
    pricingUnverified: true,
  },
  {
    id: 'azure-openai/gpt-5.1-mini',
    provider: 'azure-openai',
    providerModelId: 'gpt-5.1-mini',
    displayName: 'GPT-5.1 mini (Azure)',
    family: 'gpt-5',
    contextWindow: 400_000,
    maxOutputTokens: 64_000,
    capabilities: [
      'tools',
      'parallel-tool-calls',
      'streaming',
      'json-mode',
      'structured-output',
      'prompt-caching',
      'fim',
    ],
    pricing: { inputPerMTok: 0.5, outputPerMTok: 2.0, cachedInputPerMTok: 0.05 },
    latency: { class: 'fast', ttftMs: 520, tokensPerSecond: 140 },
    quality: { general: 81, coding: 80, reasoning: 73, instructionFollowing: 82 },
    tier: 'economy',
    tags: ['enterprise', 'data-residency', 'low-latency'],
    pricingUnverified: true,
  },
];

const GOOGLE_MODELS: ModelDescriptor[] = [
  {
    id: 'google/gemini-3-pro',
    provider: 'google',
    providerModelId: 'gemini-3-pro',
    displayName: 'Gemini 3 Pro',
    family: 'gemini-3',
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    capabilities: [
      'tools',
      'parallel-tool-calls',
      'streaming',
      'vision',
      'json-mode',
      'structured-output',
      'reasoning',
      'prompt-caching',
      'long-context',
    ],
    pricing: { inputPerMTok: 2.5, outputPerMTok: 15.0, cachedInputPerMTok: 0.31 },
    latency: { class: 'medium', ttftMs: 1200, tokensPerSecond: 92 },
    quality: { general: 92, coding: 90, reasoning: 92, instructionFollowing: 89 },
    tier: 'frontier',
    tags: ['long-context'],
    pricingUnverified: true,
  },
  {
    id: 'google/gemini-3-flash',
    provider: 'google',
    providerModelId: 'gemini-3-flash',
    displayName: 'Gemini 3 Flash',
    family: 'gemini-3',
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    capabilities: [
      'tools',
      'streaming',
      'vision',
      'json-mode',
      'structured-output',
      'prompt-caching',
      'long-context',
    ],
    pricing: { inputPerMTok: 0.3, outputPerMTok: 2.5, cachedInputPerMTok: 0.038 },
    latency: { class: 'fast', ttftMs: 320, tokensPerSecond: 190 },
    quality: { general: 79, coding: 77, reasoning: 71, instructionFollowing: 80 },
    tier: 'economy',
    tags: ['low-latency', 'long-context'],
    pricingUnverified: true,
  },
];

/**
 * OpenRouter entries are aggregator routes to models also available direct.
 * They exist so a policy can express "use OpenRouter as a spillover path when
 * the direct provider's breaker is open". Priced slightly above direct to
 * reflect the aggregator margin, so cost-priority routing prefers direct.
 */
const OPENROUTER_MODELS: ModelDescriptor[] = [
  {
    id: 'openrouter/anthropic/claude-sonnet-5',
    provider: 'openrouter',
    providerModelId: 'anthropic/claude-sonnet-5',
    displayName: 'Claude Sonnet 5 (via OpenRouter)',
    family: 'claude-sonnet',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    capabilities: [
      'tools',
      'parallel-tool-calls',
      'streaming',
      'vision',
      'json-mode',
      'structured-output',
      'reasoning',
      'long-context',
    ],
    pricing: { inputPerMTok: 3.15, outputPerMTok: 15.75 },
    latency: { class: 'medium', ttftMs: 1150, tokensPerSecond: 84 },
    quality: { general: 93, coding: 93, reasoning: 91, instructionFollowing: 93 },
    tier: 'balanced',
    tags: ['aggregator', 'spillover'],
    pricingUnverified: true,
  },
  {
    id: 'openrouter/openai/gpt-5.1',
    provider: 'openrouter',
    providerModelId: 'openai/gpt-5.1',
    displayName: 'GPT-5.1 (via OpenRouter)',
    family: 'gpt-5',
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    capabilities: [
      'tools',
      'parallel-tool-calls',
      'streaming',
      'vision',
      'json-mode',
      'structured-output',
      'reasoning',
      'long-context',
    ],
    pricing: { inputPerMTok: 5.25, outputPerMTok: 21.0 },
    latency: { class: 'medium', ttftMs: 1650, tokensPerSecond: 64 },
    quality: { general: 94, coding: 93, reasoning: 94, instructionFollowing: 92 },
    tier: 'frontier',
    tags: ['aggregator', 'spillover'],
    pricingUnverified: true,
  },
];

/** The shipped default catalog. Treat as data — override freely. */
export const DEFAULT_CATALOG: readonly ModelDescriptor[] = Object.freeze([
  ...ANTHROPIC_MODELS,
  ...OPENAI_MODELS,
  ...AZURE_MODELS,
  ...GOOGLE_MODELS,
  ...OPENROUTER_MODELS,
]);
