// Error classification for the Kimi API — extracted from api-client.ts to keep
// the client focused on request/response orchestration. Each predicate is a
// small pure strategy that classifies one failure mode; the client composes
// them to map errors onto LanguageModelError / retry decisions.

import OpenAI from 'openai';
import { isQuotaExhaustedError } from './error-handlers';

export interface ParsedApiError { message: string; type?: string }

/**
 * Parse the `x-trace-id` header from response headers.
 * Kimi/KFC returns a trace ID for request diagnostics.
 */
export function parseTraceId(headers: Headers | undefined): string | null {
    if (!headers) return null;
    const value = headers.get('x-trace-id');
    return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Detect request aborts: VS Code cancellation or our own timeout abort the
 * fetch signal, and the OpenAI SDK wraps that in APIUserAbortError — an
 * APIError subclass with `status === undefined` and a message containing
 * "aborted"/"AbortError". Plain DOMExceptions also have name AbortError.
 */
export function isAbortLikeError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    if (err.name === 'AbortError') return true;
    if (err instanceof OpenAI.APIError && typeof err.status !== 'number') {
        const msg = err.message.toLowerCase();
        return msg.includes('aborted') || msg.includes('abort');
    }
    return false;
}

/**
 * Classify an OpenAI SDK error as a quota/balance-exhausted 429 using the
 * shared predicate from error-handlers. The SDK hoists `error.type`/`error.code`
 * to the top level and keeps the inner error object on `.error`; serializing
 * the structured fields back to a body string lets `isQuotaExhaustedError`
 * apply both the structured and the wording paths (mirrors kimi-code kosong
 * commit cdbd33c13).
 */
export function isQuotaExhaustedApiError(err: InstanceType<typeof OpenAI.APIError>): boolean {
    if (err.status !== 429) return false;
    const record = err as unknown as Record<string, unknown>;
    const pieces: string[] = [];
    const code = record['code'];
    if (typeof code === 'string') pieces.push(JSON.stringify({ code }));
    const type = record['type'];
    if (typeof type === 'string') pieces.push(JSON.stringify({ type }));
    const inner = record['error'];
    if (typeof inner === 'object' && inner !== null) {
        try { pieces.push(JSON.stringify(inner)); } catch { /* ignore */ }
    }
    const message = typeof record['message'] === 'string' ? record['message'] : '';
    pieces.push(message);
    const body = pieces.join(' ');
    return isQuotaExhaustedError(429, body);
}

/**
 * Try to parse the structured Kimi API error from an OpenAI SDK error.
 * Returns null when the body is not valid JSON or missing error.message.
 */
export function parseApiErrorJson(err: unknown): ParsedApiError | null {
    if (!(err instanceof OpenAI.APIError)) return null;
    const apiErr: { message?: string } = err;
    try {
        const body = apiErr.message ?? '';
        const parsed = JSON.parse(body) as { error?: { message?: string; type?: string } };
        if (parsed.error?.message) {
            return { message: parsed.error.message.trim(), type: parsed.error.type };
        }
    } catch { /* not JSON */ }
    return null;
}

/**
 * Check whether an error is a context-length overflow from the API
 * (HTTP 400 with context_length_exceeded / token limit markers).
 */
export function isOpenAIContextOverflow(err: unknown): boolean {
    if (!(err instanceof OpenAI.APIError)) return false;
    if (err.status !== 400) return false;
    const body = (err as { message?: string }).message ?? '';
    return (
        body.includes('context_length_exceeded') ||
        body.includes('token limit') ||
        body.includes('context length') ||
        body.includes('maximum context')
    );
}

/**
 * Detects "request body too large" rejections: the dedicated HTTP 413, or a
 * 400 whose message reports an oversized request body (some gateways fold 413
 * into 400). Mirrors kimi-code's request-body-too-large error classification.
 */
export function isRequestTooLargeError(err: unknown): boolean {
    if (!(err instanceof OpenAI.APIError)) return false;
    if (err.status === 413) return true;
    if (err.status !== 400) return false;
    const body = ((err as { message?: string }).message ?? '').toLowerCase();
    return (
        body.includes('request entity too large') ||
        body.includes('request too large') ||
        body.includes('body too large') ||
        body.includes('payload too large') ||
        body.includes('exceeds the maximum allowed size')
    );
}
