import * as assert from 'assert';
import { SessionContextTracker, estimateRequestBodyBytes, measureKimiRequestBodyBytes, formatBytes, DEFAULT_MAX_BODY_BYTES } from '../context-tracker';

suite('SessionContextTracker', () => {
	test('estimates text message tokens', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 1000,
			warningThreshold: 0.8,
			errorThreshold: 0.95,
		});
		const estimate = tracker.estimate([{ role: 'user', content: 'hello world' }]);
		assert.strictEqual(estimate.tokens, Math.ceil('hello world'.length / 3.5) + 4);
		assert.strictEqual(estimate.limit, 1000);
		assert.strictEqual(estimate.status, 'ok');
	});

	test('warns when crossing warning threshold', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 1000,
			warningThreshold: 0.8,
			errorThreshold: 0.95,
		});
		const longText = 'a'.repeat(820 * 4); // ~937 tokens
		const estimate = tracker.estimate([{ role: 'user', content: longText }]);
		assert.ok(estimate.ratio >= 0.8);
		assert.strictEqual(estimate.status, 'warning');
	});

	test('exceeds when over limit', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 100,
			warningThreshold: 0.8,
			errorThreshold: 0.95,
		});
		const estimate = tracker.estimate([{ role: 'user', content: 'a'.repeat(500) }]);
		assert.strictEqual(estimate.status, 'exceeded');
		assert.throws(() => tracker.check([{ role: 'user', content: 'a'.repeat(500) }]));
	});

	test('estimate counts top-level tool schemas (full-request basis)', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 100000,
			warningThreshold: 0.8,
			errorThreshold: 0.95,
		});
		const messages = [{ role: 'user' as const, content: 'hello' }];
		const tools = [
			{
				type: 'function' as const,
				function: {
					name: 'run_tests',
					description: 'Runs the workspace test suite and reports failures',
					parameters: { type: 'object', properties: { filter: { type: 'string' } } },
				},
			},
		];
		const withoutTools = tracker.estimate(messages);
		const withTools = tracker.estimate(messages, tools);
		assert.ok(withTools.tokens > withoutTools.tokens, 'tool schemas must add tokens');
		assert.ok(withTools.bodyBytes > withoutTools.bodyBytes, 'tool schemas must add body bytes');
		const expectedToolTokens = Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(tools), 'utf8') / 3.5));
		assert.strictEqual(withTools.tokens - withoutTools.tokens, expectedToolTokens);
	});

	test('check() accounts for tool schemas when enforcing limits', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 1000,
			warningThreshold: 0.8,
			errorThreshold: 0.95,
		});
		// Messages alone are tiny; a huge tool schema pushes the estimate over.
		const messages = [{ role: 'user' as const, content: 'hi' }];
		const tools = [
			{
				type: 'function' as const,
				function: {
					name: 'big',
					description: 'x'.repeat(4000),
					parameters: { type: 'object', properties: {} },
				},
			},
		];
		const withTools = tracker.estimate(messages, tools);
		assert.ok(withTools.status === 'exceeded' || withTools.status === 'critical' || withTools.status === 'warning');
		assert.throws(() => tracker.check(messages, tools));
	});

	test('uses singleRequestLimit when set', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 1000000,
			singleRequestLimit: 262144,
			warningThreshold: 0.8,
			errorThreshold: 0.95,
		});
		assert.strictEqual(tracker.getEffectiveLimit(), 262144);
	});

	test('uses higher tier context for Allegretto+ plan', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 262144,
			singleRequestLimit: 262144,
			multiTierContext: { default: 262144, allegretto: 1048576 },
			warningThreshold: 0.8,
			errorThreshold: 0.95,
			plan: 'allegretto',
		});
		assert.strictEqual(tracker.getEffectiveLimit(), 1048576);
	});

	test('server context length wins over the manual plan hint', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 262144,
			singleRequestLimit: 262144,
			multiTierContext: { default: 262144, allegretto: 1048576 },
			serverContextLength: 1048576,
			warningThreshold: 0.8,
			errorThreshold: 0.95,
			// No plan hint — the server value alone must unlock the full window.
		});
		assert.strictEqual(tracker.getEffectiveLimit(), 1048576);
	});

	test('server context length also wins over a lower plan hint', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 262144,
			singleRequestLimit: 262144,
			multiTierContext: { default: 262144, allegretto: 1048576 },
			serverContextLength: 262144,
			warningThreshold: 0.8,
			errorThreshold: 0.95,
			plan: 'allegretto', // stale hint after a downgrade
		});
		assert.strictEqual(tracker.getEffectiveLimit(), 262144);
	});

	test('per-request cap follows the 1M session window', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 1048576,
			singleRequestLimit: 1048576,
			serverContextLength: 1048576,
			warningThreshold: 0.8,
			errorThreshold: 0.95,
		});
		assert.strictEqual(tracker.getEffectiveLimit(), 1048576);
		assert.strictEqual(tracker.getRequestLimit(), 1048576);
	});

	test('per-request cap shrinks with a smaller server window', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 131072,
			singleRequestLimit: 262144,
			serverContextLength: 131072,
			warningThreshold: 0.8,
			errorThreshold: 0.95,
		});
		assert.strictEqual(tracker.getRequestLimit(), 131072);
	});

	test('check() rejects a request above the per-request cap on a 1M plan', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 1048576,
			singleRequestLimit: 1000,
			serverContextLength: 1048576,
			warningThreshold: 0.8,
			errorThreshold: 0.95,
		});
		// ~1429 tokens: inside the 1M session window but above the request cap.
		const messages = [{ role: 'user' as const, content: 'a'.repeat(5000) }];
		const estimate = tracker.estimate(messages);
		assert.strictEqual(estimate.status, 'ok');
		assert.throws(
			() => tracker.check(messages),
			(err: Error) => err.message.includes('per-request limit'),
		);
	});

	test('conservative estimate for image parts', () => {
		const tracker = new SessionContextTracker({
			maxInputTokens: 10000,
			warningThreshold: 0.8,
			errorThreshold: 0.95,
		});
		const estimate = tracker.estimate([
			{
				role: 'user',
				content: [
					{ type: 'text', text: 'What is this?' },
					{ type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
				],
			},
		]);
		assert.ok(estimate.tokens >= 1024 + 4 + 4);
	});

	suite('request body byte limit (100 MiB API cap)', () => {
		test('estimateRequestBodyBytes counts UTF-8 bytes, not characters', () => {
			// '你' is 1 char but 3 bytes in UTF-8 — the API cap is on bytes.
			const ascii = estimateRequestBodyBytes([{ role: 'user', content: 'a'.repeat(100) }]);
			const cjk = estimateRequestBodyBytes([{ role: 'user', content: '你'.repeat(100) }]);
			assert.ok(cjk > ascii, `CJK (${cjk}) should weigh more than ASCII (${ascii})`);
			assert.strictEqual(cjk - ascii, 200);
		});

		test('the cap is the live-probed 100 MiB transport limit', () => {
			// POST /coding/v1/chat/completions: 104,857,600 bytes → 200,
			// 104,857,601 bytes → 413.
			assert.strictEqual(DEFAULT_MAX_BODY_BYTES, 100 * 1024 * 1024);
		});

		test('an 8 MiB body passes the guard while tokens fit', () => {
			// The API answers 200 for this body, so the old 2 MiB guard was
			// refusing requests the API accepts.
			const tracker = new SessionContextTracker({
				maxInputTokens: 10_485_760,
				warningThreshold: 0.8,
				errorThreshold: 0.95,
			});
			const big = 'a'.repeat(8 * 1024 * 1024);
			const estimate = tracker.estimate([{ role: 'user', content: big }]);
			assert.ok(estimate.bodyBytes >= 8 * 1024 * 1024, `bodyBytes=${estimate.bodyBytes}`);
			assert.ok(estimate.bodyBytes < DEFAULT_MAX_BODY_BYTES);
			assert.strictEqual(estimate.status, 'ok');
			tracker.check([{ role: 'user', content: big }]);
		});

		test('byte limit is overridable and blocks oversized bodies', () => {
			const tracker = new SessionContextTracker({
				maxInputTokens: 1048576,
				warningThreshold: 0.8,
				errorThreshold: 0.95,
				maxBodyBytes: 1024,
			});
			const big = 'a'.repeat(2000);
			const estimate = tracker.estimate([{ role: 'user', content: big }]);
			assert.strictEqual(estimate.status, 'exceeded');
			assert.throws(
				() => tracker.check([{ role: 'user', content: big }]),
				(err: Error) => err.message.includes('request-size limit'),
			);
		});

		test('estimate includes bodyBytes and byteRatio', () => {
			const tracker = new SessionContextTracker({
				maxInputTokens: 1048576,
				warningThreshold: 0.8,
				errorThreshold: 0.95,
			});

			const estimate = tracker.estimate([{ role: 'user', content: 'hello' }]);
			assert.ok(estimate.bodyBytes > 0);
			assert.ok(estimate.byteRatio >= 0 && estimate.byteRatio <= 1);
			assert.strictEqual(estimate.status, 'ok');
		});

		test('exact request measurement includes tool schemas', () => {
			const withoutTools = measureKimiRequestBodyBytes({
				model: 'k3',
				messages: [{ role: 'user', content: 'hello' }],
				stream: true,
			});
			const withTools = measureKimiRequestBodyBytes({
				model: 'k3',
				messages: [{ role: 'user', content: 'hello' }],
				stream: true,
				tools: [{
					type: 'function',
					function: {
						name: 'large',
						description: 'x'.repeat(10_000),
						parameters: { type: 'object' },
					},
				}],
			});

			assert.ok(withTools > withoutTools + 9_000);
		});

		test('formatBytes renders KiB/MiB', () => {
			assert.strictEqual(formatBytes(500), '500 B');
			assert.strictEqual(formatBytes(2048), '2.0 KiB');
			assert.strictEqual(formatBytes(2 * 1024 * 1024), '2.00 MiB');
		});
	});
});
