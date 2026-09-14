import * as vscode from 'vscode';
import { BaseCommand } from './base';

/**
 * Kimi Code console — the managed Coding plan. This is where the subscription
 * quota reported by the usage panel lives.
 */
export const KIMI_CODE_CONSOLE_URL = 'https://www.kimi.ai/code/console';

/**
 * Command: "Kimi Copilot: Open Kimi Console"
 *
 * Opens the Kimi Code console. The Moonshot Open Platform console
 * (`platform.kimi.ai/console`) is a different site: it manages API keys for
 * `api.moonshot.ai`, not the Coding plan quota, so sending subscription users
 * there left them without the page that actually shows their plan.
 */
export class OpenKimiConsoleCommand extends BaseCommand {
	readonly id = 'kimi-copilot.openKimiConsole';

	execute(): void {
		void vscode.env.openExternal(vscode.Uri.parse(KIMI_CODE_CONSOLE_URL));
	}
}
