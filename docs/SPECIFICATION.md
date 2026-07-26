# Technical Specification — Code Studio Model Router

**Version:** 1.0.0
**Package:** `@code-studio/model-router` (`model-router/` in this repo)
**Status:** Implemented — see `model-router/src`
**Companion doc:** [PRD.md](./PRD.md)

---

## 1. Scope and division of responsibility

The router owns two things and deliberately not a third.

| Concern | Owner |
| --- | --- |
| Which model to use, and in what fallback order | **Router** |
| Retry, backoff, failover, circuit breaking | **Router** |
| Cost/latency/token estimation for the decision | **Router** |
| The actual HTTP call to a provider | **Caller** (`InvokeFn`) |
| Auth, credentials, endpoints, regions | **Caller** |
| Streaming, response parsing, prompt construction | **Caller** |

The seam is a single caller-supplied function:

```ts
type InvokeFn<T> = (context: InvokeContext) => Promise<T>;
```

The router hands `InvokeContext` a `ModelDescriptor` (including
`provider` and `providerModelId`), the attempt counters, the remaining deadline
and an `AbortSignal`; the caller does whatever it already does to talk to that
provider and throws on failure. This is why the package has no provider SDK
dependencies and cannot leak credentials.

## 2. Module layout

```
model-router/src
├── types.ts                  Core domain types. Data only, no behaviour.
├── errors.ts                 Typed error hierarchy.
├── cost.ts                   Token, cost and latency estimation.
├── catalog/
│   ├── models.ts             The shipped model catalog (data).
│   └── index.ts              ModelCatalog: indexing, filtering, overlay merge.
├── policy/
│   ├── types.ts              Policy shape.
│   ├── defaults.ts           Shipped weight profiles + per-task policies.
│   ├── schema.ts             Zod schemas for untrusted config files.
│   └── load.ts               File loading, overlay merge, semantic checks.
├── routing/
│   ├── resolve.ts            request + task + policy -> ResolvedRequest
│   ├── filter.ts             Hard-constraint filtering.
│   ├── score.ts              Weighted scoring + deterministic tie-breaking.
│   ├── router.ts             ModelRouter — the public entry point.
│   └── explain.ts            Human-readable decision reports.
├── resilience/
│   ├── types.ts              Failure/attempt/execution types.
│   ├── classify.ts           Structural error classification.
│   ├── backoff.ts            Jittered exponential backoff; injectable sleep.
│   ├── breaker.ts            CircuitBreakerRegistry (implements HealthProvider).
│   └── execute.ts            executeWithFailover — the execution loop.
├── telemetry/hooks.ts        Synchronous observability callbacks.
├── cli/{index,bin}.ts        Dry-run harness.
└── index.ts                  Public API surface.
```

Dependency direction is strictly downward: `routing` depends on `catalog`,
`policy` and `cost`; `resilience` depends on `policy` and `telemetry`; nothing
depends on `cli`.

## 3. Data model

### 3.1 `ModelDescriptor`

```ts
interface ModelDescriptor {
  id: string;                        // catalog-unique, convention `<provider>/<providerModelId>`
  provider: ProviderId;              // 'anthropic' | 'openai' | 'azure-openai' | 'google' | 'openrouter'
  providerModelId: string;           // what goes in the provider's `model` field
  displayName: string;
  family: string;
  contextWindow: number;             // max input tokens
  maxOutputTokens: number;
  capabilities: readonly Capability[];
  pricing: { inputPerMTok; outputPerMTok; cachedInputPerMTok?; cacheWriteInputPerMTok? };
  latency: { class: 'fast'|'medium'|'slow'; ttftMs; tokensPerSecond };
  quality: { general; coding; reasoning; instructionFollowing };  // 0–100
  tier: 'frontier' | 'balanced' | 'economy';
  deprecated?: boolean;
  releasedAt?: string;
  tags?: readonly string[];
  pricingUnverified?: boolean;       // pricing not confirmed against provider docs
}
```

`Capability` is a closed set: `tools`, `parallel-tool-calls`, `streaming`,
`vision`, `json-mode`, `structured-output`, `reasoning`, `prompt-caching`,
`fim`, `long-context`.

**Quality scores are authored priors, not measurements.** They exist so the
scorer has a comparable number across providers. Override them with your own
eval results via a catalog overlay.

**Pricing provenance.** Anthropic entries (context windows, output caps,
per-MTok pricing) are taken from Anthropic's published model documentation.
Every non-Anthropic entry is marked `pricingUnverified: true` and must be
confirmed against that provider's own price list before production cost routing.
`validate --strict` exits non-zero while any unverified entry remains, so this
cannot ship silently.

### 3.2 `RoutingRequest`

The caller describes the work, not the model. Fields are all optional except
`taskType`. Notable ones:

| Field | Effect |
| --- | --- |
| `taskType` | Selects the task policy. Any string; unknown types use policy defaults. |
| `estimatedInputTokens` | Preferred. Pass a real tokenizer's count. |
| `prompt` | Fallback — input tokens are heuristically estimated from it. |
| `expectedOutputTokens` | Drives cost, latency and output-cap checks. |
| `cachedInputTokens` | Portion of input expected to hit a provider prompt cache. |
| `requiredCapabilities` | **Hard** filter. |
| `preferredCapabilities` | **Soft** — feeds the `capability` score dimension. |
| `priority` | Selects a weight profile. |
| `weights` | Per-request weight override, merged over the profile. |
| `pinnedModel` | Bypass scoring; still subject to hard filters. |
| `preferredProviders` | Soft affinity bonus, in descending preference. |
| `restrictToPreferredProviders` | Promotes the above to a hard allow-list. |
| `excludedProviders` / `excludedModels` | Hard exclusions. |
| `maxCostPerRequestUsd` / `maxLatencyMs` / `minQuality` | Hard budgets. |
| `allowDeprecated` | Opt in to deprecated catalog entries. Default false. |
| `requestId` / `tenantId` / `metadata` | Correlation only; never affect the decision. |

### 3.3 `RoutingDecision`

```ts
interface RoutingDecision {
  requestId?: string;
  taskType: TaskType;
  policyName: string; policyVersion: string; catalogVersion: string;
  priority: Priority;
  weights: ScoreWeights;             // effective, normalized to sum 1
  qualityDimension: QualityDimension;
  tokens: TokenEstimate;
  selected: ScoredCandidate;         // === candidates[0]
  candidates: ScoredCandidate[];     // ranked; THIS IS THE FAILOVER CHAIN
  rejected: Rejection[];             // one entry per excluded model
  trace: string[];                   // ordered, human-readable
}
```

`candidates` being the failover chain is load-bearing:
`executeWithFailover(decision, invoke)` walks exactly this list, so there is no
second, divergent notion of "what to try next".

## 4. The decision pipeline

`ModelRouter.route(request)` runs four stages. It performs no I/O, no
mutation and no `Date.now()`/`Math.random()` in the decision path, so one
instance is safe to share across concurrent requests.

```
request ──▶ [1] resolve ──▶ [2] filter ──▶ [3] score ──▶ [4] rank ──▶ decision
                 │               │
        policy + task      hard constraints        NoEligibleModelError
        precedence         (one reason each)       when nothing survives
```

### Stage 1 — Resolve (`routing/resolve.ts`)

Collapse request, task policy and policy defaults into one `ResolvedRequest`.

**Precedence: request > task policy > policy default**, with one important
refinement — for *budget* fields a request may only **tighten**, never loosen:

| Field | Combination rule |
| --- | --- |
| `maxCostPerRequestUsd`, `maxLatencyMs` | `min(task, request)` |
| `minQuality` | `max(task, request)` |
| `requiredCapabilities`, `preferredCapabilities` | union |
| `deniedModels` | union of policy + task + request |
| `weights` | profile, then task override, then request override, then normalize |
| everything else | first defined of request, task, policy |

A capability that is hard-required is removed from the preferred set — otherwise
every surviving candidate would receive the identical bonus and the dimension
would carry no signal.

**Token resolution.** `estimatedInputTokens` wins; otherwise `prompt` is
estimated and `tokens.inputEstimated` is set to `true`; otherwise 0.
`cachedInputTokens` is clamped to `inputTokens`.

**Required context window** is derived, not taken from the request:

```
requiredContextWindow = ceil(
  (inputTokens + outputTokenReserve + expectedOutputTokens)
  / contextUtilizationLimit
)
```

The `contextUtilizationLimit` (default `0.9`) is deliberate headroom against
tokenizer-estimation error — selecting a model whose context window the prompt
only just fits is how you get a 413 in production.

### Stage 2 — Filter (`routing/filter.ts`)

Every hard constraint, evaluated per model. **A model is rejected on the first
failing constraint**, so `rejected` has exactly one entry per excluded model and
the report stays readable. Order is chosen so the reported reason is the most
specific and actionable, not for correctness:

1. `pinned-model-mismatch` — a pin is set and this is not it
2. `deprecated`
3. `provider-blocked-by-policy`
4. `model-blocked-by-policy`
5. `not-in-allowed-models` (task allow-list, then tier allow-list)
6. `tag-denied-by-policy`
7. `not-in-preferred-providers` (only when `restrictToPreferredProviders`)
8. `missing-required-capability`
9. `context-window-too-small`
10. `output-cap-too-small`
11. `below-min-quality`
12. `circuit-open` (from `HealthProvider.isAvailable`)
13. `over-cost-budget`
14. `over-latency-budget`
15. `unhealthy` (health score is exactly 0)

Every `Rejection` carries a machine-readable `reason` and a human-readable
`detail` with the actual numbers — e.g. *"context window 200,000 < required
210,027 tokens"*.

If nothing survives, `route()` throws `NoEligibleModelError` carrying the full
rejection list. `tryRoute()` returns `undefined` instead.

### Stage 3 — Score (`routing/score.ts`)

Six dimensions, each normalized to `[0, 1]`, then weighted:

| Dimension | Source | Normalization |
| --- | --- | --- |
| `quality` | `model.quality[qualityDimension]` | min–max across candidates, higher better |
| `cost` | estimated request cost | min–max, **inverted** |
| `latency` | estimated wall-clock latency | min–max, **inverted** |
| `capability` | preferred capabilities present | `have / preferred` |
| `affinity` | provider preference position | `1` for a pin or first preference, decaying `0.25` per position, floor `0.25`, `0` if absent from a non-empty list |
| `health` | `HealthProvider.healthScore` | clamped to `[0, 1]` |

```
score = Σ weight[d] × component[d]      over the six dimensions
```

Weights are normalized to sum to 1, so `score` lands in `[0, 1]` and is
interpretable as a quality-of-fit figure. **Scores are comparable within one
decision, not across decisions** — the min–max baseline differs per candidate
set. This is the documented trade-off from PRD §9: adding one very expensive
model shifts every other model's `cost` component. Absolute guarantees come
from hard budgets, not from relative scores.

When every candidate shares a value on a dimension (`max === min`), all of them
score `1` on it. Scoring `0` instead would let a dimension nobody differs on
drag every total score down.

`contributions[d] = weight[d] × component[d]` is returned alongside
`components`, so a report can show what actually drove the outcome rather than
just the final number.

### Stage 4 — Rank and tie-break

Sort by descending score. Scores are floating-point sums, so equality is tested
with an epsilon of `1e-9` rather than `===` — otherwise tie-breaking would
depend on the last bit of a division.

Ties resolve through the policy's ordered `tieBreakers` chain
(default `cost-asc → quality-desc → id-asc`), with `id-asc` applied as an
unconditional final fallback so the sort is total regardless of how the chain is
configured. Available breakers: `cost-asc`, `cost-desc`, `quality-desc`,
`latency-asc`, `context-desc`, `tier-economy-first`, `tier-frontier-first`,
`id-asc`.

## 5. Cost, token and latency estimation

```
cost = (uncachedInput/1e6 × inputPerMTok)
     + (cachedInput/1e6   × (cachedInputPerMTok ?? inputPerMTok))
     + (outputTokens/1e6  × outputPerMTok)

latency = ttftMs + (outputTokens / tokensPerSecond) × 1000
```

A model that publishes no `cachedInputPerMTok` gets **no** cache discount — we
do not assume a discount we cannot cite.

**Token estimation is a heuristic** — 4.0 chars/token for prose, 3.2 for code,
with code detected by the density of `{}();=<>_`. It exists so a caller without
a tokenizer gets a usable answer, not to be accurate. Pass
`estimatedInputTokens` whenever you can; `tokens.inputEstimated` records which
path was taken.

## 6. Configuration

### 6.1 Policy shape

```ts
interface RoutingPolicy {
  name: string; version: string;
  defaultPriority: Priority;
  weightProfiles: Record<Priority, ScoreWeights>;
  defaultQualityDimension: QualityDimension;
  tasks: Record<string, TaskPolicy>;
  blockedProviders: readonly ProviderId[];
  blockedModels: readonly string[];
  blockedTags: readonly string[];
  defaults: { expectedOutputTokens; outputTokenReserve; contextUtilizationLimit };
  tieBreakers: readonly TieBreaker[];
  resilience: ResilienceConfig;
}
```

Shipped weight profiles:

| Profile | quality | cost | latency | capability | affinity | health |
| --- | --- | --- | --- | --- | --- | --- |
| `cost` | 0.15 | **0.50** | 0.10 | 0.10 | 0.05 | 0.10 |
| `latency` | 0.15 | 0.10 | **0.50** | 0.10 | 0.05 | 0.10 |
| `quality` | **0.55** | 0.08 | 0.07 | 0.15 | 0.05 | 0.10 |
| `balanced` | 0.30 | 0.25 | 0.20 | 0.10 | 0.05 | 0.10 |

`health` carries weight in every profile: routing to a model whose provider is
visibly failing is never the right trade, whatever the caller asked to optimize.

Shipped task policies cover the 14 well-known task types — e.g.
`code-completion` is `latency` priority with a 1200 ms ceiling and the economy
and balanced tiers only; `refactor` is `quality` priority, requires `tools`,
floors quality at 90 and is restricted to the frontier and balanced tiers.

### 6.2 Runtime overlay

An overlay file (JSON or YAML) is validated with Zod and merged over the
in-code defaults. Every schema object is `.strict()`, so a typo'd key is a hard
error rather than a silently ignored setting.

**Merge semantics**, chosen so an overlay can be minimal:

- scalars and nested config objects merge field by field
- `weightProfiles` merges per profile, per weight
- `tasks` merges per task key, then per field — so an overlay can raise one
  task's `minQuality` without restating the rest of it
- **arrays replace, never concatenate.** Appending would make it impossible to
  *remove* a shipped default.
- `catalog` entries merge over the base entry by `id`, with `pricing`, `latency`
  and `quality` merged field-wise. A *new* `id` requires a complete descriptor —
  enforced at merge time, so a half-specified model cannot enter the catalog.

Credentials and endpoints are **not** part of policy. The router holds no
secrets.

### 6.3 Semantic validation (`checkPolicy`)

Checks a schema cannot express. Errors:

- `allowedModels` / `pinnedModel` referencing an unknown model
- a model in both `allowedModels` and `deniedModels`
- an `allowedModels` list with no surviving entries
- **a task whose hard constraints no catalog model can satisfy** — the most
  common cause of a production `NoEligibleModelError`
- a weight profile summing to 0
- `backoff.maxDelayMs` below `baseDelayMs`

Warnings: dangling `blockedModels` references, `maxTotalAttempts` below
`maxAttemptsPerCandidate`, a `tieBreakers` chain without `id-asc`, catalog
entries with unverified pricing, and catalog pricing older than
`maxPricingAgeDays` (default 90).

**Known limitation:** the feasibility check evaluates capability, tier, quality
and block-lists, but not `maxCostPerRequestUsd` or `maxLatencyMs` — those depend
on per-request token counts that a static check does not have. A task can
therefore pass `validate` and still reject every candidate at request time on a
budget. Use `simulate` against a representative corpus to catch that class of
misconfiguration.

## 7. Resilience

### 7.1 Error classification (`resilience/classify.ts`)

Classification is **structural**, not SDK-specific — it reads `status` /
`statusCode` / `response.status`, `code`, `name`, and `retry-after` /
`retry-after-ms` / `x-ratelimit-reset-*` headers (plain objects and fetch
`Headers` both). Callers who want provider-specific typing pass their own
`classifyError`.

| Condition | Action | Counts against provider health |
| --- | --- | --- |
| 429 | retry same model | yes |
| 503, 529 | retry same model | yes |
| other 5xx | retry same model | yes |
| 408, 409, `AbortError`, `ETIMEDOUT` | retry same model | yes |
| `ECONNRESET`/`ECONNREFUSED`/`ENOTFOUND`/… | retry same model | yes |
| 401, 403 | **try next model** | **no** |
| 404 | **try next model** | **no** |
| 413 / context-length message | **try next model** | **no** |
| content-filter | **try next model** | **no** |
| other 4xx | **fatal** — rethrow original error | no |
| unrecognized | try next model | yes |

Two judgements worth stating explicitly:

- **A 400 is fatal, not a failover trigger.** The same malformed request will
  fail identically at every provider; burning the whole chain on it wastes
  latency and money and buries the real bug.
- **Auth and not-found errors fail over but do not trip the breaker.** Our
  credentials being wrong for one provider is not that provider being unhealthy.

### 7.2 Backoff (`resilience/backoff.ts`)

```
delay = min(baseDelayMs × factor^(attempt-2), maxDelayMs)
        ± jitterRatio × delay          (uniform, symmetric)
```

A server-advised `Retry-After` **overrides** the computed curve when
`respectRetryAfter` is set — the provider knows its own capacity better than our
curve does — but is still clamped by `maxDelayMs` so a hostile or mistaken header
cannot stall a request indefinitely. Jitter is *not* applied to an honoured
`Retry-After`: waiting less than instructed invites an immediate second 429.

`sleep` and the jitter `random` source are injectable, so tests are deterministic
and spend no real time.

### 7.3 Circuit breaker (`resilience/breaker.ts`)

```
closed ──(failureThreshold health-counting failures in rollingWindowMs)──▶ open
open   ──(openDurationMs elapsed)──────────────────────────────────────▶ half-open
half-open ──(successesToClose successes)───────────────────────────────▶ closed
half-open ──(any counting failure)─────────────────────────────────────▶ open
```

`CircuitBreakerRegistry` **implements `HealthProvider`**, so the same instance
feeds both routing and execution. That is the design point: once a provider is
known bad, its models are removed at *routing* time rather than costing a failed
attempt first.

Health score is graded, not binary:

| State | Score |
| --- | --- |
| closed, no recent failures | `1` |
| closed, some recent failures | `max(0.2, 1 − 0.8 × failures/threshold)` |
| half-open | `0.3` |
| open | `0` (also fails `isAvailable`) |

The graded closed-state score means the scorer starts preferring healthier
providers *before* the breaker actually trips.

A success in the closed state clears accumulated failures — the breaker cares
about concentrated trouble, not lifetime totals. Scope is `provider` (default)
or `model`. All mutable state in the library lives here and nowhere else, which
is what keeps `route()` pure.

### 7.4 Execution (`resilience/execute.ts`)

```ts
executeWithFailover<T>(decision, invoke, options?): Promise<ExecutionResult<T>>
```

Per candidate, in ranked order, up to `maxCandidates`:

1. Skip (recorded as `outcome: 'skipped'`) if aborted, out of attempt budget,
   past the deadline, or the breaker is open.
2. Call `invoke`. On success: record, close out the breaker, return.
3. On failure: classify, record into the breaker, then
   `retry-same-model` (back off and retry, up to `maxAttemptsPerCandidate`) /
   `try-next-model` (abandon immediately) / `fatal` (rethrow the original error).

Bounded by `maxAttemptsPerCandidate`, `maxTotalAttempts`, `maxCandidates` and an
optional wall-clock `deadlineMs`. `AttemptRecord[]` logs every attempt —
including skips, waits and classifications — and is attached to
`AllCandidatesFailedError` when the chain is exhausted.

A `fatal` classification rethrows **the caller's original error**, not a
wrapper, so the provider's own 400 message reaches the caller intact.

## 8. Telemetry

Six synchronous callbacks: `onDecision`, `onNoEligibleModel`, `onAttempt`,
`onFailover`, `onBreakerStateChange`, `onExecutionComplete`. No logging or
metrics dependency is imposed.

`safeTelemetry` wraps every hook in a try/catch — **a telemetry bug must never
become a routing outage.** This is verified by test.

## 9. CLI

| Command | Purpose |
| --- | --- |
| `route` | Compute and report one decision |
| `explain` | Score breakdown for one model, or why it was rejected |
| `catalog` | List/filter catalog entries |
| `validate` | Schema + semantic checks; `--strict` fails on warnings |
| `simulate` | Batch-run a request corpus; report model/provider distribution and forecast spend |

All commands accept `--config <path>` and `--json`. Exit codes: `0` success,
`1` a routing/validation failure, `2` a usage error.

Implemented with `node:util`'s `parseArgs` — no CLI framework — so the library's
dependency footprint stays at `zod` + `yaml`.

## 10. Non-functional guarantees

| ID | Guarantee | How it is achieved |
| --- | --- | --- |
| NFR1 | Zero I/O per decision, sub-millisecond | Pure computation over an in-memory catalog |
| NFR2 | Two runtime deps | `zod`, `yaml`; both `external` in the build |
| NFR3 | No `any` in the public surface | `strict` + `noUncheckedIndexedAccess` |
| NFR4 | ESM-first with CJS output, Node 20+ | `tsup` dual build |
| NFR5 | Deterministic decisions | No ambient clock or RNG in the decision path; epsilon score comparison; total tie-break order |
| NFR6 | Safe to share one router across requests | Breaker holds the only mutable state |
| NFR7 | Tested | 180 tests; 95% line / 88% branch coverage |

## 11. Test coverage map

| Area | File | Notable cases |
| --- | --- | --- |
| Priority behaviour | `test/routing.test.ts` | each profile selects its intended trade-off |
| Determinism | `routing.test.ts` | repeated identical rankings; tie-break with all-equal scores |
| Hard constraints | `routing.test.ts` | capability, context window, output cap, cost, latency, quality — including "budget beats quality priority" |
| Precedence | `routing.test.ts` | request may tighten but not loosen a task budget |
| Pins & preferences | `routing.test.ts` | pin wins; pin still filtered; soft vs hard provider preference |
| Health integration | `routing.test.ts` | open circuit excludes; degraded health lowers score |
| Default policy sanity | `routing.test.ts` | real routing outcomes for completion / refactor / commit-message |
| Error classification | `test/resilience.test.ts` | every status class, headers, network codes, message sniffing |
| Backoff | `resilience.test.ts` | exponential growth, cap, jitter band, `Retry-After` precedence and clamping |
| Breaker | `resilience.test.ts` | full state machine, rolling window, probe bounding, scope, telemetry |
| Execution | `resilience.test.ts` | retry, failover, fatal rethrow, budgets, deadline, cancellation, breaker recording |
| Config | `test/policy.test.ts` | merge semantics, strict schema rejection, overlay isolation |
| Semantic checks | `policy.test.ts` | every error and warning path |
| Catalog integrity | `policy.test.ts` | ID convention, output caps, price ordering, unverified-pricing flags |
| CLI | `test/cli.test.ts` | all five commands, JSON mode, every exit code |

## 12. Deferred / out of scope

- **Provider invocation.** Deliberate (§1). `InvokeFn` is the seam if this ever
  changes.
- **LLM-based classification.** Task type is supplied by the caller; routing
  costs zero tokens.
- **Learned weights.** Weights are authored. `HealthProvider` is the seam where
  observed latency/error-rate feedback would attach.
- **Multi-tenant policy layering.** One policy per router instance; construct a
  router per tenant, or overlay before construction.
- **HTTP gateway service.** Library + CLI only.
