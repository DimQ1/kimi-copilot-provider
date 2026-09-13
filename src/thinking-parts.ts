// Thinking-part helpers + tool-call argument parsing — extracted from
// provider-helpers.ts (cohesion: everything around rendering reasoning as a
// native/thinking part with a text fallback, plus the defensive JSON parse
// used for tool-call arguments).

import * as vscode from 'vscode';

// ═══════════════════════════════════════════════════════════════════════
// LanguageModelThinkingPart helper
// ═══════════════════════════════════════════════════════════════════════
//
// `LanguageModelThinkingPart` is a proposed API available in VS Code 1.129+.
// Only the `github.copilot-chat` extension has it enabled by default in its
// product.json proposals list — third-party providers must use
// `--enable-proposed-api` or check at runtime.
//
// Strategy: try to resolve the constructor at runtime. On success we use the
// native thinking part (renders as a collapsible block in the Chat UI). On
// failure we accumulate the thinking text and either prepend it as markdown
// (non-streaming) or emit it as a regular text part (streaming).

const THINKING_HEADER = '> 💭 **Thinking**';

let _thinkingPartCtor: { new (value: string | string[], id?: string, metadata?: { readonly [key: string]: any }): unknown } | undefined;

function getThinkingPartCtor(): typeof _thinkingPartCtor {
    if (_thinkingPartCtor === undefined) {
        try {
            _thinkingPartCtor = (vscode as any).LanguageModelThinkingPart;
            if (typeof _thinkingPartCtor !== 'function') {
                _thinkingPartCtor = undefined;
            }
        } catch {
            _thinkingPartCtor = undefined;
        }
    }
    return _thinkingPartCtor;
}

/** Format thinking content as a markdown blockquote for text fallback. */
export function formatThinkingAsText(content: string): string {
    return `${THINKING_HEADER}\n> ${content.trim().replace(/\n/g, '\n> ')}\n\n---\n\n`;
}

/** Closing fence of a fallback thinking block, as produced above. */
const THINKING_BLOCK_FENCE = '\n---\n';

/**
 * Removes thinking blocks this provider rendered as plain markdown while the
 * proposed `LanguageModelThinkingPart` was unavailable.
 *
 * The fallback block is ordinary text, so VS Code keeps it inside the
 * assistant message and hands it back on later turns: the model would read its
 * own chain of thought as visible conversation text, and the request body
 * grows against the API's 2 MiB cap. Only assistant text can contain such a
 * block (the provider never emits one for user or tool messages), so callers
 * apply this there.
 *
 * A header without a closing fence is left untouched: that means the text
 * merely quotes the marker — for example a user asking about this format —
 * rather than being a block we emitted.
 */
export function stripThinkingFallback(text: string): string {
    let result = text;
    for (;;) {
        const start = result.indexOf(THINKING_HEADER);
        if (start === -1) return result;
        const fence = result.indexOf(THINKING_BLOCK_FENCE, start + THINKING_HEADER.length);
        if (fence === -1) return result;
        let end = fence + THINKING_BLOCK_FENCE.length;
        while (result[end] === '\n') end += 1;
        result = result.slice(0, start) + result.slice(end);
    }
}

/** Try to report thinking content using the native VS Code part. Returns true on success. */
export function tryReportThinkingPart(
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    content: string,
): boolean {
    const ctor = getThinkingPartCtor();
    if (!ctor) {
        return false;
    }
    try {
        progress.report(new ctor(content) as any);
        return true;
    } catch {
        return false;
    }
}

/**
 * Text of a runtime `LanguageModelThinkingPart`, or `undefined` when the value
 * is not one.
 *
 * Reading thinking back off incoming messages relies on the same proposed API
 * as reporting it: the constructor is resolved at runtime and a missing
 * implementation simply yields `undefined`, so the caller keeps its current
 * behaviour instead of failing. VS Code only sends these parts back when it
 * received them from us in the first place.
 */
export function thinkingPartText(part: unknown): string | undefined {
    const ctor = getThinkingPartCtor();
    if (!ctor) {
        return undefined;
    }
    try {
        if (!(part instanceof ctor)) {
            return undefined;
        }
    } catch {
        return undefined;
    }
    const value = (part as { value?: unknown }).value;
    if (typeof value === 'string') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.filter((item): item is string => typeof item === 'string').join('');
    }
    return undefined;
}

export interface ParsedToolCallArguments {
    input: Record<string, unknown>;
    valid: boolean;
    reason?: string;
}

export function parseToolCallArguments(args: string): ParsedToolCallArguments {
    try {
        const parsed: unknown = JSON.parse(args);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            return { input: {}, valid: false, reason: 'arguments must be a JSON object' };
        }
        return { input: parsed as Record<string, unknown>, valid: true };
    } catch (error) {
        return {
            input: {},
            valid: false,
            reason: error instanceof Error ? error.message : String(error),
        };
    }
}
