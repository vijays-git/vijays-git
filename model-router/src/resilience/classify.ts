import type { FailureClassification } from './types.js';

/**
 * Classify an error thrown by a caller-supplied `InvokeFn`.
 *
 * The router does not import provider SDKs, so classification is structural: it
 * reads whatever status/code/header information the thrown object happens to
 * expose. Every major provider SDK surfaces at least one of these shapes:
 *
 *  - `err.status` / `err.statusCode` / `err.response.status` — HTTP status
 *  - `err.code` — Node system error codes (`ECONNRESET`, `ETIMEDOUT`, ...)
 *  - `err.headers['retry-after']` / `err.response.headers` — server-advised wait
 *  - `err.name === 'AbortError'` — client-side cancellation or timeout
 *
 * Pass a custom `classifyError` to `executeWithFailover` when you want to key
 * off provider-specific error types instead.
 */
export function classifyError(error: unknown): FailureClassification {
  const status = extractStatus(error);
  const retryAfterMs = extractRetryAfterMs(error);
  const code = extractCode(error);
  const name = error instanceof Error ? error.name : '';

  // Client-side abort/timeout — worth retrying, and not the provider's fault
  // in a way that should trip its breaker on its own.
  if (name === 'AbortError' || name === 'TimeoutError' || code === 'ETIMEDOUT') {
    return {
      action: 'retry-same-model',
      kind: 'timeout',
      status,
      retryAfterMs,
      countsAgainstHealth: true,
    };
  }

  if (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'EPIPE' ||
    code === 'UND_ERR_SOCKET'
  ) {
    return {
      action: 'retry-same-model',
      kind: 'network',
      status,
      retryAfterMs,
      countsAgainstHealth: true,
    };
  }

  if (status === 429) {
    return {
      action: 'retry-same-model',
      kind: 'rate-limited',
      status,
      retryAfterMs,
      countsAgainstHealth: true,
    };
  }

  // Anthropic returns 529 for "overloaded"; treat it like a 503.
  if (status === 529 || status === 503) {
    return {
      action: 'retry-same-model',
      kind: 'overloaded',
      status,
      retryAfterMs,
      countsAgainstHealth: true,
    };
  }

  if (status != null && status >= 500) {
    return {
      action: 'retry-same-model',
      kind: 'server-error',
      status,
      retryAfterMs,
      countsAgainstHealth: true,
    };
  }

  if (status === 408 || status === 409) {
    return {
      action: 'retry-same-model',
      kind: 'timeout',
      status,
      retryAfterMs,
      countsAgainstHealth: true,
    };
  }

  // Credentials or entitlements for THIS provider are wrong. Retrying the same
  // model cannot help, but another provider may well work — so fail over
  // without counting it as the provider being unhealthy.
  if (status === 401 || status === 403) {
    return {
      action: 'try-next-model',
      kind: 'auth',
      status,
      countsAgainstHealth: false,
    };
  }

  // The model is unavailable to us (wrong deployment name, region, entitlement).
  if (status === 404) {
    return {
      action: 'try-next-model',
      kind: 'model-not-found',
      status,
      countsAgainstHealth: false,
    };
  }

  // Prompt too long for this model — a larger-context candidate may fit.
  if (status === 413 || isContextLengthError(error)) {
    return {
      action: 'try-next-model',
      kind: 'context-length',
      status,
      countsAgainstHealth: false,
    };
  }

  if (isContentFilterError(error)) {
    return {
      action: 'try-next-model',
      kind: 'content-filter',
      status,
      countsAgainstHealth: false,
    };
  }

  // Any other 4xx is our bug — the same malformed request will fail identically
  // everywhere, so stop rather than burning the whole failover chain on it.
  if (status != null && status >= 400 && status < 500) {
    return {
      action: 'fatal',
      kind: 'invalid-request',
      status,
      countsAgainstHealth: false,
    };
  }

  // Unrecognized. Try the next model rather than the same one — a repeat of an
  // error we cannot classify is unlikely to resolve itself.
  return {
    action: 'try-next-model',
    kind: 'unknown',
    status,
    countsAgainstHealth: true,
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractStatus(error: unknown): number | undefined {
  const err = record(error);
  if (!err) return undefined;

  for (const key of ['status', 'statusCode', 'httpStatus']) {
    const value = err[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }

  const response = record(err.response);
  if (response) {
    const value = response.status ?? response.statusCode;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }

  return undefined;
}

function extractCode(error: unknown): string | undefined {
  const err = record(error);
  const code = err?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Read a server-advised retry delay. `Retry-After` may be seconds or an HTTP
 * date; both are handled. Providers also commonly expose an
 * `x-ratelimit-reset-*` hint in seconds.
 */
function extractRetryAfterMs(error: unknown): number | undefined {
  const err = record(error);
  if (!err) return undefined;

  const headers = normalizeHeaders(err.headers) ?? normalizeHeaders(record(err.response)?.headers);
  if (!headers) return undefined;

  const retryAfter = headers['retry-after'];
  if (retryAfter != null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) {
      // Relative to now; the executor clamps this against maxDelayMs anyway.
      return Math.max(0, date - Date.now());
    }
  }

  for (const key of ['retry-after-ms', 'x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens']) {
    const raw = headers[key];
    if (raw == null) continue;
    const value = Number(String(raw).replace(/s$/, ''));
    if (!Number.isFinite(value) || value < 0) continue;
    return key === 'retry-after-ms' ? Math.round(value) : Math.round(value * 1000);
  }

  return undefined;
}

function normalizeHeaders(value: unknown): Record<string, string> | undefined {
  if (value == null) return undefined;

  // Fetch-style Headers object.
  if (typeof value === 'object' && typeof (value as Headers).get === 'function') {
    const headers = value as Headers;
    const out: Record<string, string> = {};
    for (const key of [
      'retry-after',
      'retry-after-ms',
      'x-ratelimit-reset-requests',
      'x-ratelimit-reset-tokens',
    ]) {
      const found = headers.get(key);
      if (found != null) out[key] = found;
    }
    return out;
  }

  const plain = record(value);
  if (!plain) return undefined;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(plain)) {
    if (val == null) continue;
    out[key.toLowerCase()] = String(Array.isArray(val) ? val[0] : val);
  }
  return out;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message.toLowerCase();
  const err = record(error);
  const message = err?.message;
  return typeof message === 'string' ? message.toLowerCase() : '';
}

function isContextLengthError(error: unknown): boolean {
  const err = record(error);
  const type = typeof err?.type === 'string' ? err.type : '';
  if (type === 'context_length_exceeded') return true;

  const message = messageOf(error);
  return (
    message.includes('context length') ||
    message.includes('context_length') ||
    message.includes('maximum context') ||
    message.includes('prompt is too long') ||
    message.includes('too many tokens')
  );
}

function isContentFilterError(error: unknown): boolean {
  const err = record(error);
  const code = typeof err?.code === 'string' ? err.code : '';
  if (code === 'content_filter' || code === 'content_policy_violation') return true;

  const message = messageOf(error);
  return message.includes('content filter') || message.includes('content policy');
}
