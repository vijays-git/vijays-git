# @code-studio/model-router

Declarative, policy-driven LLM model routing for Code Studio.

You describe the **work**; the router decides the **model** — and returns a
ranked failover chain plus a full explanation of why every other model lost.

- **Product-agnostic.** Task types are configuration, not hard-coded.
- **Five providers.** Anthropic, OpenAI, Azure OpenAI, Google Gemini, OpenRouter.
- **Deterministic and explainable.** Same inputs → same ranking, every time,
  with a per-candidate score breakdown and a reason for every rejection.
- **Hard constraints stay hard.** Capability, context-window, cost and latency
  limits are filters, never traded away by a weight.
- **Resilient.** Retry with jittered backoff, fail over down the ranked list,
  trip a per-provider circuit breaker.
- **No provider SDKs.** The router decides and orchestrates; *you* make the call.

Docs: [PRD](../docs/PRD.md) · [Specification](../docs/SPECIFICATION.md)

---

## Install

```bash
npm install   # from this directory
npm run check # typecheck + lint + test
npm run build
```

Node 20+. Two runtime dependencies: `zod` and `yaml`.

## Quick start

```ts
import {
  ModelRouter,
  CircuitBreakerRegistry,
  executeWithFailover,
} from '@code-studio/model-router';

// The breaker is both the health source for routing AND the outcome sink for
// execution — so an unhealthy provider stops being *routed to*, not just
// stops being *retried*.
const breaker = new CircuitBreakerRegistry();
const router = new ModelRouter({ health: breaker });

const decision = router.route({
  taskType: 'code-generation',
  estimatedInputTokens: 8_200,
  expectedOutputTokens: 2_000,
  requiredCapabilities: ['tools', 'streaming'],
  priority: 'balanced',
  maxCostPerRequestUsd: 0.25,
});

console.log(decision.selected.model.id);        // e.g. anthropic/claude-opus-5
console.log(decision.candidates.map(c => c.model.id)); // the failover chain

// The router never calls a provider. You do — it just tells you which one,
// retries, and fails over when your call throws.
const result = await executeWithFailover(
  decision,
  async ({ model, signal }) => callYourProvider(model, payload, signal),
  { breaker },
);

console.log(result.model.id, result.failedOver, result.attempts.length);
```

## Why the router does not make the HTTP call

Deliberate. Code Studio services already own their provider SDK usage, auth,
regions and streaming. Duplicating that inside the router would fork auth
handling and tie the library to five SDK release cadences. So the router owns the
**decision** and the **resilience orchestration**, and `InvokeFn` is the seam:

```ts
type InvokeFn<T> = (ctx: {
  model: ModelDescriptor;   // provider + providerModelId + full metadata
  candidateRank: number;
  attempt: number;
  attemptForCandidate: number;
  remainingMs?: number;     // when a deadline was set
  signal?: AbortSignal;
}) => Promise<T>;
```

Throw on failure; the executor classifies the error and decides whether to retry
the same model, fail over, or stop.

## How a decision is made

```
request ──▶ resolve ──▶ filter ──▶ score ──▶ rank ──▶ decision
              │           │
     request > task     hard constraints, one
     > policy default   reason per rejected model
```

**Six scored dimensions**, each normalized to `[0,1]` then weighted:
`quality`, `cost`, `latency`, `capability` (preferred capabilities present),
`affinity` (provider preference), `health`.

**Four weight profiles** selected by `priority`:

| Profile | quality | cost | latency | capability | affinity | health |
| --- | --- | --- | --- | --- | --- | --- |
| `cost` | 0.15 | **0.50** | 0.10 | 0.10 | 0.05 | 0.10 |
| `latency` | 0.15 | 0.10 | **0.50** | 0.10 | 0.05 | 0.10 |
| `quality` | **0.55** | 0.08 | 0.07 | 0.15 | 0.05 | 0.10 |
| `balanced` | 0.30 | 0.25 | 0.20 | 0.10 | 0.05 | 0.10 |

Scores are comparable **within** one decision, not across decisions — the
min–max baseline depends on the candidate set. Absolute guarantees come from
hard budgets (`maxCostPerRequestUsd`, `maxLatencyMs`, `minQuality`), not scores.

## Explaining a decision

```ts
import { explainDecision, explainModel } from '@code-studio/model-router';

console.log(explainDecision(decision));                       // full report
console.log(explainModel(decision, 'google/gemini-3-pro'));   // one model
```

`explainModel` shows the per-dimension weight × component × contribution table
for a candidate, or the exact rejection reason if it never made the list — which
is what makes *"why did this request use the expensive model?"* answerable.

## CLI

```bash
# Which model would this request get, and why?
npx model-router route --task refactor --input-tokens 180000 --require tools,streaming

# Why did this specific model lose?
npx model-router explain --task commit-message --input-tokens 900 \
  --model anthropic/claude-opus-5

# What's in the catalog?
npx model-router catalog --capability tools --tier economy

# Is my policy coherent? (--strict also fails on warnings)
npx model-router validate --config ./examples/policy.example.yaml --strict

# What will this policy cost me across a real request mix?
npx model-router simulate --requests ./examples/prompts.sample.json
```

`simulate` is the intended way to tune a policy: point it at a captured request
corpus and it reports the model/provider distribution and forecast spend, so a
weight change is validated against real traffic shape before it ships.

## Configuring

Ship a typed policy in code, and overlay it at runtime from JSON/YAML:

```ts
import { loadConfigFile, ModelRouter } from '@code-studio/model-router';

const { policy, catalog } = loadConfigFile('./policy.yaml');
const router = new ModelRouter({ policy, catalog });
```

Overlays are minimal — they merge over the shipped defaults field by field, per
task and per weight. **Arrays replace rather than concatenate**, so you can
remove a shipped default. See `examples/policy.example.yaml`.

Catalog price corrections are part of the same file, which is how ops patches a
price without waiting for a library release:

```yaml
pricingAsOf: '2026-07-26'
catalog:
  - id: azure-openai/gpt-5.1
    pricing: { inputPerMTok: 4.25, outputPerMTok: 17.0 }
    pricingUnverified: false
```

The router holds no secrets — endpoints and credentials are never part of policy.

## ⚠️ Catalog pricing accuracy

Anthropic entries (context windows, output caps, per-MTok pricing) are taken from
Anthropic's published model documentation.

**Every non-Anthropic entry is marked `pricingUnverified: true`** and must be
confirmed against that provider's own price list before you rely on cost
routing. `validate --strict` exits non-zero while any unverified entry remains,
so this cannot ship by accident. Correct them via a catalog overlay.

Quality scores (0–100, per dimension) are **authored priors, not measurements**.
They exist so the scorer has a comparable number across providers. Replace them
with your own eval results.

## Resilience

```ts
await executeWithFailover(decision, invoke, {
  breaker,
  deadlineMs: 30_000,
  resilience: { maxAttemptsPerCandidate: 3, maxCandidates: 3 },
});
```

Error handling is **structural** — it reads whatever `status` / `code` /
`retry-after` the thrown object exposes, so it works with any provider SDK. Pass
your own `classifyError` to key off SDK-specific error types.

| Failure | Action | Trips breaker |
| --- | --- | --- |
| 429, 503, 529, 5xx, timeouts, network | retry same model, then fail over | yes |
| 401, 403, 404, 413, content-filter | fail over immediately | **no** |
| other 4xx | **rethrow the original error** | no |

Two calls that matter: a **400 is fatal** (the same malformed request fails
identically everywhere — burning the chain on it just buries the bug), and
**auth errors fail over without blaming provider health** (our credentials being
wrong is not their outage).

The breaker is graded, not binary — a provider with recent failures scores below
`1` while still closed, so the scorer starts preferring healthier providers
*before* the breaker trips.

## Telemetry

Six synchronous hooks — `onDecision`, `onNoEligibleModel`, `onAttempt`,
`onFailover`, `onBreakerStateChange`, `onExecutionComplete`. No logging or
metrics dependency is imposed. Every hook is wrapped in a try/catch: a telemetry
bug must never become a routing outage.

## Testing

```bash
npm test              # 180 tests
npm run test:coverage # ~95% lines, ~88% branches
```

The decision path contains no `Date.now()` or `Math.random()`; clock, sleep and
jitter are injectable, so resilience tests are deterministic and spend no real
time.
