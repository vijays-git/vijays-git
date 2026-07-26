import { UnknownModelError } from '../errors.js';
import type { Capability, ModelDescriptor, ModelTier, ProviderId } from '../types.js';
import { CATALOG_VERSION, DEFAULT_CATALOG, PRICING_AS_OF } from './models.js';

export { CATALOG_VERSION, DEFAULT_CATALOG, PRICING_AS_OF } from './models.js';

export interface CatalogFilter {
  provider?: ProviderId;
  providers?: readonly ProviderId[];
  tier?: ModelTier;
  capability?: Capability;
  capabilities?: readonly Capability[];
  minContextWindow?: number;
  family?: string;
  tag?: string;
  includeDeprecated?: boolean;
}

/**
 * An indexed, immutable view over a set of model descriptors.
 *
 * Construction validates that IDs are unique — a duplicated ID would silently
 * shadow a model during overlay merging, which is the kind of bug that only
 * shows up as a mysteriously absent candidate.
 */
export class ModelCatalog {
  readonly version: string;
  readonly pricingAsOf: string;
  private readonly byId: Map<string, ModelDescriptor>;
  private readonly models: readonly ModelDescriptor[];

  constructor(
    models: readonly ModelDescriptor[] = DEFAULT_CATALOG,
    options: { version?: string; pricingAsOf?: string } = {},
  ) {
    this.version = options.version ?? CATALOG_VERSION;
    this.pricingAsOf = options.pricingAsOf ?? PRICING_AS_OF;
    this.byId = new Map();
    for (const model of models) {
      if (this.byId.has(model.id)) {
        throw new Error(`Duplicate model id in catalog: "${model.id}"`);
      }
      this.byId.set(model.id, model);
    }
    this.models = Object.freeze([...models]);
  }

  /** All entries, in catalog order. */
  all(): readonly ModelDescriptor[] {
    return this.models;
  }

  get(id: string): ModelDescriptor | undefined {
    return this.byId.get(id);
  }

  /** Like `get`, but throws `UnknownModelError` when absent. */
  require(id: string): ModelDescriptor {
    const model = this.byId.get(id);
    if (!model) throw new UnknownModelError(id);
    return model;
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  size(): number {
    return this.models.length;
  }

  /** Entries matching every supplied criterion. Excludes deprecated by default. */
  filter(f: CatalogFilter = {}): ModelDescriptor[] {
    const wanted: Capability[] = [
      ...(f.capabilities ?? []),
      ...(f.capability ? [f.capability] : []),
    ];
    const providers = f.providers ?? (f.provider ? [f.provider] : undefined);

    return this.models.filter((m) => {
      if (m.deprecated && !f.includeDeprecated) return false;
      if (providers && !providers.includes(m.provider)) return false;
      if (f.tier && m.tier !== f.tier) return false;
      if (f.family && m.family !== f.family) return false;
      if (f.tag && !(m.tags ?? []).includes(f.tag)) return false;
      if (f.minContextWindow != null && m.contextWindow < f.minContextWindow) return false;
      if (wanted.some((c) => !m.capabilities.includes(c))) return false;
      return true;
    });
  }

  /**
   * Merge overlay entries over this catalog.
   *
   * An overlay entry with an existing `id` is deep-merged over the base entry
   * (so an overlay can correct just `pricing` without restating capabilities);
   * a new `id` is appended. This is how ops patches a price without waiting
   * for a library release.
   */
  withOverlay(
    overlay: readonly Partial<ModelDescriptor>[],
    options: { version?: string; pricingAsOf?: string } = {},
  ): ModelCatalog {
    const merged = new Map(this.byId);

    for (const patch of overlay) {
      if (!patch.id) {
        throw new Error('Catalog overlay entries must include an "id".');
      }
      const base = merged.get(patch.id);
      if (base) {
        merged.set(patch.id, {
          ...base,
          ...patch,
          pricing: { ...base.pricing, ...patch.pricing },
          latency: { ...base.latency, ...patch.latency },
          quality: { ...base.quality, ...patch.quality },
        } as ModelDescriptor);
      } else {
        assertCompleteDescriptor(patch);
        merged.set(patch.id, patch);
      }
    }

    return new ModelCatalog([...merged.values()], {
      version: options.version ?? this.version,
      pricingAsOf: options.pricingAsOf ?? this.pricingAsOf,
    });
  }
}

const REQUIRED_FIELDS = [
  'id',
  'provider',
  'providerModelId',
  'displayName',
  'family',
  'contextWindow',
  'maxOutputTokens',
  'capabilities',
  'pricing',
  'latency',
  'quality',
  'tier',
] as const satisfies readonly (keyof ModelDescriptor)[];

function assertCompleteDescriptor(
  patch: Partial<ModelDescriptor>,
): asserts patch is ModelDescriptor {
  const missing = REQUIRED_FIELDS.filter((k) => patch[k] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `Catalog overlay adds new model "${patch.id}" but is missing required ` +
        `field(s): ${missing.join(', ')}. New models must be fully specified.`,
    );
  }
}

/** The default catalog, indexed. */
export const defaultCatalog = new ModelCatalog();
