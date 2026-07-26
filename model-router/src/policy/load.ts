import { readFileSync } from 'node:fs';
import { extname } from 'node:path';

import { parse as parseYaml } from 'yaml';

import { ModelCatalog, defaultCatalog } from '../catalog/index.js';
import { PolicyValidationError } from '../errors.js';
import type { ModelDescriptor } from '../types.js';
import { DEFAULT_POLICY } from './defaults.js';
import { formatZodIssues, routerConfigFileSchema } from './schema.js';
import type { PolicyOverlay, RouterConfigFile, RoutingPolicy } from './types.js';

/**
 * Merge a partial overlay over a base policy.
 *
 * Merge semantics, chosen so an overlay can be minimal without surprises:
 *  - scalars and nested config objects are shallow-merged field by field
 *  - `weightProfiles` merges per profile, per weight
 *  - `tasks` merges per task key; a task present in both is field-merged, so an
 *    overlay can raise one task's `minQuality` without restating it
 *  - array fields (`blockedModels`, `tieBreakers`, capability lists) are
 *    *replaced*, not concatenated — appending would make it impossible to
 *    remove a shipped default
 */
export function mergePolicy(
  base: RoutingPolicy,
  overlay: PolicyOverlay | undefined,
): RoutingPolicy {
  if (!overlay) return base;

  const weightProfiles = { ...base.weightProfiles };
  for (const [priority, weights] of Object.entries(overlay.weightProfiles ?? {})) {
    const key = priority as keyof typeof weightProfiles;
    weightProfiles[key] = { ...weightProfiles[key], ...weights };
  }

  const tasks = { ...base.tasks };
  for (const [taskType, taskPolicy] of Object.entries(overlay.tasks ?? {})) {
    tasks[taskType] = { ...tasks[taskType], ...taskPolicy };
  }

  return {
    name: overlay.name ?? base.name,
    version: overlay.version ?? base.version,
    defaultPriority: overlay.defaultPriority ?? base.defaultPriority,
    weightProfiles,
    defaultQualityDimension:
      overlay.defaultQualityDimension ?? base.defaultQualityDimension,
    tasks,
    blockedProviders: overlay.blockedProviders ?? base.blockedProviders,
    blockedModels: overlay.blockedModels ?? base.blockedModels,
    blockedTags: overlay.blockedTags ?? base.blockedTags,
    defaults: { ...base.defaults, ...overlay.defaults },
    tieBreakers: overlay.tieBreakers ?? base.tieBreakers,
    resilience: {
      ...base.resilience,
      ...overlay.resilience,
      backoff: { ...base.resilience.backoff, ...overlay.resilience?.backoff },
      breaker: { ...base.resilience.breaker, ...overlay.resilience?.breaker },
    },
  };
}

/** Validate an untrusted object as a router config file. */
export function parseConfig(raw: unknown, source = '<inline>'): RouterConfigFile {
  const result = routerConfigFileSchema.safeParse(raw);
  if (!result.success) {
    throw new PolicyValidationError(source, formatZodIssues(result.error));
  }
  return result.data as RouterConfigFile;
}

/** Parse JSON or YAML text into a validated config file. */
export function parseConfigText(
  text: string,
  source: string,
  format?: 'json' | 'yaml',
): RouterConfigFile {
  const kind = format ?? (source.toLowerCase().endsWith('.json') ? 'json' : 'yaml');
  let raw: unknown;
  try {
    // YAML is a superset of JSON, but using JSON.parse for .json files gives
    // markedly better error messages on malformed input.
    raw = kind === 'json' ? JSON.parse(text) : parseYaml(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new PolicyValidationError(source, [`failed to parse ${kind}: ${message}`]);
  }
  if (raw == null || typeof raw !== 'object') {
    throw new PolicyValidationError(source, ['file must contain a top-level object']);
  }
  return parseConfig(raw, source);
}

export interface LoadedConfig {
  policy: RoutingPolicy;
  catalog: ModelCatalog;
  source: string;
}

/**
 * Load a config file from disk and produce a merged policy + catalog.
 *
 * Supports `.json`, `.yaml` and `.yml`; anything else is parsed as YAML.
 */
export function loadConfigFile(
  path: string,
  options: { basePolicy?: RoutingPolicy; baseCatalog?: ModelCatalog } = {},
): LoadedConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new PolicyValidationError(path, [`could not read file: ${message}`]);
  }

  const ext = extname(path).toLowerCase();
  const config = parseConfigText(text, path, ext === '.json' ? 'json' : 'yaml');
  return applyConfig(config, { ...options, source: path });
}

/** Apply a validated config over a base policy and catalog. */
export function applyConfig(
  config: RouterConfigFile,
  options: {
    basePolicy?: RoutingPolicy;
    baseCatalog?: ModelCatalog;
    source?: string;
  } = {},
): LoadedConfig {
  const basePolicy = options.basePolicy ?? DEFAULT_POLICY;
  const baseCatalog = options.baseCatalog ?? defaultCatalog;
  const source = options.source ?? '<inline>';

  const policy = mergePolicy(basePolicy, config.policy);

  let catalog = baseCatalog;
  if (config.catalog && config.catalog.length > 0) {
    catalog = baseCatalog.withOverlay(config.catalog as Partial<ModelDescriptor>[], {
      version: config.catalogVersion,
      pricingAsOf: config.pricingAsOf,
    });
  } else if (config.catalogVersion || config.pricingAsOf) {
    catalog = new ModelCatalog(baseCatalog.all(), {
      version: config.catalogVersion ?? baseCatalog.version,
      pricingAsOf: config.pricingAsOf ?? baseCatalog.pricingAsOf,
    });
  }

  return { policy, catalog, source };
}

export interface PolicyCheck {
  errors: string[];
  warnings: string[];
}

/**
 * Semantic checks a schema cannot express — dangling model references, weight
 * profiles that are all zero, contradictory allow/deny lists, stale pricing.
 *
 * These are the mistakes that produce a router which "works" but silently never
 * selects the model you intended.
 */
export function checkPolicy(
  policy: RoutingPolicy,
  catalog: ModelCatalog,
  options: { today?: string; maxPricingAgeDays?: number } = {},
): PolicyCheck {
  const errors: string[] = [];
  const warnings: string[] = [];

  const known = (id: string) => catalog.has(id);

  for (const id of policy.blockedModels) {
    if (!known(id)) warnings.push(`blockedModels references unknown model "${id}"`);
  }

  for (const [taskType, task] of Object.entries(policy.tasks)) {
    const where = `tasks.${taskType}`;

    for (const id of task.allowedModels ?? []) {
      if (!known(id)) errors.push(`${where}.allowedModels references unknown model "${id}"`);
    }
    for (const id of task.deniedModels ?? []) {
      if (!known(id)) warnings.push(`${where}.deniedModels references unknown model "${id}"`);
    }
    if (task.pinnedModel && !known(task.pinnedModel)) {
      errors.push(`${where}.pinnedModel references unknown model "${task.pinnedModel}"`);
    }

    const allowed = new Set(task.allowedModels ?? []);
    const denied = new Set(task.deniedModels ?? []);
    if (allowed.size > 0) {
      const overlap = [...allowed].filter((id) => denied.has(id));
      if (overlap.length > 0) {
        errors.push(
          `${where} lists model(s) in both allowedModels and deniedModels: ${overlap.join(', ')}`,
        );
      }
      const survivors = [...allowed].filter((id) => !denied.has(id));
      if (survivors.length === 0) {
        errors.push(`${where} has an allowedModels list with no surviving entries`);
      }
    }

    // Catch a task whose hard constraints can never be met by any model in the
    // catalog — the single most common cause of a NoEligibleModelError in prod.
    const feasible = catalog.all().filter((m) => {
      if (m.deprecated) return false;
      if (policy.blockedProviders.includes(m.provider)) return false;
      if (policy.blockedModels.includes(m.id)) return false;
      if ((m.tags ?? []).some((t) => policy.blockedTags.includes(t))) return false;
      if (allowed.size > 0 && !allowed.has(m.id)) return false;
      if (denied.has(m.id)) return false;
      if (task.allowedTiers && !task.allowedTiers.includes(m.tier)) return false;
      if ((task.requiredCapabilities ?? []).some((c) => !m.capabilities.includes(c))) {
        return false;
      }
      const dim = task.qualityDimension ?? policy.defaultQualityDimension;
      if (task.minQuality != null && m.quality[dim] < task.minQuality) return false;
      return true;
    });
    if (feasible.length === 0) {
      errors.push(
        `${where} has no feasible model in the catalog — every candidate is ` +
          `excluded by its capability, tier, quality or block-list constraints`,
      );
    }
  }

  for (const [priority, weights] of Object.entries(policy.weightProfiles)) {
    const total = Object.values(weights).reduce((a, b) => a + b, 0);
    if (total <= 0) {
      errors.push(`weightProfiles.${priority} has weights summing to 0`);
    }
  }

  if (policy.tieBreakers.length === 0) {
    errors.push('tieBreakers must contain at least one entry');
  } else if (!policy.tieBreakers.includes('id-asc')) {
    warnings.push(
      'tieBreakers does not end with "id-asc" — ties between otherwise ' +
        'identical models will resolve by catalog order, which is less stable',
    );
  }

  const { resilience } = policy;
  if (resilience.maxTotalAttempts < resilience.maxAttemptsPerCandidate) {
    warnings.push(
      `resilience.maxTotalAttempts (${resilience.maxTotalAttempts}) is below ` +
        `maxAttemptsPerCandidate (${resilience.maxAttemptsPerCandidate}) — the ` +
        `first candidate can never exhaust its retries`,
    );
  }
  if (resilience.backoff.maxDelayMs < resilience.backoff.baseDelayMs) {
    errors.push('resilience.backoff.maxDelayMs is below baseDelayMs');
  }

  const unverified = catalog.all().filter((m) => m.pricingUnverified);
  if (unverified.length > 0) {
    warnings.push(
      `${unverified.length} catalog entry/entries have unverified pricing: ` +
        `${unverified.map((m) => m.id).join(', ')}. Confirm against the ` +
        `provider's price list and correct via a catalog overlay.`,
    );
  }

  const maxAgeDays = options.maxPricingAgeDays ?? 90;
  const today = options.today;
  if (today) {
    const ageDays = daysBetween(catalog.pricingAsOf, today);
    if (ageDays != null && ageDays > maxAgeDays) {
      warnings.push(
        `catalog pricing was last reviewed ${ageDays} day(s) ago ` +
          `(${catalog.pricingAsOf}); cost routing may be based on stale prices`,
      );
    }
  }

  return { errors, warnings };
}

function daysBetween(fromIso: string, toIso: string): number | undefined {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  if (Number.isNaN(from) || Number.isNaN(to)) return undefined;
  return Math.floor((to - from) / 86_400_000);
}
