// Retry / backoff policy — extracted from api-client.ts so the client focuses
// on request orchestration. Pure functions: no I/O, fully unit-testable.

/**
 * Parses the `Retry-After` response header (RFC 9110 §10.2.3).
 * Exported for unit tests and backward compatibility.
 */
export function parseRetryAfterMs(value: string | null | undefined): number | null {
    if (!value) return null;
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
        return Number(trimmed) * 1000;
    }
    if (/^[+-]?\d*\.?\d+$/.test(trimmed)) {
        return null;
    }
    const date = Date.parse(trimmed);
    if (!Number.isNaN(date)) {
        return Math.max(0, date - Date.now());
    }
    return null;
}

/**
 * Extract Retry-After from an OpenAI error's response headers.
 */
export function extractRetryAfterFromError(err: unknown): number | null {
    const apiErr = err as { response?: { headers?: Headers } } | null;
    const value = apiErr?.response?.headers?.get('retry-after');
    return parseRetryAfterMs(value);
}

export interface BackoffOptions {
    attempt: number;
    retryAfterMs?: number | undefined;
    baseDelayMs: number;
    maxDelayMs: number;
    random?: () => number;
}

export function computeBackoffDelayMs(options: BackoffOptions): number {
    if (options.retryAfterMs !== undefined) {
        return Math.min(options.retryAfterMs, options.maxDelayMs * 4);
    }
    const exponential = Math.min(
        options.baseDelayMs * 2 ** (options.attempt - 1),
        options.maxDelayMs,
    );
    const random = options.random ?? Math.random;
    const jitter = exponential * (0.75 + random() * 0.5);
    return Math.round(Math.min(jitter, options.maxDelayMs));
}
