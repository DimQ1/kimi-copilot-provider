import * as vscode from 'vscode';
import { KIMI_CODE_CONSOLE_URL } from '../config';
import { BaseCommand } from './base';

/**
 * Command: "Kimi Copilot: Open Kimi Console"
 *
 * Opens the Kimi Code console (see {@link KIMI_CODE_CONSOLE_URL}). The Moonshot
 * Open Platform console is a different site: it manages API keys for
 * `api.moonshot.ai`, not the Coding plan quota, so sending subscription users
 * there left them without the page that actually shows their plan.
 */
export class OpenKimiConsoleCommand extends BaseCommand {
	readonly id = 'kimi-copilot.openKimiConsole';

	execute(): void {
		void vscode.env.openExternal(vscode.Uri.parse(KIMI_CODE_CONSOLE_URL));
	}
}
