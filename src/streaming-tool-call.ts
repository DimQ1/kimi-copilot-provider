import * as vscode from 'vscode';
import { sanitizeToolCallId } from './tool-call-id';

export const MAX_STREAM_TOOL_CALLS = 128;
export const MAX_STREAM_TOOL_NAME_CHARS = 1024;
export const MAX_STREAM_TOOL_ARGUMENT_CHARS = 256 * 1024;
export const MAX_STREAM_TOOL_ARGUMENT_TOTAL_CHARS = 1024 * 1024;

export interface StreamingToolCallFragment {
    index: number;
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
}

export interface BufferedStreamingToolCall {
    id: string;
    name: string;
    args: string;
    truncated: boolean;
}

/**
 * Bounded accumulator for fragmented OpenAI-compatible tool-call deltas.
 * The index is the stable key across chunks; IDs are normalized only when
 * draining so continuation turns receive API-safe, unique IDs.
 */
export class StreamingToolCallAccumulator {
    private readonly pending = new Map<number, BufferedStreamingToolCall>();
    private totalArgumentChars = 0;

    constructor(private readonly outputChannel?: Pick<vscode.LogOutputChannel, 'warn'>) {}

    append(fragment: StreamingToolCallFragment): void {
        if (!Number.isInteger(fragment.index) || fragment.index < 0) {
            this.outputChannel?.warn(`Ignoring streaming tool call with invalid index: ${String(fragment.index)}.`);
            return;
        }

        let existing = this.pending.get(fragment.index);
        if (!existing) {
            if (this.pending.size >= MAX_STREAM_TOOL_CALLS) {
                this.outputChannel?.warn(
                    `Ignoring streaming tool call index ${fragment.index}: maximum of ${MAX_STREAM_TOOL_CALLS} pending calls reached.`,
                );
                return;
            }
            existing = { id: '', name: '', args: '', truncated: false };
            this.pending.set(fragment.index, existing);
        }

        if (fragment.id) existing.id = fragment.id;
        if (fragment.function?.name && existing.name.length < MAX_STREAM_TOOL_NAME_CHARS) {
            const remaining = MAX_STREAM_TOOL_NAME_CHARS - existing.name.length;
            existing.name += fragment.function.name.slice(0, remaining);
        }
        if (fragment.function?.arguments) {
            const callRemaining = MAX_STREAM_TOOL_ARGUMENT_CHARS - existing.args.length;
            const totalRemaining = MAX_STREAM_TOOL_ARGUMENT_TOTAL_CHARS - this.totalArgumentChars;
            const appendLength = Math.max(0, Math.min(
                fragment.function.arguments.length,
                callRemaining,
                totalRemaining,
            ));
            if (appendLength > 0) {
                existing.args += fragment.function.arguments.slice(0, appendLength);
                this.totalArgumentChars += appendLength;
            }
            if (appendLength < fragment.function.arguments.length) {
                existing.truncated = true;
                this.outputChannel?.warn(
                    `Truncated streaming arguments for tool call index ${fragment.index}: bounded per-call or total argument buffer reached.`,
                );
            }
        }
    }

    drain(): BufferedStreamingToolCall[] {
        const usedIds = new Set<string>();
        const calls = [...this.pending.entries()]
            .sort(([left], [right]) => left - right)
            .map(([, call]) => {
                const baseId = sanitizeToolCallId(call.id) || 'tool_call';
                let id = baseId;
                for (let suffix = 2; usedIds.has(id); suffix++) {
                    const suffixText = `_${suffix}`;
                    id = `${baseId.slice(0, Math.max(1, 64 - suffixText.length))}${suffixText}`;
                }
                usedIds.add(id);
                return { ...call, id };
            });
        this.pending.clear();
        this.totalArgumentChars = 0;
        return calls;
    }

    get size(): number {
        return this.pending.size;
    }
}
