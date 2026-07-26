import { z } from 'zod';

import { CAPABILITIES, PROVIDER_IDS } from '../types.js';

/**
 * Zod schemas for runtime-loaded configuration.
 *
 * Only *external* input (JSON/YAML overlay files) is validated here — in-code
 * policy objects are already checked by TypeScript. Every object is `.strict()`
 * so a typo'd key is an error rather than a silently ignored setting, which is
 * the failure mode that makes config debugging miserable.
 */

const providerSchema = z.enum(PROVIDER_IDS as unknown as [string, ...string[]]);
const capabilitySchema = z.enum(CAPABILITIES as unknown as [string, ...string[]]);
const prioritySchema = z.enum(['cost', 'latency', 'quality', 'balanced']);
const tierSchema = z.enum(['frontier', 'balanced', 'economy']);
const latencyClassSchema = z.enum(['fast', 'medium', 'slow']);
const qualityDimensionSchema = z.enum([
  'general',
  'coding',
  'reasoning',
  'instructionFollowing',
]);
const tieBreakerSchema = z.enum([
  'cost-asc',
  'cost-desc',
  'quality-desc',
  'latency-asc',
  'context-desc',
  'tier-economy-first',
  'tier-frontier-first',
  'id-asc',
]);

const nonNegative = z.number().finite().nonnegative();
const positive = z.number().finite().positive();
const positiveInt = z.number().int().positive();

const weightsSchema = z
  .object({
    quality: nonNegative,
    cost: nonNegative,
    latency: nonNegative,
    capability: nonNegative,
    affinity: nonNegative,
    health: nonNegative,
  })
  .strict();

const partialWeightsSchema = weightsSchema.partial();

export const taskPolicySchema = z
  .object({
    priority: prioritySchema.optional(),
    weights: partialWeightsSchema.optional(),
    qualityDimension: qualityDimensionSchema.optional(),
    requiredCapabilities: z.array(capabilitySchema).optional(),
    preferredCapabilities: z.array(capabilitySchema).optional(),
    minQuality: z.number().min(0).max(100).optional(),
    maxCostPerRequestUsd: positive.optional(),
    maxLatencyMs: positive.optional(),
    allowedModels: z.array(z.string().min(1)).optional(),
    deniedModels: z.array(z.string().min(1)).optional(),
    allowedTiers: z.array(tierSchema).optional(),
    preferredProviders: z.array(providerSchema).optional(),
    pinnedModel: z.string().min(1).optional(),
    expectedOutputTokens: positiveInt.optional(),
  })
  .strict();

const backoffSchema = z
  .object({
    baseDelayMs: nonNegative,
    factor: z.number().finite().min(1),
    maxDelayMs: nonNegative,
    jitterRatio: z.number().min(0).max(1),
  })
  .strict()
  .partial();

const breakerSchema = z
  .object({
    failureThreshold: positiveInt,
    rollingWindowMs: positiveInt,
    openDurationMs: positiveInt,
    halfOpenMaxProbes: positiveInt,
    successesToClose: positiveInt,
    scope: z.enum(['provider', 'model']),
  })
  .strict()
  .partial();

const resilienceSchema = z
  .object({
    maxAttemptsPerCandidate: positiveInt.optional(),
    maxTotalAttempts: positiveInt.optional(),
    maxCandidates: positiveInt.optional(),
    respectRetryAfter: z.boolean().optional(),
    backoff: backoffSchema.optional(),
    breaker: breakerSchema.optional(),
  })
  .strict();

export const policyOverlaySchema = z
  .object({
    name: z.string().min(1).optional(),
    version: z.string().min(1).optional(),
    defaultPriority: prioritySchema.optional(),
    weightProfiles: z
      .object({
        cost: partialWeightsSchema.optional(),
        latency: partialWeightsSchema.optional(),
        quality: partialWeightsSchema.optional(),
        balanced: partialWeightsSchema.optional(),
      })
      .strict()
      .optional(),
    defaultQualityDimension: qualityDimensionSchema.optional(),
    tasks: z.record(z.string().min(1), taskPolicySchema).optional(),
    blockedProviders: z.array(providerSchema).optional(),
    blockedModels: z.array(z.string().min(1)).optional(),
    blockedTags: z.array(z.string().min(1)).optional(),
    defaults: z
      .object({
        expectedOutputTokens: positiveInt,
        outputTokenReserve: z.number().int().nonnegative(),
        contextUtilizationLimit: z.number().gt(0).max(1),
      })
      .strict()
      .partial()
      .optional(),
    tieBreakers: z.array(tieBreakerSchema).min(1).optional(),
    resilience: resilienceSchema.optional(),
  })
  .strict();

const pricingSchema = z
  .object({
    inputPerMTok: nonNegative,
    outputPerMTok: nonNegative,
    cachedInputPerMTok: nonNegative.optional(),
    cacheWriteInputPerMTok: nonNegative.optional(),
  })
  .strict();

const latencySchema = z
  .object({
    class: latencyClassSchema,
    ttftMs: nonNegative,
    tokensPerSecond: positive,
  })
  .strict();

const qualitySchema = z
  .object({
    general: z.number().min(0).max(100),
    coding: z.number().min(0).max(100),
    reasoning: z.number().min(0).max(100),
    instructionFollowing: z.number().min(0).max(100),
  })
  .strict();

/**
 * A catalog overlay entry. Only `id` is required — everything else is a patch
 * merged over the existing entry. Adding a *new* model requires a complete
 * descriptor, which `ModelCatalog.withOverlay` enforces at merge time.
 */
export const catalogOverlayEntrySchema = z
  .object({
    id: z.string().min(1),
    provider: providerSchema.optional(),
    providerModelId: z.string().min(1).optional(),
    displayName: z.string().min(1).optional(),
    family: z.string().min(1).optional(),
    contextWindow: positiveInt.optional(),
    maxOutputTokens: positiveInt.optional(),
    capabilities: z.array(capabilitySchema).optional(),
    pricing: pricingSchema.partial().optional(),
    latency: latencySchema.partial().optional(),
    quality: qualitySchema.partial().optional(),
    tier: tierSchema.optional(),
    deprecated: z.boolean().optional(),
    releasedAt: z.string().optional(),
    tags: z.array(z.string()).optional(),
    pricingUnverified: z.boolean().optional(),
  })
  .strict();

export const routerConfigFileSchema = z
  .object({
    policy: policyOverlaySchema.optional(),
    catalog: z.array(catalogOverlayEntrySchema).optional(),
    catalogVersion: z.string().min(1).optional(),
    pricingAsOf: z.string().min(1).optional(),
  })
  .strict();

/** Flatten a Zod error into loggable `path: message` strings. */
export function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '<root>';
    return `${path}: ${issue.message}`;
  });
}
