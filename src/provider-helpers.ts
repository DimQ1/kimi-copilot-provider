import * as vscode from 'vscode';
import { normalizeKimiToolSchema } from './kimi-schema';
import { DEFAULT_MAX_BODY_BYTES, formatBytes } from './context-tracker';
import type { KimiContentPart, KimiMessage, KimiTool, KimiToolCall, ModelDefaults, ModelConfigOverride } from './types';

export const MAX_TOOL_NAME_CHARS = 1024;
export const MAX_TOOL_DESCRIPTION_CHARS = 64 * 1024;
export const MAX_TOOL_SCHEMA_BYTES = 256 * 1024;
export const MAX_TOTAL_TOOL_BYTES = 1024 * 1024;
export const DEFAULT_DYNAMIC_TOOL_THRESHOLD = 32;
export const DEFAULT_DYNAMIC_TOOL_MAX_COUNT = 32;
export const DEFAULT_DYNAMIC_TOOL_MAX_BYTES = 256 * 1024;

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

export function convertMessages(
    messages: readonly vscode.LanguageModelChatRequestMessage[],
): KimiMessage[] {
    const result: KimiMessage[] = [];
    let imagePayloadBytes = 0;

    for (const message of messages) {
        const role = roleToString(message.role);
        const contentParts: KimiContentPart[] = [];
        const toolCalls: KimiToolCall[] = [];
        const toolResults: Array<{ callId: string; content: string }> = [];

        for (const part of message.content) {
            if (part instanceof vscode.LanguageModelTextPart) {
                contentParts.push({ type: 'text', text: part.value });
            } else if (isLanguageModelDataPart(part)) {
                if (part.mimeType.startsWith('image/')) {
                    if (!isSupportedImageMimeType(part.mimeType)) {
                        // Refuse formats the API rejects — forwarding them would
                        // poison the session with a repeating 400 on every turn.
                        throw new vscode.LanguageModelError(
                            `Unsupported image format "${part.mimeType}". The Kimi API accepts only PNG, JPEG, GIF, and WebP. Convert the image and try again.`,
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
                    content: toolContentParts.length > 0 ? toolContentParts.join('\n') : JSON.stringify(part.content),
                });
            }
        }

        if (role === 'assistant') {
            const textContent = contentParts
                .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
                .map((part) => part.text)
                .join('');
            if (textContent || toolCalls.length > 0) {
                const msg: KimiMessage = {
                    role: 'assistant',
                    content: textContent || '',
                };
                if (toolCalls.length > 0) {
                    msg.tool_calls = toolCalls;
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
 * HEIC, BMP, TIFF, ICO) are rejected by the API with HTTP 400 — and because
 * the image stays in the chat history, the 400 repeats on every later turn,
 * poisoning the session. Mirrors kimi-code commit db61c9e2d: refuse early.
 */
export const SUPPORTED_IMAGE_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/gif',
    'image/webp',
]);
/** Keep base64 image expansion below the API body cap and avoid large temporary strings. */
export const MAX_IMAGE_PAYLOAD_BYTES = Math.floor(DEFAULT_MAX_BODY_BYTES * 0.75);

export function isSupportedImageMimeType(mimeType: string): boolean {
    return SUPPORTED_IMAGE_MIME_TYPES.has(mimeType.toLowerCase());
}

/**
 * Builds the partial assistant message that makes the Kimi API resume a
 * truncated reply (Partial Mode): role=assistant + partial=true with the
 * already-streamed content as the prefix. Thinking models additionally get
 * their accumulated reasoning echoed back via reasoning_content.
 */
export function buildPartialContinuationMessage(content: string, reasoningContent: string): KimiMessage {
    return {
        role: 'assistant',
        content,
        partial: true,
        ...(reasoningContent.length > 0 ? { reasoning_content: reasoningContent } : {}),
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

/**
 * Resolves the effective reasoning effort for a request.
 * Precedence: Copilot Chat UI options > per-model config > model default.
 * Maps common UI values to Kimi K3's accepted low/high/max values.
 */
export function resolveReasoningEffort(
    modelOptions: { readonly [name: string]: unknown } | undefined,
    modelDefaults: ModelDefaults | undefined,
    modelConfig: ModelConfigOverride,
): 'low' | 'high' | 'max' {
    const raw =
        modelOptions?.reasoning_effort ??
        modelOptions?.reasoningEffort ??
        modelConfig.reasoningEffort ??
        modelDefaults?.reasoningEffort ??
        'max';

    switch (String(raw).toLowerCase()) {
        case 'low':
        case 'minimum':
        case 'light':
        case 'none':
            return 'low';
        case 'medium':
        case 'normal':
            return 'high';
        case 'high':
            return 'high';
        case 'max':
        case 'ultra':
        case 'xhigh':
        case 'maximum':
            return 'max';
        default:
            return 'max';
    }
}

export function resolveReasoningEffortFromOptions(
    options: vscode.ProvideLanguageModelChatResponseOptions,
    modelDefaults: ModelDefaults | undefined,
    modelConfig: ModelConfigOverride,
    supportedEfforts?: readonly ('low' | 'high' | 'max')[],
): 'low' | 'high' | 'max' {
    // Copilot Chat passes user-selected configuration values (e.g. from the
    // Thinking Effort picker) through `modelConfiguration` or `configuration`.
    const extendedOptions = options as unknown as {
        modelConfiguration?: { readonly [key: string]: unknown };
        configuration?: { readonly [key: string]: unknown };
    };
    const configured =
        extendedOptions.modelConfiguration?.reasoningEffort ??
        extendedOptions.configuration?.reasoningEffort;
    const resolved = resolveReasoningEffort(
        configured !== undefined ? { reasoningEffort: configured } : options.modelOptions,
        modelDefaults,
        modelConfig,
    );
    if (supportedEfforts && supportedEfforts.length > 0 && !supportedEfforts.includes(resolved)) {
        return supportedEfforts[0];
    }
    return resolved;
}

export interface DynamicToolSelectionOptions {
    enabled: boolean;
    maxCount: number;
    maxBytes: number;
}

export interface DynamicToolSelection {
    topLevelTools: KimiTool[] | undefined;
    dynamicTools: KimiTool[];
    loadedCount: number;
}

/**
 * Selects a small, relevant tool batch without inventing a provider-side
 * `search_tools` execution contract. The VS Code host still owns execution;
 * Kimi only receives the selected declarations.
 *
 * NOTE: this is a keyword-scored approximation of the kimi-code progressive
 * disclosure protocol (`<tools_added>` announcements + the `select_tools`
 * load-by-exact-name builtin). We cannot implement the full protocol here
 * because the VS Code host owns tool execution and the extension cannot
 * inject a synthetic tool the host will honor. Do not "align" this with
 * kimi-code's agent-core implementation — the constraints differ.
 */
export function selectDynamicTools(
    tools: KimiTool[] | undefined,
    messages: readonly KimiMessage[],
    options: DynamicToolSelectionOptions,
): DynamicToolSelection {
    if (!tools || tools.length === 0) {
        return { topLevelTools: undefined, dynamicTools: [], loadedCount: 0 };
    }
    if (!options.enabled || tools.length <= DEFAULT_DYNAMIC_TOOL_THRESHOLD) {
        return { topLevelTools: tools, dynamicTools: [], loadedCount: 0 };
    }

    const query = messages
        .filter((message) => message.role === 'user')
        .slice(-4)
        .map((message) => typeof message.content === 'string'
            ? message.content
            : (message.content ?? [])
                .filter((part) => part.type === 'text')
                .map((part) => part.text)
                .join(' '))
        .join(' ')
        .toLowerCase();
    const terms = new Set(query.match(/[a-z0-9_:-]{2,}/gi)?.map((term) => term.toLowerCase()) ?? []);

    const ranked = tools.map((tool, index) => {
        const searchable = [
            tool.function.name,
            tool.function.description ?? '',
            JSON.stringify(tool.function.parameters ?? {}),
        ].join(' ').toLowerCase();
        let score = 0;
        for (const term of terms) {
            if (searchable.includes(term)) {
                score += tool.function.name.toLowerCase().includes(term) ? 4 : 1;
            }
        }
        return { tool, index, score };
    });
    ranked.sort((left, right) => right.score - left.score || left.index - right.index);

    const toKimiTool = (tool: KimiTool): KimiTool => ({
        ...tool,
        function: {
            ...tool.function,
            description: tool.function.description ?? '',
            parameters: tool.function.parameters ?? {
                type: 'object',
                properties: {},
            },
        },
    });

    // Relevant tools first; zero-score candidates only fill a bounded
    // fallback batch when nothing matched at all, so irrelevant
    // inventories do not leak arbitrary first-N definitions.
    const matches = ranked.filter((candidate) => candidate.score > 0);
    const pool = matches.length > 0 ? matches : ranked.slice(0, 8);

    const selected: KimiTool[] = [];
    const selectedNames = new Set<string>();
    let bytes = 0;
    for (const candidate of pool) {
        if (selected.length >= Math.max(1, Math.floor(options.maxCount))) break;
        if (selectedNames.has(candidate.tool.function.name)) continue;
        const dynamicTool = toKimiTool(candidate.tool);
        const candidateBytes = Buffer.byteLength(JSON.stringify(dynamicTool), 'utf8');
        if (selected.length > 0 && bytes + candidateBytes > options.maxBytes) continue;
        selected.push(dynamicTool);
        selectedNames.add(dynamicTool.function.name);
        bytes += candidateBytes;
    }

    if (selected.length === 0) {
        selected.push(toKimiTool(ranked[0].tool));
    }
    return {
        topLevelTools: undefined,
        dynamicTools: selected,
        loadedCount: selected.length,
    };
}

export function convertTools(
    toolCallingCapability: boolean | undefined,
    tools: readonly vscode.LanguageModelChatTool[] | undefined,
): KimiTool[] | undefined {
    if (!toolCallingCapability || !tools || tools.length === 0) {
        return undefined;
    }
    const converted: KimiTool[] = [];
    let totalBytes = 0;
    for (const tool of tools) {
        if (tool.name.length > MAX_TOOL_NAME_CHARS) {
            throw new vscode.LanguageModelError(
                `Tool name "${tool.name.slice(0, 80)}" exceeds the ${MAX_TOOL_NAME_CHARS}-character provider limit.`,
            );
        }
        if (tool.description.length > MAX_TOOL_DESCRIPTION_CHARS) {
            throw new vscode.LanguageModelError(
                `Description for tool "${tool.name}" exceeds the ${MAX_TOOL_DESCRIPTION_CHARS}-character provider limit.`,
            );
        }
        const rawParams = tool.inputSchema as Record<string, unknown> | undefined;
        const parameters =
            rawParams !== undefined && Object.keys(rawParams).length > 0
                ? normalizeKimiToolSchema(rawParams)
                : undefined;
        const convertedTool: KimiTool = {
            type: 'function' as const,
            function: {
                name: tool.name,
                description: tool.description,
                parameters,
            },
        };
        const schemaBytes = parameters === undefined
            ? 0
            : Buffer.byteLength(JSON.stringify(parameters), 'utf8');
        if (schemaBytes > MAX_TOOL_SCHEMA_BYTES) {
            throw new vscode.LanguageModelError(
                `Schema for tool "${tool.name}" is ${formatBytes(schemaBytes)}, above the ${formatBytes(MAX_TOOL_SCHEMA_BYTES)} provider limit.`,
            );
        }
        const toolBytes = Buffer.byteLength(JSON.stringify(convertedTool), 'utf8');
        totalBytes += toolBytes;
        if (totalBytes > MAX_TOTAL_TOOL_BYTES) {
            throw new vscode.LanguageModelError(
                `Combined tool definitions exceed the ${formatBytes(MAX_TOTAL_TOOL_BYTES)} provider limit.`,
            );
        }
        converted.push(convertedTool);
    }
    return converted;
}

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
