import * as assert from 'assert';
import OpenAI from 'openai';
import type * as vscode from 'vscode';
import { KimiApiClient, wrapAsyncIterableWithCleanup, type RetryInfo } from '../api-client';
import type { KimiRequest } from '../types';

suite('API client stream lifecycle', () => {
	test('cleans up after a stream is fully consumed', async () => {
		let cleanupCount = 0;
		const source = {
			async *[Symbol.asyncIterator](): AsyncIterator<number> {
				yield 1;
				yield 2;
			},
		};

		const values: number[] = [];
		for await (const value of wrapAsyncIterableWithCleanup(source, () => cleanupCount++)) {
			values.push(value);
		}

		assert.deepStrictEqual(values, [1, 2]);
		assert.strictEqual(cleanupCount, 1);
	});

	test('cleans up when the consumer stops early', async () => {
		let cleanupCount = 0;
		const source = {
			async *[Symbol.asyncIterator](): AsyncIterator<number> {
				yield 1;
				yield 2;
			},
		};

		const iterator = wrapAsyncIterableWithCleanup(source, () => cleanupCount++)[
			Symbol.asyncIterator
		]();
		await iterator.next();
		await iterator.return?.();

		assert.strictEqual(cleanupCount, 1);
	});
});

suite('retry progress reporting', () => {
	const noopToken = {
		isCancellationRequested: false,
		onCancellationRequested: () => ({ dispose: () => {} }),
	} as unknown as vscode.CancellationToken;

	const emptyRequest = { model: 'kimi-k3', messages: [] } as unknown as KimiRequest;

	function stubCreate(client: KimiApiClient, create: (...args: unknown[]) => unknown): void {
		const openAiClient = (client as unknown as { client: OpenAI }).client;
		openAiClient.chat.completions.create = create as unknown as typeof openAiClient.chat.completions.create;
	}

	test('onRetry reports attempt N of M after a transient 429', async () => {
		const retries: RetryInfo[] = [];
		const client = new KimiApiClient('sk-test', 'https://api.kimi.com/coding/v1/chat/completions', {
			timeoutMs: 5000,
			maxRetries: 1,
			retryBaseDelayMs: 1,
			retryMaxDelayMs: 2,
			onRetry: (info) => retries.push(info),
		});

		const completed = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] };
		let callCount = 0;
		stubCreate(client, () => {
			callCount++;
			if (callCount === 1) {
				throw new OpenAI.APIError(429, { message: 'rate limited' }, 'rate limited', new Headers());
			}
			return {
				withResponse: async () => ({ data: completed, response: new Response(null, { headers: {} }) }),
			};
		});

		const result = await client.chat({ ...emptyRequest, stream: false }, noopToken);
		assert.strictEqual(result.isStream, false);
		assert.strictEqual(callCount, 2);
		assert.deepStrictEqual(retries, [
			{ attempt: 2, maxAttempts: 2, delayMs: retries[0].delayMs, reason: 'transient-error' },
		]);
		assert.ok(retries[0].delayMs > 0);
	});

	test('onRetry is not reported for quota-exhausted 429 (fail-fast)', async () => {
		const retries: RetryInfo[] = [];
		const client = new KimiApiClient('sk-test', 'https://api.kimi.com/coding/v1/chat/completions', {
			timeoutMs: 5000,
			maxRetries: 2,
			retryBaseDelayMs: 1,
			retryMaxDelayMs: 2,
			onRetry: (info) => retries.push(info),
		});

		stubCreate(client, () => {
			throw new OpenAI.APIError(
				429,
				{ error: { message: 'insufficient balance', type: 'exceeded_current_quota_error' } },
				'insufficient balance',
				new Headers(),
			);
		});

		await assert.rejects(() => client.chat({ ...emptyRequest, stream: false }, noopToken));
		assert.deepStrictEqual(retries, []);
	});

	test('aborts during the backoff wait instead of firing the retry attempt', async () => {
		// Mirrors kimi-code commit e6a302b31: abort must stay effective during
		// backoff waits — a retry attempt fired into a cancelled session would
		// waste a request and report a spurious error.
		let cancel: () => void = () => {};
		const token = {
			isCancellationRequested: false,
			onCancellationRequested: (listener: () => void) => {
				cancel = () => {
					token.isCancellationRequested = true;
					listener();
				};
				return { dispose: () => {} };
			},
		} as unknown as vscode.CancellationToken;

		const client = new KimiApiClient('sk-test', 'https://api.kimi.com/coding/v1/chat/completions', {
			timeoutMs: 5000,
			maxRetries: 3,
			retryBaseDelayMs: 60000,
			retryMaxDelayMs: 60000,
		});

		let callCount = 0;
		stubCreate(client, () => {
			callCount++;
			throw new OpenAI.APIError(429, { message: 'rate limited' }, 'rate limited', new Headers());
		});

		const chatPromise = client.chat({ ...emptyRequest, stream: false }, token);
		// Cancel while the client is inside the 60s backoff wait.
		setTimeout(cancel, 20);

		await assert.rejects(() => chatPromise, /cancelled|rate limited/i);
		assert.strictEqual(callCount, 1, 'no retry attempt must fire after cancellation');
	});

	test('aborts after the degraded-media backoff wait', async () => {
		let cancel: () => void = () => {};
		const token = {
			isCancellationRequested: false,
			onCancellationRequested: (listener: () => void) => {
				cancel = () => {
					token.isCancellationRequested = true;
					listener();
				};
				return { dispose: () => {} };
			},
		} as unknown as vscode.CancellationToken;

		const client = new KimiApiClient('sk-test', 'https://api.kimi.com/coding/v1/chat/completions', {
			timeoutMs: 5000,
			maxRetries: 3,
			retryBaseDelayMs: 60000,
			retryMaxDelayMs: 60000,
			onRequestTooLarge: (request) => request,
		});

		let callCount = 0;
		stubCreate(client, () => {
			callCount++;
			throw new OpenAI.APIError(413, { message: 'request too large' }, 'request too large', new Headers());
		});

		const chatPromise = client.chat({ ...emptyRequest, stream: false }, token);
		setTimeout(cancel, 20);

		await assert.rejects(() => chatPromise);
		assert.strictEqual(callCount, 1, 'no degraded retry must fire after cancellation');
	});
});
