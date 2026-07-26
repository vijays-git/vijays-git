import type { AttemptRecord } from './resilience/types.js';
import type { Rejection, RoutingRequest } from './types.js';

/** Base class for every error this library throws. */
export class RouterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * No model survived hard-constraint filtering. Carries every rejection so a
 * misconfigured policy is immediately legible.
 */
export class NoEligibleModelError extends RouterError {
  readonly rejected: readonly Rejection[];
  readonly request: RoutingRequest;

  constructor(request: RoutingRequest, rejected: readonly Rejection[]) {
    const summary = summarizeRejections(rejected);
    super(
      `No eligible model for task "${request.taskType}". ` +
        `${rejected.length} candidate(s) rejected: ${summary}`,
    );
    this.rejected = rejected;
    this.request = request;
  }
}

/** A policy or catalog overlay failed schema validation. */
export class PolicyValidationError extends RouterError {
  readonly issues: readonly string[];

  constructor(source: string, issues: readonly string[]) {
    super(`Invalid policy configuration from ${source}:\n  - ${issues.join('\n  - ')}`);
    this.issues = issues;
  }
}

/** Every candidate in the failover chain was exhausted without success. */
export class AllCandidatesFailedError extends RouterError {
  readonly attempts: readonly AttemptRecord[];
  readonly lastError: unknown;

  constructor(attempts: readonly AttemptRecord[], lastError: unknown) {
    const tried = [...new Set(attempts.map((a) => a.modelId))].join(', ');
    super(
      `All ${attempts.length} attempt(s) across candidate(s) [${tried}] failed. ` +
        `Last error: ${describeError(lastError)}`,
    );
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

/** The caller pinned a model that is not present in the catalog. */
export class UnknownModelError extends RouterError {
  constructor(modelId: string) {
    super(`Model "${modelId}" is not present in the catalog.`);
  }
}

function summarizeRejections(rejected: readonly Rejection[]): string {
  const counts = new Map<string, number>();
  for (const r of rejected) counts.set(r.reason, (counts.get(r.reason) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([reason, n]) => `${reason} (${n})`)
    .join(', ');
}

export function describeError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}
