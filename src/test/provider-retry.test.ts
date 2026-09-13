import * as assert from 'assert';
import { parseRetryAfterMs as parseRetryAfterHeader, computeBackoffDelayMs } from '../retry-policy';
import { isQuotaExhaustedError, createErrorChain, extractInStreamError } from '../error-handlers';

suite('retry helpers', () => {
    suite('parseRetryAfterHeader', () => {
        test('parses delta-seconds', () => {
            assert.strictEqual(parseRetryAfterHeader('5'), 5000);
            assert.strictEqual(parseRetryAfterHeader(' 12 '), 12000);
            assert.strictEqual(parseRetryAfterHeader('0'), 0);
        });

        test('parses an HTTP-date', () => {
            const future = new Date(Date.now() + 3000).toUTCString();
            const parsed = parseRetryAfterHeader(future);
            assert.ok(parsed !== null);
            if (parsed !== null) {
                assert.ok(parsed >= 0 && parsed <= 3000);
            }
        });

        test('clamps a past HTTP-date to zero', () => {
            const past = new Date(Date.now() - 60000).toUTCString();
            assert.strictEqual(parseRetryAfterHeader(past), 0);
        });

        test('returns null for absent or invalid values', () => {
            assert.strictEqual(parseRetryAfterHeader(null), null);
            assert.strictEqual(parseRetryAfterHeader(undefined), null);
            assert.strictEqual(parseRetryAfterHeader(''), null);
            assert.strictEqual(parseRetryAfterHeader('not-a-date'), null);
            assert.strictEqual(parseRetryAfterHeader('-3'), null);
        });
    });

    suite('computeBackoffDelayMs', () => {
        test('Retry-After wins over backoff', () => {
            const delay = computeBackoffDelayMs({
                attempt: 3,
                retryAfterMs: 10000,
                baseDelayMs: 2000,
                maxDelayMs: 60000,
            });
            assert.strictEqual(delay, 10000);
        });

        test('Retry-After is capped at 4x maxDelayMs', () => {
            const delay = computeBackoffDelayMs({
                attempt: 1,
                retryAfterMs: 10 * 60 * 1000,
                baseDelayMs: 2000,
                maxDelayMs: 60000,
            });
            assert.strictEqual(delay, 240000);
        });

        test('exponential backoff doubles per attempt (no jitter)', () => {
            const opts = { baseDelayMs: 2000, maxDelayMs: 60000, random: () => 0.5 };
            assert.strictEqual(computeBackoffDelayMs({ attempt: 1, ...opts }), 2000);
            assert.strictEqual(computeBackoffDelayMs({ attempt: 2, ...opts }), 4000);
            assert.strictEqual(computeBackoffDelayMs({ attempt: 3, ...opts }), 8000);
        });

        test('backoff is capped at maxDelayMs', () => {
            const delay = computeBackoffDelayMs({
                attempt: 10,
                baseDelayMs: 2000,
                maxDelayMs: 60000,
                random: () => 0.5,
            });
            assert.strictEqual(delay, 60000);
        });

        test('jitter stays within ±25% of the exponential value', () => {
            for (const rnd of [0, 0.999]) {
                const delay = computeBackoffDelayMs({
                    attempt: 2,
                    baseDelayMs: 2000,
                    maxDelayMs: 60000,
                    random: () => rnd,
                });
                assert.ok(delay >= 4000 * 0.75 - 1, `lower bound: ${delay}`);
                assert.ok(delay <= 4000 * 1.25 + 1, `upper bound: ${delay}`);
            }
        });
    });
});

suite('quota-exhausted 429 classification', () => {
    test('detects Moonshot exceeded_current_quota_error in error.type', () => {
        const body = JSON.stringify({
            error: { message: 'You exceeded your current quota', type: 'exceeded_current_quota_error' },
        });
        assert.strictEqual(isQuotaExhaustedError(429, body), true);
    });

    test('detects OpenAI insufficient_quota in error.code', () => {
        const body = JSON.stringify({
            error: { message: 'You exceeded your current quota', code: 'insufficient_quota', type: 'insufficient_quota' },
        });
        assert.strictEqual(isQuotaExhaustedError(429, body), true);
    });

    test('detects billing wording in a non-JSON body', () => {
        assert.strictEqual(
            isQuotaExhaustedError(429, 'You exceeded your current token quota: please check your account balance'),
            true,
        );
        assert.strictEqual(
            isQuotaExhaustedError(429, 'Your account is suspended due to insufficient balance, please recharge your account'),
            true,
        );
    });

    test('does not match transient rate-limit wording', () => {
        assert.strictEqual(isQuotaExhaustedError(429, 'rate limit reached: token quota per minute exceeded'), false);
        assert.strictEqual(isQuotaExhaustedError(429, 'too many requests, slow down'), false);
        assert.strictEqual(
            isQuotaExhaustedError(429, JSON.stringify({ error: { message: 'too many requests', type: 'rate_limit_exceeded' } })),
            false,
        );
    });

    test('ignores non-429 statuses', () => {
        const body = JSON.stringify({
            error: { message: 'quota', type: 'exceeded_current_quota_error' },
        });
        assert.strictEqual(isQuotaExhaustedError(400, body), false);
        assert.strictEqual(isQuotaExhaustedError(500, body), false);
    });

    test('error chain maps quota-429 to the top-up message', () => {
        const chain = createErrorChain();
        const body = JSON.stringify({
            error: { message: 'You exceeded your current quota', type: 'exceeded_current_quota_error' },
        });
        const err = chain.handle(429, body);
        assert.ok(err);
        assert.ok(err!.message.includes('quota or balance is exhausted'));
    });

    test('error chain keeps generic rate-limit message for transient 429', () => {
        const chain = createErrorChain();
        const err = chain.handle(429, JSON.stringify({ error: { message: 'too many requests', type: 'rate_limit_exceeded' } }));
        assert.ok(err);
        assert.ok(!err!.message.includes('quota or balance is exhausted'));
        assert.ok(err!.message.includes('HTTP 429'));
    });
});

suite('in-stream error frames', () => {
    test('reads a structured error object', () => {
        const err = extractInStreamError({
            error: { message: 'upstream reset', code: 'server_error', type: 'internal' },
        });
        assert.ok(err);
        assert.strictEqual(err!.message, 'upstream reset');
        assert.strictEqual(err!.quotaExhausted, false);
    });

    test('flags quota exhaustion without an HTTP status', () => {
        assert.strictEqual(
            extractInStreamError({ error: { type: 'exceeded_current_quota_error' } })!.quotaExhausted,
            true,
        );
        assert.strictEqual(
            extractInStreamError({
                error: { message: 'You exceeded your current token quota: please check your account balance' },
            })!.quotaExhausted,
            true,
        );
        assert.strictEqual(
            extractInStreamError({ error: { message: 'slow down' } })!.quotaExhausted,
            false,
        );
    });

    test('accepts a flattened error string', () => {
        const err = extractInStreamError({ error: '  plain failure  ' });
        assert.strictEqual(err!.message, 'plain failure');
    });

    test('falls back to the code when no message is present', () => {
        assert.strictEqual(extractInStreamError({ error: { code: 'server_error' } })!.message, 'server_error');
        assert.strictEqual(extractInStreamError({ error: {} })!.message, 'unspecified error');
    });

    test('ignores chunks without an error field', () => {
        assert.strictEqual(extractInStreamError({ choices: [{ delta: { content: 'hi' } }] }), undefined);
        assert.strictEqual(extractInStreamError({ error: null }), undefined);
        assert.strictEqual(extractInStreamError({ error: 42 }), undefined);
        assert.strictEqual(extractInStreamError(null), undefined);
    });
});
