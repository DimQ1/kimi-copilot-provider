import * as assert from 'assert';
import * as vscode from 'vscode';
import { UsageTracker, hasUsage, type UsageStats } from '../usage';
import type { KimiManagedUsage } from '../types';

class FakeMemento implements vscode.Memento {
	private readonly storage = new Map<string, unknown>();

	get<T>(key: string): T | undefined;
	get<T>(key: string, defaultValue: T): T;
	get<T>(key: string, defaultValue?: T): T | undefined {
		return this.storage.has(key) ? (this.storage.get(key) as T) : defaultValue;
	}

	async update(key: string, value: unknown): Promise<void> {
		this.storage.set(key, value);
	}

	keys(): readonly string[] {
		return Array.from(this.storage.keys());
	}
}

suite('UsageTracker', () => {
	let memento: FakeMemento;

	setup(() => {
		memento = new FakeMemento();
	});

	test('starts empty', () => {
		const tracker = new UsageTracker(memento);
		const stats = tracker.getStats();
		assert.strictEqual(stats.requestCount, 0);
		assert.strictEqual(stats.promptTokens, 0);
		assert.strictEqual(stats.completionTokens, 0);
		assert.strictEqual(stats.totalTokens, 0);
		assert.strictEqual(stats.cachedTokens, 0);
	});

	test('recordUsage aggregates tokens', () => {
		const tracker = new UsageTracker(memento);
		tracker.recordUsage({ prompt_tokens: 10, completion_tokens: 20, total_tokens: 30, cached_tokens: 5 });
		tracker.recordUsage({ prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 });

		const stats = tracker.getStats();
		assert.strictEqual(stats.requestCount, 2);
		assert.strictEqual(stats.promptTokens, 15);
		assert.strictEqual(stats.completionTokens, 25);
		assert.strictEqual(stats.totalTokens, 40);
		assert.strictEqual(stats.cachedTokens, 5);
	});

	test('recordUsage computes total_tokens when omitted', () => {
		const tracker = new UsageTracker(memento);
		tracker.recordUsage({ prompt_tokens: 7, completion_tokens: 3 });

		const stats = tracker.getStats();
		assert.strictEqual(stats.totalTokens, 10);
	});

	test('reset clears statistics', () => {
		const tracker = new UsageTracker(memento);
		tracker.recordUsage({ prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 });
		tracker.reset();

		const stats = tracker.getStats();
		assert.strictEqual(stats.requestCount, 0);
		assert.strictEqual(stats.totalTokens, 0);
	});

	test('persists statistics to memento', async () => {
		const tracker = new UsageTracker(memento);
		tracker.recordUsage({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
		// wait for async save
		await new Promise((resolve) => setTimeout(resolve, 10));

		const saved = memento.get<UsageStats>('kimiCopilot.usageStats');
		assert.ok(saved);
		assert.strictEqual(saved!.requestCount, 1);
		assert.strictEqual(saved!.totalTokens, 3);
	});

	test('fires onDidChange when recording usage', () => {
		const tracker = new UsageTracker(memento);
		let fired = false;
		const disposable = tracker.onDidChange(() => {
			fired = true;
		});

		tracker.recordUsage({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });
		assert.strictEqual(fired, true);
		disposable.dispose();
	});

	test('fires onDidChange when resetting', () => {
		const tracker = new UsageTracker(memento);
		let fired = false;
		const disposable = tracker.onDidChange(() => {
			fired = true;
		});

		tracker.reset();
		assert.strictEqual(fired, true);
		disposable.dispose();
	});

	test('getStatusBarText summarizes totals compactly', () => {
		const tracker = new UsageTracker(memento);
		tracker.recordUsage({ prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 });
		const text = tracker.getStatusBarText();
		assert.ok(text.includes('1.5k'));
		assert.ok(text.includes('1 req'));
	});

	test('setQuota updates status bar text and persists', async () => {
		const tracker = new UsageTracker(memento);
		tracker.setQuota({
			summary: { label: 'Weekly limit', used: 41, limit: 100, resetHint: 'resets in 6d' },
			limits: [],
			extraUsage: null,
		});
		await new Promise((resolve) => setTimeout(resolve, 10));

		assert.strictEqual(tracker.getStatusBarText(), '$(graph) 41% used (59 left)');
		const saved = memento.get<KimiManagedUsage>('kimiCopilot.lastQuota');
		assert.ok(saved);
		assert.strictEqual(saved!.summary?.used, 41);
	});

	test('getContextStats exposes the session estimate and clears on reset', () => {
		const tracker = new UsageTracker(memento);
		assert.strictEqual(tracker.getContextStats(), null);

		tracker.setContextStats({ tokens: 4096, limit: 1_048_576, ratio: 0.0039, status: 'ok' });
		assert.strictEqual(tracker.getContextStats()!.tokens, 4096);

		// The getter hands out a copy: callers must not mutate tracker state.
		const snapshot = tracker.getContextStats()!;
		snapshot.tokens = 99;
		assert.strictEqual(tracker.getContextStats()!.tokens, 4096);

		tracker.reset();
		assert.strictEqual(tracker.getContextStats(), null);
	});

	test('getStatusBarMarkdown builds the card with bars, sections and buttons', () => {
		const tracker = new UsageTracker(memento);
		tracker.recordUsage({ prompt_tokens: 10, completion_tokens: 20, total_tokens: 30, cached_tokens: 5 });
		tracker.setContextStats({ tokens: 4096, limit: 1_048_576, ratio: 0.0039, status: 'ok' });
		tracker.setQuota({
			summary: { label: 'Weekly limit', used: 41, limit: 100, resetHint: 'resets in 6d (Sep 21, 09:41)' },
			limits: [{ label: '5h limit', used: 3, limit: 100, resetHint: 'resets in 26m' }],
			extraUsage: null,
		});

		const markdown = tracker.getStatusBarMarkdown();
		// Quota blocks: label, bar, counts, reset hint.
		assert.ok(markdown.includes('**Kimi Code quota**'), markdown);
		assert.ok(markdown.includes('▰▰▰▰▱▱▱▱▱▱ 41% used'), markdown);
		assert.ok(markdown.includes('41 / 100 used · 59 left · resets in 6d (Sep 21, 09:41)'), markdown);
		assert.ok(markdown.includes('**5h limit**'), markdown);
		assert.ok(markdown.includes('resets in 26m'), markdown);
		// Session and totals.
		assert.ok(markdown.includes('**Session**'), markdown);
		assert.ok(markdown.includes('4,096 / 1,048,576 tokens'), markdown);
		assert.ok(markdown.includes('**Local stats**'), markdown);
		assert.ok(markdown.includes('1 requests'), markdown);
		// Banner line mirrors the quota notice Copilot shows.
		assert.ok(markdown.includes('Quota resets automatically — resets in 6d'), markdown);
		// Bottom row is the button strip: command links, one per action.
		assert.ok(markdown.includes('[Open details](command:kimi-copilot.showUsageStats)'), markdown);
		assert.ok(markdown.includes('[Refresh](command:kimi-copilot.refreshQuota)'), markdown);
		assert.ok(markdown.includes('[Kimi console](command:kimi-copilot.openKimiConsole)'), markdown);
	});

	test('getStatusBarMarkdown warns when a quota is nearly exhausted', () => {
		const tracker = new UsageTracker(memento);
		tracker.setQuota({
			summary: { label: 'Weekly limit', used: 95, limit: 100, resetHint: 'resets in 2d' },
			limits: [],
			extraUsage: null,
		});

		const markdown = tracker.getStatusBarMarkdown();
		assert.ok(markdown.includes('Weekly limit is at 95%'), markdown);
		assert.ok(markdown.includes('▰▰▰▰▰▰▰▰▰▰ 95% used'), markdown);
	});

	test('getStatusBarMarkdown says so when there is nothing to show yet', () => {
		const tracker = new UsageTracker(memento);
		const markdown = tracker.getStatusBarMarkdown();
		assert.ok(markdown.includes('Quota data is not loaded yet'), markdown);
		assert.ok(markdown.includes('No quota data yet'), markdown);
		assert.ok(markdown.includes('No estimate yet'), markdown);
		assert.ok(!markdown.includes('undefined'), markdown);
	});

	test('getHighestQuotaUsage returns the highest ratio', () => {
		const tracker = new UsageTracker(memento);
		tracker.setQuota({
			summary: { label: 'Weekly limit', used: 50, limit: 100 },
			limits: [
				{ label: 'Hourly limit', used: 90, limit: 100 },
			],
			extraUsage: null,
		});

		const highest = tracker.getHighestQuotaUsage();
		assert.ok(highest);
		assert.strictEqual(highest!.row.label, 'Hourly limit');
		assert.strictEqual(highest!.ratio, 0.9);
	});
});

suite('hasUsage', () => {
	test('returns true for non-empty usage', () => {
		assert.strictEqual(hasUsage({ prompt_tokens: 1 }), true);
		assert.strictEqual(hasUsage({ completion_tokens: 1 }), true);
		assert.strictEqual(hasUsage({ total_tokens: 1 }), true);
	});

	test('returns false for empty or missing usage', () => {
		assert.strictEqual(hasUsage(undefined), false);
		assert.strictEqual(hasUsage(null), false);
		assert.strictEqual(hasUsage({}), false);
		assert.strictEqual(hasUsage({ prompt_tokens: 0 }), false);
	});
});
