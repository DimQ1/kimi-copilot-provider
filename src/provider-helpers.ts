// Message conversion helpers — turn VS Code LanguageModelChatMessage values
// into Kimi wire messages (text + image parts), strip images to markers, and
// build partial-continuation messages. Reasoning-effort, tool-selection and
// thinking-part helpers live in dedicated modules and are re-exported below
// for backward compatibility.

import * as vscode from 'vscode';
import { DEFAULT_MAX_BODY_BYTES, formatBytes } from './context-tracker';
import {
    reasoningDetailsToWire,
    type ReasoningDetailsElement,
} from './reasoning-key';
import { stripThinkingFallback, thinkingPartText } from './thinking-parts';
import type { KimiContentPart, KimiMessage, KimiToolCall } from './types';

// Re-exports (single source of truth lives in the dedicated modules).
export {
    MAX_TOOL_NAME_CHARS,
    MAX_TOOL_DESCRIPTION_CHARS,
    MAX_TOOL_SCHEMA_BYTES,
    MAX_TOTAL_TOOL_BYTES,
    DEFAULT_DYNAMIC_TOOL_THRESHOLD,
    DEFAULT_DYNAMIC_TOOL_MAX_COUNT,
    DEFAULT_DYNAMIC_TOOL_MAX_BYTES,
    selectDynamicTools,
    convertTools,
} from './tool-selection';
export type { DynamicToolSelectionOptions, DynamicToolSelection } from './tool-selection';
export { resolveReasoningEffort, resolveReasoningEffortFromOptions } from './reasoning-effort';
export { formatThinkingAsText, tryReportThinkingPart, parseToolCallArguments } from './thinking-parts';
export type { ParsedToolCallArguments } from './thinking-parts';

function roleToString(role: vscode.LanguageModelChatMessageRole): string {
    switch (role) {
        case vscode.LanguageModelChatMessageRole.User:
            return 'user';
        case vscode.LanguageModelChatMessageRole.Assistant:
            return 'assistant';
        default:
            return 'user';
    }
}

export function extractTextContent(
    msg: vscode.LanguageModelChatMessage | vscode.LanguageModelChatRequestMessage,
): string {
    const parts: string[] = [];
    for (const part of msg.content) {
        if (part instanceof vscode.LanguageModelTextPart) {
            parts.push(part.value);
        } else if (part instanceof vscode.LanguageModelPromptTsxPart) {
            parts.push(typeof part.value === 'string' ? part.value : JSON.stringify(part.value));
        }
    }
    return parts.join('\n');
}

/**
 * Converts Copilot Chat request messages into Kimi wire messages.
 *
 * `preserveThinking` mirrors `extra_body.thinking.keep: all`: when the model is
 * asked to keep its previous reasoning, the client has to send that reasoning
 * back, otherwise the API has nothing to keep. Thinking parts are read through
 * the runtime-guarded {@link thinkingPartText}, so a VS Code build without the
 * proposed API simply produces no echo.
 */
export function convertMessages(
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    preserveThinking = false,
): KimiMessage[] {
    const result: KimiMessage[] = [];
    let imagePayloadBytes = 0;

    for (const message of messages) {
        const role = roleToString(message.role);
        const contentParts: KimiContentPart[] = [];
        const toolCalls: KimiToolCall[] = [];
        const toolResults: Array<{ callId: string; content: string }> = [];
        const reasoningParts: string[] = [];

        for (const part of message.content) {
            if (part instanceof vscode.LanguageModelTextPart) {
                contentParts.push({ type: 'text', text: part.value });
            } else if (isLanguageModelDataPart(part)) {
                if (part.mimeType.startsWith('image/')) {
                    if (!isSupportedImageMimeType(part.mimeType)) {
                        // Refuse formats the API rejects — forwarding them would
                        // poison the session with a repeating 400 on every turn.
                        throw new vscode.LanguageModelError(
                            `Unsupported image format "${part.mimeType}". The Kimi API accepts PNG, JPEG, GIF, WebP, BMP, HEIC, and HEIF. Convert the image and try again.`,
                        );
                    }
                    imagePayloadBytes += part.data.byteLength;
                    if (imagePayloadBytes > MAX_IMAGE_PAYLOAD_BYTES) {
                        throw new vscode.LanguageModelError(
                            `Image attachments are too large for a Kimi request (${formatBytes(imagePayloadBytes)} raw). Remove some images or use smaller files; the API request body limit is ${formatBytes(DEFAULT_MAX_BODY_BYTES)}.`,
                        );
                    }
                    contentParts.push({
                        type: 'image_url',
                        image_url: {
                            url: `data:${part.mimeType};base64,${Buffer.from(
                                part.data.buffer,
                                part.data.byteOffset,
                                part.data.byteLength,
                            ).toString('base64')}`,
                        },
                    });
                }
            } else if (part instanceof vscode.LanguageModelPromptTsxPart) {
                const value = typeof part.value === 'string' ? part.value : JSON.stringify(part.value);
                contentParts.push({ type: 'text', text: value });
            } else if (part instanceof vscode.LanguageModelToolCallPart) {
                toolCalls.push({
                    id: part.callId,
                    type: 'function',
                    function: {
                        name: part.name,
                        arguments: JSON.stringify(part.input),
                    },
                });
            } else if (part instanceof vscode.LanguageModelToolResultPart) {
                const toolContentParts: string[] = [];
                for (const item of part.content) {
                    if (item instanceof vscode.LanguageModelTextPart) {
                        toolContentParts.push(item.value);
                    } else if (item instanceof vscode.LanguageModelPromptTsxPart) {
                        toolContentParts.push(
                            typeof item.value === 'string' ? item.value : JSON.stringify(item.value),
                        );
                    }
                }
                toolResults.push({
                    callId: part.callId,
                    content: truncateToolResult(
                        toolContentParts.length > 0 ? toolContentParts.join('\n') : JSON.stringify(part.content),
                    ),
                });
            } else if (preserveThinking) {
                // Thinking parts only exist when VS Code received them from us
                // (proposed API); a missing implementation yields undefined and
                // leaves the message unchanged.
                const thinking = thinkingPartText(part);
                if (thinking !== undefined) {
                    reasoningParts.push(thinking);
                }
            }
        }

        if (role === 'assistant') {
            // Reasoning rendered as markdown (the fallback used when the
            // proposed thinking part is unavailable) must not be replayed as
            // visible assistant text: see stripThinkingFallback.
            const textContent = stripThinkingFallback(
                contentParts
                    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
                    .map((part) => part.text)
                    .join(''),
            );
            if (textContent || toolCalls.length > 0) {
                const msg: KimiMessage = {
                    role: 'assistant',
                    content: textContent || '',
                };
                if (toolCalls.length > 0) {
                    msg.tool_calls = toolCalls;
                }
                // `thinking.keep: all` asks the API to keep the previous
                // reasoning, which only works when the client sends it back.
                const reasoning = reasoningParts.join('');
                if (reasoning.length > 0) {
                    msg.reasoning_content = reasoning;
                }
                result.push(msg);
            }
        } else {
            const hasTextContent = contentParts.some(
                (part) => part.type === 'text' && part.text.length > 0,
            );
            if (hasTextContent) {
                result.push({
                    role: role as 'user' | 'assistant',
                    content: contentParts.length > 1
                        ? contentParts
                        : (contentParts[0] as { type: 'text'; text: string }).text,
                });
            } else if (contentParts.length > 0) {
                result.push({ role: role as 'user' | 'assistant', content: contentParts });
            }
        }

        // Tool result messages follow their associated assistant message
        for (const tr of toolResults) {
            result.push({
                role: 'tool',
                content: tr.content,
                tool_call_id: tr.callId,
            });
        }
    }

    // Drop vacuous assistant messages: an assistant turn holding neither
    // content nor tool calls serializes as an empty message, which strict
    // endpoints reject with "the message at position N with role 'assistant'
    // must not be empty" on every resend — permanently wedging the session.
    // Mirrors kimi-code commit 71bcfba54.
    const cleaned: KimiMessage[] = [];
    for (const msg of result) {
        if (msg.role === 'assistant' && !msg.content && (!msg.tool_calls || msg.tool_calls.length === 0)) {
            continue;
        }
        cleaned.push(msg);
    }

    // Drop orphan tool results: a tool message is only valid when the wire
    // history contains an assistant tool_call with the same id. After the
    // vacuous-assistant cleanup above (or a malformed upstream history), a
    // tool result may reference a call that no longer exists — the API
    // rejects such histories with a 400 on every turn.
    const knownCallIds = new Set<string>();
    for (const msg of cleaned) {
        if (msg.role === 'assistant' && msg.tool_calls) {
            for (const tc of msg.tool_calls) knownCallIds.add(tc.id);
        }
    }
    const hasToolMessages = cleaned.some((m) => m.role === 'tool');
    if (!hasToolMessages) {
        return cleaned;
    }
    return cleaned.filter(
        (msg) => msg.role !== 'tool' || (msg.tool_call_id !== undefined && knownCallIds.has(msg.tool_call_id)),
    );
}

function isLanguageModelDataPart(
    part: unknown,
): part is vscode.LanguageModelDataPart {
    return typeof vscode.LanguageModelDataPart !== 'undefined' && part instanceof vscode.LanguageModelDataPart;
}

/**
 * Image MIME types the Kimi API accepts. Formats outside this list (AVIF,
 * TIFF, ICO) are rejected by the API with HTTP 400 — and because the image
 * stays in the chat history, the 400 repeats on every later turn, poisoning
 * the session. Refuse early.
 *
 * BMP/HEIC/HEIF are accepted by Kimi in addition to the baseline set
 * (kimi-code commit 80480c01d keys the accepted MIME set by provider:
 * Kimi gets BMP/HEIC/HEIF, every other provider keeps the baseline).
 * HEIC matters in practice: macOS and iOS screenshots arrive in that format.
 */
export const SUPPORTED_IMAGE_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/gif',
    'image/webp',
    'image/bmp',
    'image/heic',
    'image/heif',
]);
/** Keep base64 image expansion below the API body cap and avoid large temporary strings. */
export const MAX_IMAGE_PAYLOAD_BYTES = Math.floor(DEFAULT_MAX_BODY_BYTES * 0.75);

/**
 * Per-tool-result character budget. Copilot Chat does not cap tool output, so
 * a single runaway result (build log, test dump, huge file read) can push the
 * request body straight into the 2 MiB API cap. Truncating with a marker keeps
 * the head of the output — usually enough for the model to continue — and
 * mirrors kimi-code's unified tool-result budget (commit 4b044926e: 50k chars
 * per tool result at the single model-context decision point).
 */
export const MAX_TOOL_RESULT_CHARS = 50_000;

/** Truncates a tool result to {@link MAX_TOOL_RESULT_CHARS}, appending a marker. */
export function truncateToolResult(content: string): string {
    if (content.length <= MAX_TOOL_RESULT_CHARS) {
        return content;
    }
    const omitted = content.length - MAX_TOOL_RESULT_CHARS;
    return (
        content.slice(0, MAX_TOOL_RESULT_CHARS) +
        `\n[... truncated: ${omitted} characters omitted (tool result exceeded the ${MAX_TOOL_RESULT_CHARS}-character budget)]`
    );
}

export function isSupportedImageMimeType(mimeType: string): boolean {
    return SUPPORTED_IMAGE_MIME_TYPES.has(mimeType.toLowerCase());
}

/**
 * Builds the partial assistant message that makes the Kimi API resume a
 * truncated reply (Partial Mode): role=assistant + partial=true with the
 * already-streamed content as the prefix. Thinking models additionally get
 * their accumulated reasoning echoed back via reasoning_content, and models
 * that speak the structured `reasoning_details` dialect get the summaries and
 * the encrypted blobs back too (kimi-code commit a0191da44).
 */
export function buildPartialContinuationMessage(
    content: string,
    reasoningContent: string,
    reasoningDetails: readonly ReasoningDetailsElement[] = [],
): KimiMessage {
    const wireDetails = reasoningDetailsToWire(reasoningDetails);
    return {
        role: 'assistant',
        content,
        partial: true,
        ...(reasoningContent.length > 0 ? { reasoning_content: reasoningContent } : {}),
        ...(wireDetails.length > 0 ? { reasoning_details: wireDetails } : {}),
    };
}

/**
 * Replaces every image part in the request with a text marker so the body
 * fits the provider's size cap. Returns null when the request carries no
 * images (nothing to degrade). Used for the degraded-media retry on
 * "request body too large" rejections (kimi-code commit 1bf2c9afe).
 */
export function stripImagesToMarkers<T extends { messages: KimiMessage[] }>(request: T): T | null {
    let stripped = 0;
    const messages = request.messages.map((msg) => {
        if (!Array.isArray(msg.content)) return msg;
        let hasImage = false;
        const parts: KimiContentPart[] = msg.content.map((part) => {
            if (part.type === 'image_url') {
                hasImage = true;
                stripped++;
                return { type: 'text' as const, text: '[image removed: request exceeded the API body size limit]' };
            }
            return part;
        });
        return hasImage ? { ...msg, content: parts } : msg;
    });
    if (stripped === 0) return null;
    return { ...request, messages };
}
