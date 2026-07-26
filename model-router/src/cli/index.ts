/**
 * Dry-run harness for tuning routing policy.
 *
 * This module exports `main()` and never runs on import — `bin.ts` is the
 * executable entrypoint, which keeps the command implementations testable.
 *
 * Deliberately dependency-free (`node:util`'s `parseArgs`, no CLI framework) so
 * the library's dependency footprint stays at zod + yaml.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { defaultCatalog, type ModelCatalog } from '../catalog/index.js';
import { formatUsd } from '../cost.js';
import { NoEligibleModelError, PolicyValidationError, RouterError } from '../errors.js';
import { DEFAULT_POLICY } from '../policy/defaults.js';
import { checkPolicy, loadConfigFile } from '../policy/load.js';
import type { RoutingPolicy } from '../policy/types.js';
import { explainDecision, explainModel } from '../routing/explain.js';
import { ModelRouter } from '../routing/router.js';
import type {
  Capability,
  ModelTier,
  Priority,
  ProviderId,
  RoutingRequest,
} from '../types.js';

const USAGE = `model-router — routing policy dry-run harness

USAGE
  model-router <command> [options]

COMMANDS
  route      Compute a routing decision for one request
  explain    Show why a specific model won or lost a decision
  catalog    List catalog models, with optional filters
  validate   Check a policy/catalog config file for problems
  simulate   Batch-run a request corpus; report distribution and forecast spend
  help       Show this message

GLOBAL OPTIONS
  --config <path>       JSON/YAML policy + catalog overlay to apply
  --json                Emit machine-readable JSON instead of a text report

route / explain OPTIONS
  --task <type>              Task type (required)
  --prompt <text>            Prompt text; input tokens are estimated from it
  --prompt-file <path>       Read the prompt from a file
  --input-tokens <n>         Exact input token count (preferred over --prompt)
  --output-tokens <n>        Expected completion length
  --cached-tokens <n>        Input tokens expected to hit a provider cache
  --priority <p>             cost | latency | quality | balanced
  --require <caps>           Comma-separated hard-required capabilities
  --prefer <caps>            Comma-separated preferred capabilities
  --max-cost <usd>           Hard per-request cost ceiling
  --max-latency <ms>         Hard latency ceiling
  --min-quality <0-100>      Hard quality floor
  --providers <list>         Comma-separated preferred providers
  --only-providers           Treat --providers as a hard allow-list
  --exclude-providers <list> Comma-separated providers to exclude
  --exclude-models <list>    Comma-separated model IDs to exclude
  --pin <modelId>            Force a specific model
  --allow-deprecated         Consider deprecated models
  --model <modelId>          (explain only) the model to explain
  --no-trace                 Omit the decision trace from the report

catalog OPTIONS
  --provider <id>            Filter by provider
  --tier <tier>              frontier | balanced | economy
  --capability <cap>         Only models with this capability
  --min-context <n>          Minimum context window
  --tag <tag>                Only models carrying this tag
  --include-deprecated       Include deprecated entries

validate OPTIONS
  --strict                   Exit non-zero on warnings as well as errors

simulate OPTIONS
  --requests <path>          JSON file: an array of RoutingRequest objects
  --repeat <n>               Multiply each request's weight (default 1)

EXAMPLES
  model-router route --task code-completion --input-tokens 1800
  model-router route --task refactor --input-tokens 180000 --priority quality
  model-router explain --task commit-message --model anthropic/claude-sonnet-5
  model-router catalog --capability tools --tier economy
  model-router validate --config ./policy.yaml --strict
  model-router simulate --requests ./examples/prompts.sample.json
`;

interface Loaded {
  router: ModelRouter;
  policy: RoutingPolicy;
  catalog: ModelCatalog;
  source: string;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const command = argv[0];
  const rest = argv.slice(1);

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }

  try {
    switch (command) {
      case 'route':
        return commandRoute(rest);
      case 'explain':
        return commandExplain(rest);
      case 'catalog':
        return commandCatalog(rest);
      case 'validate':
        return commandValidate(rest);
      case 'simulate':
        return commandSimulate(rest);
      default:
        process.stderr.write(`Unknown command "${command}".\n\n${USAGE}`);
        return 2;
    }
  } catch (err) {
    return reportError(err);
  }
}

// --- commands ---------------------------------------------------------------

const REQUEST_OPTIONS = {
  config: { type: 'string' },
  json: { type: 'boolean' },
  task: { type: 'string' },
  prompt: { type: 'string' },
  'prompt-file': { type: 'string' },
  'input-tokens': { type: 'string' },
  'output-tokens': { type: 'string' },
  'cached-tokens': { type: 'string' },
  priority: { type: 'string' },
  require: { type: 'string' },
  prefer: { type: 'string' },
  'max-cost': { type: 'string' },
  'max-latency': { type: 'string' },
  'min-quality': { type: 'string' },
  providers: { type: 'string' },
  'only-providers': { type: 'boolean' },
  'exclude-providers': { type: 'string' },
  'exclude-models': { type: 'string' },
  pin: { type: 'string' },
  'allow-deprecated': { type: 'boolean' },
  model: { type: 'string' },
  'no-trace': { type: 'boolean' },
} as const;

function commandRoute(argv: string[]): number {
  const { values } = parseArgs({ args: argv, options: REQUEST_OPTIONS, strict: true });
  const loaded = loadRouter(values.config);
  const request = buildRequest(values);
  const decision = loaded.router.route(request);

  if (values.json) {
    process.stdout.write(`${JSON.stringify(decision, jsonReplacer, 2)}\n`);
    return 0;
  }

  process.stdout.write(
    `${explainDecision(decision, { includeTrace: !values['no-trace'] })}\n`,
  );
  return 0;
}

function commandExplain(argv: string[]): number {
  const { values } = parseArgs({ args: argv, options: REQUEST_OPTIONS, strict: true });
  if (!values.model) {
    process.stderr.write('explain requires --model <modelId>\n');
    return 2;
  }
  const loaded = loadRouter(values.config);
  const decision = loaded.router.route(buildRequest(values));

  if (values.json) {
    const candidate = decision.candidates.find((c) => c.model.id === values.model);
    const rejection = decision.rejected.find((r) => r.modelId === values.model);
    process.stdout.write(
      `${JSON.stringify({ modelId: values.model, candidate, rejection }, jsonReplacer, 2)}\n`,
    );
    return 0;
  }

  process.stdout.write(`${explainModel(decision, values.model)}\n`);
  return 0;
}

function commandCatalog(argv: string[]): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: 'string' },
      json: { type: 'boolean' },
      provider: { type: 'string' },
      tier: { type: 'string' },
      capability: { type: 'string' },
      'min-context': { type: 'string' },
      tag: { type: 'string' },
      'include-deprecated': { type: 'boolean' },
    },
    strict: true,
  });

  const loaded = loadRouter(values.config);
  const models = loaded.catalog.filter({
    provider: values.provider as ProviderId | undefined,
    tier: values.tier as ModelTier | undefined,
    capability: values.capability as Capability | undefined,
    minContextWindow: parseNumber(values['min-context'], 'min-context'),
    tag: values.tag,
    includeDeprecated: values['include-deprecated'],
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(models, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(
    `Catalog ${loaded.catalog.version} (pricing as of ${loaded.catalog.pricingAsOf}) — ` +
      `${models.length} of ${loaded.catalog.size()} model(s)\n\n`,
  );
  process.stdout.write(
    `${pad('model', 42)} ${pad('provider', 13)} ${pad('tier', 9)} ` +
      `${'context'.padStart(9)} ${'out'.padStart(7)} ${'in $/M'.padStart(8)} ` +
      `${'out $/M'.padStart(8)} capabilities\n`,
  );
  process.stdout.write(`${'-'.repeat(140)}\n`);
  for (const m of models) {
    process.stdout.write(
      `${pad(m.id, 42)} ${pad(m.provider, 13)} ${pad(m.tier, 9)} ` +
        `${m.contextWindow.toLocaleString('en-US').padStart(9)} ` +
        `${m.maxOutputTokens.toLocaleString('en-US').padStart(7)} ` +
        `${m.pricing.inputPerMTok.toFixed(2).padStart(8)} ` +
        `${m.pricing.outputPerMTok.toFixed(2).padStart(8)} ` +
        `${m.capabilities.join(',')}` +
        `${m.pricingUnverified ? '  [pricing unverified]' : ''}\n`,
    );
  }
  return 0;
}

function commandValidate(argv: string[]): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: 'string' },
      json: { type: 'boolean' },
      strict: { type: 'boolean' },
    },
    strict: true,
  });

  const loaded = loadRouter(values.config);
  const today = new Date().toISOString().slice(0, 10);
  const result = checkPolicy(loaded.policy, loaded.catalog, { today });

  if (values.json) {
    process.stdout.write(
      `${JSON.stringify({ source: loaded.source, ...result }, null, 2)}\n`,
    );
  } else {
    process.stdout.write(
      `Validating ${loaded.source}\n` +
        `  policy   ${loaded.policy.name} v${loaded.policy.version}\n` +
        `  catalog  ${loaded.catalog.version} (${loaded.catalog.size()} models, ` +
        `pricing as of ${loaded.catalog.pricingAsOf})\n\n`,
    );
    for (const error of result.errors) process.stdout.write(`  ERROR    ${error}\n`);
    for (const warning of result.warnings) process.stdout.write(`  WARNING  ${warning}\n`);
    if (result.errors.length === 0 && result.warnings.length === 0) {
      process.stdout.write('  OK — no problems found.\n');
    } else {
      process.stdout.write(
        `\n${result.errors.length} error(s), ${result.warnings.length} warning(s)\n`,
      );
    }
  }

  if (result.errors.length > 0) return 1;
  if (values.strict && result.warnings.length > 0) return 1;
  return 0;
}

interface SimulationRow {
  taskType: string;
  count: number;
  modelId: string;
  provider: ProviderId;
  totalCostUsd: number;
  totalLatencyMs: number;
}

function commandSimulate(argv: string[]): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: 'string' },
      json: { type: 'boolean' },
      requests: { type: 'string' },
      repeat: { type: 'string' },
    },
    strict: true,
  });

  if (!values.requests) {
    process.stderr.write('simulate requires --requests <path-to-json>\n');
    return 2;
  }

  const loaded = loadRouter(values.config);
  const repeat = parseNumber(values.repeat, 'repeat') ?? 1;
  const requests = readRequestCorpus(values.requests);

  const rows = new Map<string, SimulationRow>();
  const failures: { index: number; taskType: string; message: string }[] = [];
  let totalCost = 0;
  let routed = 0;

  requests.forEach((request, index) => {
    const weight = ((request as { count?: number }).count ?? 1) * repeat;
    let decision;
    try {
      decision = loaded.router.route(request);
    } catch (err) {
      failures.push({
        index,
        taskType: String(request.taskType),
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const key = `${request.taskType} ${decision.selected.model.id}`;
    const existing = rows.get(key);
    const cost = decision.selected.estimatedCostUsd * weight;
    const latency = decision.selected.estimatedLatencyMs * weight;

    if (existing) {
      existing.count += weight;
      existing.totalCostUsd += cost;
      existing.totalLatencyMs += latency;
    } else {
      rows.set(key, {
        taskType: String(request.taskType),
        count: weight,
        modelId: decision.selected.model.id,
        provider: decision.selected.model.provider,
        totalCostUsd: cost,
        totalLatencyMs: latency,
      });
    }

    totalCost += cost;
    routed += weight;
  });

  const sorted = [...rows.values()].sort(
    (a, b) => b.totalCostUsd - a.totalCostUsd || a.taskType.localeCompare(b.taskType),
  );

  if (values.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          source: loaded.source,
          requestsRead: requests.length,
          requestsRouted: routed,
          totalCostUsd: totalCost,
          rows: sorted,
          failures,
        },
        null,
        2,
      )}\n`,
    );
    return failures.length > 0 ? 1 : 0;
  }

  process.stdout.write(
    `Simulation over ${requests.length} request definition(s) ` +
      `(weighted total ${routed})\n` +
      `  policy  ${loaded.policy.name} v${loaded.policy.version}\n` +
      `  catalog ${loaded.catalog.version}\n\n`,
  );
  process.stdout.write(
    `${pad('task', 22)} ${pad('selected model', 42)} ${'count'.padStart(7)} ` +
      `${'total cost'.padStart(12)} ${'avg cost'.padStart(12)} ${'avg latency'.padStart(12)}\n`,
  );
  process.stdout.write(`${'-'.repeat(112)}\n`);
  for (const row of sorted) {
    process.stdout.write(
      `${pad(row.taskType, 22)} ${pad(row.modelId, 42)} ` +
        `${String(row.count).padStart(7)} ` +
        `${pad(formatUsd(row.totalCostUsd), 12)} ` +
        `${pad(formatUsd(row.totalCostUsd / row.count), 12)} ` +
        `${`${Math.round(row.totalLatencyMs / row.count)}ms`.padStart(12)}\n`,
    );
  }
  process.stdout.write(`\nForecast total: ${formatUsd(totalCost)}\n`);

  const byProvider = new Map<string, number>();
  for (const row of sorted) {
    byProvider.set(row.provider, (byProvider.get(row.provider) ?? 0) + row.count);
  }
  process.stdout.write('\nProvider distribution:\n');
  for (const [provider, count] of [...byProvider.entries()].sort((a, b) => b[1] - a[1])) {
    const share = routed > 0 ? ((count / routed) * 100).toFixed(1) : '0.0';
    process.stdout.write(`  ${pad(provider, 15)} ${String(count).padStart(7)}  ${share}%\n`);
  }

  if (failures.length > 0) {
    process.stdout.write(`\n${failures.length} request(s) could not be routed:\n`);
    for (const f of failures) {
      process.stdout.write(`  [${f.index}] ${f.taskType}: ${f.message}\n`);
    }
    return 1;
  }

  return 0;
}

// --- helpers ----------------------------------------------------------------

function loadRouter(configPath?: string): Loaded {
  if (!configPath) {
    const router = new ModelRouter();
    return {
      router,
      policy: DEFAULT_POLICY,
      catalog: defaultCatalog,
      source: '<built-in defaults>',
    };
  }
  const { policy, catalog, source } = loadConfigFile(configPath);
  return { router: new ModelRouter({ policy, catalog }), policy, catalog, source };
}

type RequestFlags = Partial<Record<keyof typeof REQUEST_OPTIONS, string | boolean>>;

function buildRequest(values: RequestFlags): RoutingRequest {
  const task = typeof values.task === 'string' ? values.task : undefined;
  if (!task) {
    throw new RouterError('--task <type> is required');
  }

  let prompt = typeof values.prompt === 'string' ? values.prompt : undefined;
  const promptFile = values['prompt-file'];
  if (typeof promptFile === 'string') {
    prompt = readFileSync(promptFile, 'utf8');
  }

  return {
    taskType: task,
    prompt,
    estimatedInputTokens: parseNumber(values['input-tokens'], 'input-tokens'),
    expectedOutputTokens: parseNumber(values['output-tokens'], 'output-tokens'),
    cachedInputTokens: parseNumber(values['cached-tokens'], 'cached-tokens'),
    priority: parsePriority(values.priority),
    requiredCapabilities: parseList(values.require) as Capability[] | undefined,
    preferredCapabilities: parseList(values.prefer) as Capability[] | undefined,
    maxCostPerRequestUsd: parseNumber(values['max-cost'], 'max-cost'),
    maxLatencyMs: parseNumber(values['max-latency'], 'max-latency'),
    minQuality: parseNumber(values['min-quality'], 'min-quality'),
    preferredProviders: parseList(values.providers) as ProviderId[] | undefined,
    restrictToPreferredProviders: values['only-providers'] === true,
    excludedProviders: parseList(values['exclude-providers']) as ProviderId[] | undefined,
    excludedModels: parseList(values['exclude-models']),
    pinnedModel: typeof values.pin === 'string' ? values.pin : undefined,
    allowDeprecated: values['allow-deprecated'] === true,
  };
}

function readRequestCorpus(path: string): RoutingRequest[] {
  const text = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new RouterError(
      `${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new RouterError(`${path} must contain a JSON array of routing requests`);
  }
  parsed.forEach((entry, i) => {
    if (
      entry == null ||
      typeof entry !== 'object' ||
      typeof (entry as { taskType?: unknown }).taskType !== 'string'
    ) {
      throw new RouterError(`${path}[${i}] must be an object with a string "taskType"`);
    }
  });
  return parsed as RoutingRequest[];
}

function parseList(value: string | boolean | undefined): string[] | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseNumber(
  value: string | boolean | undefined,
  flag: string,
): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new RouterError(`--${flag} must be a number, got "${value}"`);
  }
  return n;
}

const PRIORITIES: readonly Priority[] = ['cost', 'latency', 'quality', 'balanced'];

function parsePriority(value: string | boolean | undefined): Priority | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  if (!PRIORITIES.includes(value as Priority)) {
    throw new RouterError(
      `--priority must be one of ${PRIORITIES.join(' | ')}, got "${value}"`,
    );
  }
  return value as Priority;
}

/** Strip verbose catalog fields from JSON output, keeping it readable. */
function jsonReplacer(key: string, value: unknown): unknown {
  if (key === 'trace' && Array.isArray(value)) return value;
  return value;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text.slice(0, width) : text.padEnd(width);
}

function reportError(err: unknown): number {
  if (err instanceof NoEligibleModelError) {
    process.stderr.write(`${err.message}\n\nRejections:\n`);
    for (const r of err.rejected) {
      process.stderr.write(`  ${pad(r.modelId, 42)} ${r.reason}: ${r.detail}\n`);
    }
    return 1;
  }
  if (err instanceof PolicyValidationError) {
    process.stderr.write(`${err.message}\n`);
    return 1;
  }
  if (err instanceof RouterError) {
    process.stderr.write(`${err.message}\n`);
    return 2;
  }
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  return 2;
}

export { USAGE };
