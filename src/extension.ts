import * as vscode from 'vscode';
import { ConfigurationManager } from './config';
import { KIMI_CODE_CONSOLE_URL } from './config';
import { ModelRegistry } from './model-registry';
import { KimiChatProvider } from './provider-class';
import { UsageTracker } from './usage';
import { KimiUsageClient } from './usage-client';
import { registerAllCommands } from './commands';
import { disposeUsageDetailsPanel } from './usage-webview';
import { registerVideoChatParticipant } from './video-chat-participant';

const QUOTA_REFRESH_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes
const QUOTA_WARNING_THRESHOLD = 0.8;
const QUOTA_CRITICAL_THRESHOLD = 0.95;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    const configManager = new ConfigurationManager(context.secrets, context.globalState);
    const modelRegistry = new ModelRegistry();
    const usageTracker = new UsageTracker(context.globalState);
    const provider = new KimiChatProvider(configManager, usageTracker, modelRegistry);
    const usageClient = new KimiUsageClient();

    // Layer the cached server catalog (from a previous session) over the
    // hard-coded registry, then refresh it live with the API key.
    provider.applyCachedServerModels();
    void provider.refreshModelsFromServer();

    context.subscriptions.push(
        vscode.lm.registerLanguageModelChatProvider('kimi-copilot', provider),
        provider,
        usageTracker,
        usageClient,
        new vscode.Disposable(disposeUsageDetailsPanel),
    );

    // Right-aligned: the figures themselves live in the tooltip, and the full
    // usage panel is one click away.
    const statusBar = vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Right,
        100,
    );
    const buildUsageTooltip = (): vscode.MarkdownString => {
        const tooltip = new vscode.MarkdownString(usageTracker.getStatusBarMarkdown(), true);
        // The tooltip's command links are its buttons; they only work when the
        // markdown is trusted.
        tooltip.isTrusted = true;
        return tooltip;
    };
    statusBar.command = 'kimi-copilot.showUsagePopup';
    statusBar.text = usageTracker.getStatusBarText();
    statusBar.tooltip = buildUsageTooltip();
    statusBar.show();
    context.subscriptions.push(statusBar);

    context.subscriptions.push(
        usageTracker.onDidChange(() => {
            statusBar.text = usageTracker.getStatusBarText();
            statusBar.tooltip = buildUsageTooltip();
        }),
    );

    registerAllCommands(context, configManager, provider, usageTracker, usageClient);
    registerVideoChatParticipant(context, configManager);
    startQuotaRefresh(context, configManager, usageTracker, usageClient);

    // Copilot Chat may serve cached model info. Activate it first so the
    // refresh reaches a live listener and re-queries the provider.
    try {
        await vscode.extensions.getExtension('github.copilot-chat')?.activate();
    } catch {
        // Best-effort; Copilot Chat may not be installed.
    }

    provider.refreshModelPicker();
}

function startQuotaRefresh(
    context: vscode.ExtensionContext,
    configManager: ConfigurationManager,
    usageTracker: UsageTracker,
    usageClient: KimiUsageClient,
): void {
    const refresh = async (): Promise<void> => {
        const apiKey = await configManager.getApiKey();
        if (!apiKey) {
            usageTracker.setQuota(null, 'API key not set');
            return;
        }
        try {
            const result = await usageClient.fetchUsage(apiKey);
            if (result.kind === 'ok') {
                usageTracker.setQuota(result.usage, null);
                notifyQuotaThresholds(usageTracker);
            } else {
                usageTracker.setQuota(null, result.message);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            usageTracker.setQuota(null, message);
        }
    };

    // Refresh immediately on activation, then periodically.
    void refresh();
    const timer = setInterval(refresh, QUOTA_REFRESH_INTERVAL_MS);
    context.subscriptions.push(
        new vscode.Disposable(() => clearInterval(timer)),
    );

    // Also refresh when the API key changes.
    context.subscriptions.push(
        configManager.onDidChangeApiKey(() => void refresh()),
    );
}

let lastQuotaNotification: { ratio: number; level: 'warning' | 'critical' } | null = null;
/** True while a quota notification toast is on screen. */
let quotaNotificationActive = false;
/** Latest ratio observed while a toast was suppressed; shown after it closes. */
let pendingQuotaRatio: number | null = null;

function notifyQuotaThresholds(usageTracker: UsageTracker): void {
    const highest = usageTracker.getHighestQuotaUsage();
    if (!highest) return;

    const { row, ratio } = highest;
    let level: 'warning' | 'critical' | null = null;
    if (ratio >= QUOTA_CRITICAL_THRESHOLD) {
        level = 'critical';
    } else if (ratio >= QUOTA_WARNING_THRESHOLD) {
        level = 'warning';
    }

    if (!level) {
        lastQuotaNotification = null;
        pendingQuotaRatio = null;
        return;
    }

    // While a toast is visible, only remember the highest pending ratio —
    // never enqueue another notification. VS Code stacks toasts, so without
    // this guard a user near the threshold accumulates dozens of them.
    if (quotaNotificationActive) {
        pendingQuotaRatio = pendingQuotaRatio === null ? ratio : Math.max(pendingQuotaRatio, ratio);
        return;
    }

    if (lastQuotaNotification && lastQuotaNotification.level === level && lastQuotaNotification.ratio >= ratio) {
        return;
    }
    lastQuotaNotification = { ratio, level };

    const percent = Math.round(ratio * 100);
    const message = `Kimi Copilot ${row.label.toLowerCase()} is at ${percent}% (${row.used}/${row.limit}).`;
    quotaNotificationActive = true;
    const afterClose = (): void => {
        quotaNotificationActive = false;
        // Re-notify once with the freshest ratio if usage kept climbing while
        // the toast was up; otherwise stay quiet until the next threshold.
        if (pendingQuotaRatio !== null) {
            const latest = pendingQuotaRatio;
            pendingQuotaRatio = null;
            if (latest > ratio) {
                notifyQuotaThresholds(usageTracker);
            }
        }
    };
    if (level === 'critical') {
        void vscode.window.showErrorMessage(message, 'Open Kimi Console').then((selection) => {
            if (selection === 'Open Kimi Console') {
                void vscode.env.openExternal(vscode.Uri.parse(KIMI_CODE_CONSOLE_URL));
            }
            afterClose();
        }, afterClose);
    } else {
        void vscode.window.showWarningMessage(message).then(afterClose, afterClose);
    }
}

export async function deactivate(): Promise<void> {
    // Nothing to clean up; VS Code disposes subscriptions automatically.
}
