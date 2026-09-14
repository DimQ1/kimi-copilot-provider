import * as vscode from 'vscode';
import type { ContextStats, UsageTracker } from './usage';
import { showUsageDetailsPanel } from './usage-webview';

/** Actions offered by the usage picker. */
type UsageAction = 'details' | 'refresh' | 'console' | 'reset';

type UsagePickItem = vscode.QuickPickItem & { readonly action?: UsageAction };

function formatPercent(ratio: number): string {
	return `${Math.round(ratio * 100)}%`;
}

/**
 * One item per limit. The reset hint sits in `detail`, which renders on a line
 * of its own — that is the reason this is a picker and not a notification:
 * `showInformationMessage` collapses newlines, so a multi-line summary reached
 * the user as one unreadable paragraph (only copying it preserved the breaks).
 */
function quotaPickItem(label: string, used: number, limit: number, resetHint?: string): UsagePickItem {
	const remaining = Math.max(0, limit - used);
	return {
		label: `$(pulse) ${label} — ${formatPercent(limit > 0 ? used / limit : 0)}`,
		description: `${used.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')} used · ${remaining.toLocaleString('en-US')} left`,
		detail: resetHint,
	};
}

function statPickItem(label: string, value: number): UsagePickItem {
	return { label, description: value.toLocaleString('en-US') };
}

/** Advice that matches the status the context tracker reports for the session. */
const CONTEXT_HINTS: Partial<Record<ContextStats['status'], string>> = {
	warning: 'Approaching the context limit — consider starting a new chat',
	critical: 'Close to the context limit — start a new chat soon',
	exceeded: 'Over the context limit — the next request will be rejected',
};

/**
 * Session row, mirroring what Copilot's Session Info leads with: how much of
 * the context window this conversation is holding right now. It comes first
 * because it describes the *session*, while the quota rows below describe the
 * *plan*, and the local statistics describe the whole install.
 */
function contextPickItem(context: ContextStats | null): UsagePickItem {
	if (!context || context.limit <= 0) {
		return { label: '$(graph) Context window', description: 'No estimate yet — send a message' };
	}
	return {
		label: `$(graph) Context window — ${formatPercent(context.ratio)}`,
		description: `${context.tokens.toLocaleString('en-US')} / ${context.limit.toLocaleString('en-US')} tokens`,
		detail: CONTEXT_HINTS[context.status],
	};
}

export async function showUsageQuickPick(
	context: vscode.ExtensionContext,
	usageTracker: UsageTracker,
): Promise<void> {
	const quota = usageTracker.getQuota();
	const stats = usageTracker.getStats();
	const error = usageTracker.getQuotaError();
	const summary = quota?.summary;
	const items: UsagePickItem[] = [];

	items.push({ label: 'Session', kind: vscode.QuickPickItemKind.Separator });
	items.push(contextPickItem(usageTracker.getContextStats()));

	items.push({ label: 'Plan quota', kind: vscode.QuickPickItemKind.Separator });
	if (summary && summary.limit > 0) {
		items.push(quotaPickItem('Kimi Code quota', summary.used, summary.limit, summary.resetHint));
	} else if (error) {
		items.push({ label: '$(warning) Kimi Code quota', description: error });
	} else {
		items.push({ label: '$(info) Kimi Code quota', description: 'No data yet — pick Refresh' });
	}

	for (const limit of quota?.limits ?? []) {
		if (limit.limit > 0) {
			items.push(quotaPickItem(limit.label, limit.used, limit.limit, limit.resetHint));
		}
	}

	items.push({ label: 'Actions', kind: vscode.QuickPickItemKind.Separator });
	items.push({ label: '$(open-preview) Open details', action: 'details' });
	items.push({ label: '$(refresh) Refresh', action: 'refresh' });
	items.push({ label: '$(link-external) Open Kimi Console', action: 'console' });
	items.push({ label: '$(trash) Reset local stats', action: 'reset' });

	items.push({ label: 'Local stats', kind: vscode.QuickPickItemKind.Separator });
	items.push(statPickItem('Requests', stats.requestCount));
	items.push(statPickItem('Prompt tokens', stats.promptTokens));
	items.push(statPickItem('Completion tokens', stats.completionTokens));
	items.push(statPickItem('Total tokens', stats.totalTokens));
	items.push(statPickItem('Cached tokens', stats.cachedTokens));

	const selection = await vscode.window.showQuickPick(items, {
		title: 'Kimi Copilot usage',
		placeHolder: 'Quota, actions and local token statistics',
	});

	if (!selection?.action) return;

	switch (selection.action) {
		case 'details':
			showUsageDetailsPanel(
				usageTracker,
				() => vscode.commands.executeCommand('kimi-copilot.refreshQuota'),
				() => vscode.commands.executeCommand('kimi-copilot.openKimiConsole'),
			);
			break;
		case 'refresh':
			await vscode.commands.executeCommand('kimi-copilot.refreshQuota');
			await showUsageQuickPick(context, usageTracker);
			break;
		case 'console':
			await vscode.commands.executeCommand('kimi-copilot.openKimiConsole');
			break;
		case 'reset': {
			const answer = await vscode.window.showWarningMessage(
				'Reset local Kimi Copilot usage statistics?',
				{ modal: true },
				'Reset',
			);
			if (answer === 'Reset') {
				usageTracker.reset();
			}
			break;
		}
	}
}
