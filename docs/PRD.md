# PRD — Code Studio Model Router

**Status:** Draft for review
**Owner:** Vijay Anand
**Last updated:** 2026-07-26

---

## 1. Summary

Code Studio products send LLM requests of wildly different shapes — an inline
completion that must return in 300 ms, an agentic multi-file refactor that needs
a frontier model and tool calling, a commit-message generation that should cost
almost nothing. Today each caller hard-codes a model ID. That means model choice
is a deploy-time decision scattered across the codebase, cost is unattributable,
and swapping a provider requires a code change in every call site.

The **Model Router** is a product-agnostic TypeScript library that turns model
choice into a *runtime, policy-driven decision*. A caller describes the work
("this is a `code-generation` task, needs tool calling, budget $0.05, cost is
what matters") and the router returns a **ranked list of models** with a full
explanation of why each was chosen or rejected, plus an execution helper that
retries and fails over down that list.

## 2. Problem statement

| Problem | Consequence today |
| --- | --- |
| Model IDs hard-coded at call sites | Retuning model choice requires a code change + deploy in N services |
| No shared notion of "task type" | Every team re-derives which model suits code review vs. autocomplete |
| No cost ceiling per request | A single verbose prompt on a frontier model can cost 40× the intended amount |
| No capability checking | A request needing tool calling can be sent to a model that lacks it — a runtime 400 |
| Ad-hoc retry logic | Each service reimplements backoff; none has a circuit breaker, so an unhealthy provider is hammered |
| Model choice is unexplainable | "Why did this request use the expensive model?" has no answer |

## 3. Goals

**G1 — Declarative model selection.** Model choice is expressed as policy
(config), not code. Retuning is a config change.

**G2 — Deterministic and explainable.** The same request against the same
catalog and policy always produces the same ranking, and the router can print a
per-candidate score breakdown and per-rejection reason.

**G3 — Multi-provider.** One vocabulary across Anthropic, OpenAI, Azure OpenAI,
Google Gemini and OpenRouter, so a policy can express "prefer Azure for
compliance, fall back to Anthropic direct".

**G4 — Hard constraints are hard.** Capability, context-window, cost and latency
requirements are enforced as filters before scoring — never traded away by a
weight.

**G5 — Resilient under failure.** Retry with jittered backoff, fail over down the
ranked list, and trip a per-provider circuit breaker — without the router owning
any HTTP or provider SDK code.

**G6 — Tunable offline.** A CLI can dry-run routing decisions and simulate spend
across a corpus of sample requests, so a policy is validated before it ships.

## 4. Non-goals

**NG1 — The router does not call provider APIs.** It owns the *decision* and the
*resilience orchestration*; the caller supplies the invoke function. Rationale:
Code Studio services already own their provider SDK usage, auth, and streaming;
duplicating that inside the router would fork auth handling and force the router
to track five SDK release cadences.

**NG2 — No LLM-based classification.** Routing decisions cost zero network calls
and zero tokens. Task type is supplied by the caller.

**NG3 — No prompt transformation.** The router does not rewrite, template, or
truncate prompts.

**NG4 — No HTTP gateway service.** Library plus CLI only.

**NG5 — No learned/adaptive weights.** Weights are authored, not fitted. (See §10.)

## 5. Users and use cases

| User | Use case |
| --- | --- |
| Code Studio product engineer | Import the library, call `route()` with a task type, get a model to use |
| Platform / SRE | Own the policy file; retune weights and budgets without a product deploy |
| Cost owner | Run `simulate` over a captured request corpus to forecast monthly spend under a candidate policy |
| Compliance | Pin an allow-list of providers/regions per tenant via policy |

### Representative scenarios

**S1 — Inline code completion.** `taskType: 'code-completion'`, `priority: 'latency'`,
`maxLatencyMs: 800`. Frontier models are filtered out on the latency budget; a
fast economy model wins.

**S2 — Agentic refactor.** `taskType: 'refactor'`, `requiredCapabilities: ['tools', 'streaming']`,
`estimatedInputTokens: 180_000`, `priority: 'quality'`. Models with a context
window below input + reserved output are rejected; the highest coding-quality
long-context model wins.

**S3 — Commit message.** `taskType: 'commit-message'`, `priority: 'cost'`,
`maxCostPerRequestUsd: 0.002`. The cheapest model that clears the task's minimum
quality bar wins.

**S4 — Provider outage.** The selected model's provider returns 529 twice. The
executor retries with backoff, then fails over to candidate #2 on a different
provider, and trips the breaker so the next 30 s of requests skip the unhealthy
provider entirely.

**S5 — Tenant compliance pin.** A tenant's policy sets
`blockedProviders: ['openrouter']`. Those models are rejected with reason
`provider-blocked-by-policy`, visible in the decision trace.

## 6. Functional requirements

### FR1 — Model catalog
Ship a typed, versioned catalog for all five providers. Each entry carries
context window, max output tokens, capability flags, per-MTok pricing, latency
characteristics, and 0–100 quality scores broken out by dimension (general,
coding, reasoning, instruction-following). The catalog is overridable and
extensible at runtime.

### FR2 — Hard-constraint filtering
Reject candidates that fail any of: missing required capability, context window
too small for input + reserved output, exceeds cost budget, exceeds latency
budget, below minimum quality, blocked/denied by policy or request, not in an
active allow-list, deprecated (unless explicitly allowed), or circuit-open.
Every rejection records a machine-readable reason code and a human-readable
detail string.

### FR3 — Weighted scoring
Score surviving candidates on six normalized dimensions — quality, cost,
latency, soft-capability coverage, provider/model affinity, and health — and
combine them with weights from the active weight profile. Weight profiles are
selected by `priority` (`cost` | `latency` | `quality` | `balanced`) and may be
overridden per task type and per request.

### FR4 — Deterministic tie-breaking
Equal scores resolve through an ordered, configurable tie-breaker chain
(default: cost ascending → quality descending → model ID ascending). No
randomness anywhere in the decision path.

### FR5 — Ranked output with trace
Return the selected candidate, the full ranked candidate list (which *is* the
failover chain), every rejected candidate with reasons, the effective weights,
the estimated cost and latency per candidate, and a step-by-step trace of the
decision.

### FR6 — Cost and token estimation
Estimate input tokens from a prompt when the caller does not supply a count, and
compute estimated USD cost per candidate from the token estimates and catalog
pricing, accounting for cached-input pricing when applicable.

### FR7 — Configuration
Policy and catalog are authored as typed TypeScript with full autocomplete and
compile-time checking, and can be overlaid at runtime from a JSON or YAML file
validated with Zod. Provider endpoints and credentials are never part of the
policy — the router holds no secrets.

### FR8 — Resilience orchestration
Provide `executeWithFailover(decision, invoke)` that walks the ranked candidates,
classifies thrown errors (retry-same-model / try-next-model / fatal), applies
jittered exponential backoff honouring `Retry-After`, records outcomes into a
per-provider circuit breaker, and returns the value plus a full attempt log.
Clock, sleep and jitter are injectable so behaviour is deterministic in tests.

### FR9 — Telemetry hooks
Emit structured events on decision, rejection, attempt, failover, breaker state
change and final outcome. Hooks are synchronous callbacks — no logging or metrics
library is imposed.

### FR10 — CLI
`route` (decide for one request), `explain` (why one model won or lost),
`catalog` (list/filter models), `validate` (check a policy file), and `simulate`
(batch-run a request corpus and report model distribution and forecast spend).

## 7. Non-functional requirements

| ID | Requirement |
| --- | --- |
| NFR1 | A routing decision performs zero I/O and completes in well under 1 ms for a catalog of ~50 models |
| NFR2 | Zero runtime dependencies beyond `zod` (validation) and `yaml` (optional file overlay) |
| NFR3 | Strict TypeScript; no `any` in the public surface |
| NFR4 | ESM-first with a CJS build; Node 20+ |
| NFR5 | Deterministic — no `Date.now()`, `Math.random()` or ambient state in the decision path |
| NFR6 | Thread-safe/stateless routing: a single router instance is safe to share across concurrent requests (breaker state is the only mutable state, and it is explicitly owned) |
| NFR7 | Unit tests cover filtering, scoring, tie-breaking, cost estimation, backoff, breaker transitions and failover paths |

## 8. Success metrics

| Metric | Target |
| --- | --- |
| Call sites with hard-coded model IDs | → 0 in adopting services |
| Time to retune model choice | Code change + deploy → config change |
| Cost per request on high-volume, low-complexity tasks | −40% via correct economy-tier routing |
| Requests failing due to a single provider incident | → near zero (failover + breaker) |
| "Why this model?" questions answerable from logs | 100% (decision trace is emitted) |

## 9. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| **Catalog staleness.** Prices and models change frequently; a stale catalog produces wrong cost-optimal choices. | Catalog carries `pricingAsOf` and `catalogVersion`; runtime overlay lets ops patch prices without a library release; `validate` warns when the catalog is older than a threshold. |
| **Quality scores are subjective.** The 0–100 scores are authored judgements, not measurements. | Documented explicitly as tunable priors, overridable per deployment. The `simulate` command exists so teams calibrate against their own evals rather than trusting shipped defaults. |
| **Min–max normalization is relative to the candidate set.** Adding one very expensive model changes every other model's cost score. | Documented behaviour; tie-breakers and hard budgets provide absolute guarantees where relative scoring is not enough. |
| **Non-Anthropic pricing accuracy.** Only the Anthropic catalog entries are verified against first-party docs at authoring time. | Non-Anthropic entries are flagged `pricingUnverified` in the catalog and must be confirmed against each provider's pricing page before production use. |
| **Policy misconfiguration silently drops all candidates.** | `route()` throws a typed `NoEligibleModelError` carrying every rejection reason, so the misconfiguration is immediately legible. |

## 10. Open questions / future work

- **Adaptive weights.** Feeding observed latency and error rates back into the
  latency/health dimensions is deliberately out of scope. The `HealthProvider`
  interface is the seam where that would attach.
- **Per-tenant policy resolution.** The library accepts one policy per router
  instance. Multi-tenant policy layering is left to the caller (construct a
  router per tenant, or overlay before construction).
- **Token estimation accuracy.** The heuristic estimator is deliberately crude.
  Callers with access to a real tokenizer should pass `estimatedInputTokens`.
- **Streaming/execution surface.** If Code Studio later wants the router to own
  provider calls, the `InvokeFn` seam is where adapters would plug in.
