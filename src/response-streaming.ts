// Response streaming helpers — extracted from provider-class.ts to keep the
// provider facade small. These are pure functions: they operate only on their
// parameters and module-level constants, never on class state.

import * as vscode from 'vscode';
import OpenAI from 'openai';
import { KIMI_CODE_CONSOLE_URL } from './config';
import { extractInStreamError } from './error-handlers';
import { UsageTracker, hasUsage } from './usage';
import {
    extractReasoningDetails,
    mergeReasoningDetails,
    reasoningDetailsText,
    ReasoningKeyDialect,
    type ReasoningDetailsElement,
} from './reasoning-key';
import {
    formatThinkingAsText,
    parseToolCallArguments,
    tryReportThinkingPart,
} from './thinking-parts';
import { StreamingToolCallAccumulator } from './streaming-tool-call';
import { StreamingUsageAccumulator } from './streaming-usage';

/** Keep fallback response state bounded when the proposed thinking API is unavailable. */
const MAX_FALLBACK_REASONING_BUFFER_CHARS = 8192;

export interface StreamTiming {
    /** Wall-clock ms from function entry to first chunk (TTFT). */
    ttftMs: number;
    /** Wall-clock ms from first chunk to stream end. */
    streamDurationMs: number;
    /** Total number of chunks received. */
    chunkCount: number;
}

/** Result of one streamed attempt, including the accumulated reply state. */
export interface StreamOutcome extends StreamTiming {
    /** finish_reason of the last chunk ('length' when the budget ran out). */
    finishReason: string | null;
    /** All visible text content streamed in this attempt. */
    content: string;
    /** All reasoning/thinking content streamed in this attempt. */
    reasoningContent: string;
    /**
     * Structured reasoning (summary + encrypted blobs) when the model speaks
     * the `reasoning_details` dialect, sorted by wire index. Echoed back on a
     * Partial Mode continuation so the model resumes with its own chain of
     * thought intact.
     */
    reasoningDetails: ReasoningDetailsElement[];
    /** Whether any tool-call deltas were observed (never auto-continued). */
    hadToolCalls: boolean;
}

// ═══════════════════════════════════════════════════════════════════════
// Non-streaming response (OpenAI SDK)
// ═══════════════════════════════════════════════════════════════════════

export async function completeOpenAIResponse(
    completion: OpenAI.Chat.Completions.ChatCompletion,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    outputChannel: vscode.LogOutputChannel,
    usageTracker: UsageTracker,
    reasoningDialect: ReasoningKeyDialect,
): Promise<void> {
    if (completion.usage) {
        const usage = {
            prompt_tokens: completion.usage.prompt_tokens ?? 0,
            completion_tokens: completion.usage.completion_tokens ?? 0,
            total_tokens: completion.usage.total_tokens ?? 0,
            cached_tokens: (completion.usage.prompt_tokens_details as { cached_tokens?: number } | null | undefined)?.cached_tokens,
        };
        if (hasUsage(usage)) {
            usageTracker.recordUsage(usage);
            reportCopilotContextUsage(progress, usage);
        }
    }

    const message = completion.choices[0]?.message;
    if (!message) {
        outputChannel.warn('Empty response from Kimi API');
        return;
    }

    // Reasoning / thinking content — when the message carries both
    // `reasoning_content` (the full chain of thought) and `reasoning_details`
    // (display summaries), the inline text wins and the summaries are treated
    // as hidden (kimi-code #3735). Only a message without inline reasoning
    // falls back to the structured summaries.
    const rawMsg = message as unknown as Record<string, unknown>;
    let reasoningText = reasoningDialect.observe(rawMsg);
    if (reasoningText === undefined) {
        const details = extractReasoningDetails(rawMsg);
        if (details !== undefined && details.length > 0) {
            outputChannel.debug(
                `Structured reasoning_details in non-streaming response (${details.length} elements)`,
            );
            reasoningText = reasoningDetailsText(details) || undefined;
        }
    }
    if (reasoningText) {
        outputChannel.debug(`Reasoning in non-streaming response (${reasoningText.length} chars, key: ${reasoningDialect.outboundKey()})`);
        const reported = tryReportThinkingPart(progress, reasoningText);
        if (!reported) {
            outputChannel.debug('LanguageModelThinkingPart unavailable, using text fallback for reasoning');
            progress.report(new vscode.LanguageModelTextPart(formatThinkingAsText(reasoningText)));
        }
    }

    if (message.content) {
        progress.report(new vscode.LanguageModelTextPart(message.content));
    }

    if (message.tool_calls) {
        for (const call of message.tool_calls) {
            if (call.type !== 'function') continue;
            const parsed = parseToolCallArguments(call.function.arguments);
            if (!parsed.valid) {
                throw new vscode.LanguageModelError(
                    `Kimi returned invalid arguments for tool call "${call.id}": ${parsed.reason}`,
                );
            }
            progress.report(
                new vscode.LanguageModelToolCallPart(
                    call.id,
                    call.function.name,
                    parsed.input,
                ),
            );
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════
// Streaming response (OpenAI SDK) with dialect-aware reasoning detection
// ═══════════════════════════════════════════════════════════════════════

export async function streamOpenAIResponse(
    stream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
    outputChannel: vscode.LogOutputChannel,
    usageTracker: UsageTracker,
    reasoningDialect: ReasoningKeyDialect,
    signal: AbortSignal,
): Promise<StreamOutcome> {
    const streamStart = Date.now();
    let firstChunkAt: number | undefined;
    let chunkCount = 0;
    let finishReason: string | null = null;
    let accumulatedContent = '';
    let accumulatedReasoning = '';
    let reasoningDetails: ReasoningDetailsElement[] = [];
    let hadToolCalls = false;
    const usageAccumulator = new StreamingUsageAccumulator();

    const pendingToolCalls = new StreamingToolCallAccumulator(outputChannel);

    // Fallback reasoning buffer — used when LanguageModelThinkingPart is unavailable.
    let fallbackReasoningBuffer: string | undefined;
    let thinkingPartAvailable: boolean | undefined;

    const emitPendingToolCalls = (): void => {
        for (const call of pendingToolCalls.drain()) {
            if (call.id && call.name) {
                const parsed = parseToolCallArguments(call.args);
                if (!parsed.valid) {
                    outputChannel.warn(
                        `Could not parse arguments for streaming tool call "${call.id}"${call.truncated ? ' after truncation' : ''}: ${parsed.reason}`,
                    );
                    throw new vscode.LanguageModelError(
                        `Kimi returned invalid arguments for tool call "${call.id}"${call.truncated ? ' because the response exceeded the provider buffer limit' : ''}: ${parsed.reason}`,
                    );
                }
                progress.report(
                    new vscode.LanguageModelToolCallPart(
                        call.id,
                        call.name,
                        parsed.input,
                    ),
                );
            }
        }
    };

    const flushFallbackReasoning = (): void => {
        if (fallbackReasoningBuffer && fallbackReasoningBuffer.length > 0) {
            outputChannel.debug(`Flushing accumulated reasoning (${fallbackReasoningBuffer.length} chars) as text fallback`);
            progress.report(new vscode.LanguageModelTextPart(formatThinkingAsText(fallbackReasoningBuffer)));
            fallbackReasoningBuffer = undefined;
        }
    };

    const handleReasoningDelta = (text: string): void => {
        accumulatedReasoning += text;
        if (thinkingPartAvailable === undefined) {
            const success = tryReportThinkingPart(progress, text);
            thinkingPartAvailable = success;
            if (success) return;
        }
        if (thinkingPartAvailable) {
            tryReportThinkingPart(progress, text);
        } else {
            fallbackReasoningBuffer = (fallbackReasoningBuffer ?? '') + text;
            if (fallbackReasoningBuffer.length >= MAX_FALLBACK_REASONING_BUFFER_CHARS) {
                flushFallbackReasoning();
            }
        }
    };

    try {
        for await (const chunk of stream) {
            if (token.isCancellationRequested) break;

            chunkCount++;
            if (firstChunkAt === undefined) {
                firstChunkAt = Date.now();
            }

            // Extract usage from chunk (Kimi may place it in choices[0].usage too)
            const rawChunk = chunk as unknown as Record<string, unknown>;
            usageAccumulator.observe(rawChunk);

            // A failure can arrive as an in-stream frame instead of an HTTP
            // status (quota exhaustion the notable one). Such a frame carries
            // no `choices`, so without this check it would be skipped and the
            // reply would end silently truncated.
            const inStreamError = extractInStreamError(rawChunk);
            if (inStreamError !== undefined) {
                outputChannel.error(`Kimi stream error: ${inStreamError.message}`);
                throw new vscode.LanguageModelError(
                    inStreamError.quotaExhausted
                        ? `Kimi API: ${inStreamError.message}. Your Kimi quota or balance is exhausted — top up your account or check your plan: ${KIMI_CODE_CONSOLE_URL}`
                        : `Kimi API reported an error while streaming: ${inStreamError.message}`,
                );
            }

            const choice = chunk.choices[0];
            if (!choice) continue;

            const delta = choice.delta as Record<string, unknown>;

            // Reasoning / thinking content. When a delta carries both
            // `reasoning_content` (the full chain of thought) and
            // `reasoning_details` (display summaries), the inline text wins
            // and the summaries are treated as hidden — kimi-code #3735.
            // Details are always accumulated so a Partial Mode continuation
            // can echo the encrypted blobs back.
            const details = extractReasoningDetails(delta);
            const inlineReasoning = reasoningDialect.observe(delta);
            if (details !== undefined && details.length > 0) {
                reasoningDetails = mergeReasoningDetails(reasoningDetails, details);
            }
            if (inlineReasoning) {
                handleReasoningDelta(inlineReasoning);
            } else if (details !== undefined) {
                for (const element of details) {
                    if (element.summary !== undefined && element.summary.length > 0) {
                        handleReasoningDelta(element.summary);
                    }
                }
            }

            // Text content
            if (typeof delta['content'] === 'string' && (delta['content'] as string).length > 0) {
                if (fallbackReasoningBuffer) flushFallbackReasoning();
                if (thinkingPartAvailable === undefined) thinkingPartAvailable = false;
                const contentDelta = delta['content'] as string;
                accumulatedContent += contentDelta;
                progress.report(new vscode.LanguageModelTextPart(contentDelta));
            }

            // Tool calls
            const toolCalls = delta['tool_calls'] as Array<{
                index: number;
                id?: string;
                type?: string;
                function?: { name?: string; arguments?: string };
            }> | undefined;

            if (toolCalls) {
                hadToolCalls = true;
                for (const tc of toolCalls) {
                    pendingToolCalls.append(tc);
                }
            }

            // Emit completed tool calls on finish
            if (choice.finish_reason) {
                finishReason = choice.finish_reason;
                if (fallbackReasoningBuffer) flushFallbackReasoning();
                emitPendingToolCalls();
            }
        }
    } catch (err) {
        if (err instanceof OpenAI.APIError) {
            throw err; // Let the caller's error handler deal with it
        }
        throw err;
    }

    if (signal.aborted && !token.isCancellationRequested) {
        throw new vscode.LanguageModelError(
            'Kimi API stream timed out before a complete response was received. Increase "kimiCopilot.timeout" and retry.',
        );
    }

    // Stream ended — flush any remaining state
    if (fallbackReasoningBuffer) flushFallbackReasoning();
    emitPendingToolCalls();
    const usage = usageAccumulator.drain();
    if (usage) {
        usageTracker.recordUsage(usage);
        reportCopilotContextUsage(progress, usage);
    }

    // A stream that ends without a finish reason was cut short (dropped
    // connection, proxy timeout, or an empty stream). Returning normally would
    // report a silently truncated reply as a successful one; explicit user
    // cancellation is not a failure. Checked after the flush above so the
    // content and usage already streamed are preserved.
    if (finishReason === null && !token.isCancellationRequested) {
        outputChannel.warn(
            `Kimi stream ended without a finish reason (${chunkCount} chunk(s), ${accumulatedContent.length} char(s) of content)`,
        );
        throw new vscode.LanguageModelError(
            'Kimi API closed the response stream before reporting a finish reason — the reply may be incomplete. Retry the request.',
        );
    }

    const streamEnd = Date.now();
    return {
        ttftMs: firstChunkAt !== undefined ? firstChunkAt - streamStart : streamEnd - streamStart,
        streamDurationMs: firstChunkAt !== undefined ? streamEnd - firstChunkAt : 0,
        chunkCount,
        finishReason,
        content: accumulatedContent,
        reasoningContent: accumulatedReasoning,
        reasoningDetails,
        hadToolCalls,
    };
}

const COPILOT_USAGE_DATA_PART_MIME = 'usage';

export function reportCopilotContextUsage(
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cached_tokens?: number },
): void {
    const data = {
        prompt_tokens: usage.prompt_tokens ?? 0,
        completion_tokens: usage.completion_tokens ?? 0,
        total_tokens: usage.total_tokens ?? 0,
        prompt_tokens_details: {
            cached_tokens: usage.cached_tokens ?? 0,
        },
    };

    try {
        progress.report(
            new vscode.LanguageModelDataPart(
                new TextEncoder().encode(JSON.stringify(data)),
                COPILOT_USAGE_DATA_PART_MIME,
            ),
        );
    } catch {
        // Best-effort: Copilot Chat may not consume this mime type in all versions.
    }
}
