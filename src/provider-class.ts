import * as vscode from 'vscode';
import OpenAI from 'openai';
import { KimiApiClient } from './api-client';
import { ConfigurationManager } from './config';
import { DEFAULT_MAX_BODY_BYTES, SessionContextTracker, formatBytes, measureKimiRequestBodyBytes } from './context-tracker';
import { MODELS, toChatInfo } from './models';
import { fetchKimiModels } from './models-client';
import { KimiRequestBuilder } from './request-builder';
import { getRequestPolicy, detectRequestPolicy } from './request-policy';
import { transliterateMessages } from './transliterate';
import { UsageTracker } from './usage';
import { ModelRegistry } from './model-registry';
import { mergeReasoningDetails, ReasoningKeyDialect, type ReasoningDetailsElement } from './reasoning-key';
import { normalizeToolCallIds } from './tool-call-id';
import type { KimiMessage, KimiRequest, KimiTool } from './types';
import {
    completeOpenAIResponse,
    streamOpenAIResponse,
    type StreamOutcome,
} from './response-streaming';
import { resolveReasoningEffortFromOptions } from './reasoning-effort';
import { selectDynamicTools, convertTools } from './tool-selection';
import {
    buildPartialContinuationMessage,
    convertMessages,
    extractTextContent,
    stripImagesToMarkers,
} from './provider-helpers';

// ═══════════════════════════════════════════════════════════════════════
// Constants
// ═══════════════════════════════════════════════════════════════════════

const DEFAULT_MODELS_ENDPOINT = 'https://api.kimi.com/coding/v1/models';
// Streaming tool-call caps live in streaming-tool-call.ts (single source of
// truth); the provider.ts barrel re-exports them from there.
export const MAX_NON_STREAMING_OUTPUT_TOKENS = 65_536;
const MAX_RETAINED_DIAGNOSTIC_CHARS = 4096;

/**
 * Appended to the system prompt when the transliterate optimizer is on.
 * When the user enabled transliteration, the request is sent transliterated
 * to Latin — so the reply must always be in proper Russian (Cyrillic), never
 * mirrored transliteration. Appended as a strong, explicit instruction.
 */
const TRANSLITERATE_REPLY_INSTRUCTION =
    'CRITICAL LANGUAGE RULE: reply on russian language. The user has enabled Cyrillic transliteration for their messages, so you will receive Russian text written in Latin (transliterated) characters. Regardless of this, you MUST always write your entire reply in proper Russian using Cyrillic characters. NEVER answer in transliterated (Latin) Russian — always respond in correct Cyrillic Russian.';

// ═══════════════════════════════════════════════════════════════════════
// Provider class — implements the non-generic LanguageModelChatProvider
// ═══════════════════════════════════════════════════════════════════════

export class KimiChatProvider implements vscode.LanguageModelChatProvider {

    private readonly _onDidChange = new vscode.EventEmitter<void>();
    readonly onDidChangeLanguageModelChatInformation = this._onDidChange.event;

    private readonly outputChannel: vscode.LogOutputChannel;
    private readonly disposables: vscode.Disposable[] = [];
    /** Guards against repeatedly triggering compaction within one session. */
    private autoCompactTriggered = false;
    private lastCatalogRefresh: {
        kind: 'idle' | 'ok' | 'error';
        message: string;
        timestamp?: string;
        endpoint?: string;
        modelCount?: number;
    } = { kind: 'idle', message: 'No refresh attempt has been made yet.' };
    private lastRequest: {
        kind: 'idle' | 'ok' | 'error';
        message: string;
        timestamp?: string;
        modelId?: string;
        apiModelId?: string;
        endpoint?: string;
    } = { kind: 'idle', message: 'No requests have been sent yet.' };
    /**
     * Per-endpoint reasoning-field dialect: learns which wire key the server
     * uses (reasoning_content / reasoning / reasoning_details) and echoes
     * thinking back under the same key. Persistent across requests — mirrors
     * kimi-code's shared ReasoningKeyDialect per provider instance.
     */
    private readonly reasoningDialect = new ReasoningKeyDialect();
    private modelRefreshInFlight: Promise<void> | undefined;

    constructor(
        private readonly configManager: ConfigurationManager,
        private readonly usageTracker: UsageTracker,
        private readonly modelRegistry: ModelRegistry,
    ) {
        this.outputChannel = vscode.window.createOutputChannel('Kimi Copilot', { log: true });

        // Watch for API key / config changes and refresh the model picker.
        this.disposables.push(
            configManager.onDidChange(() => {
                this.outputChannel.info('Configuration changed, refreshing model picker');
                this._onDidChange.fire();
            }),
        );
    }

    /** Force Copilot Chat to re-query model information. */
    refreshModelPicker(): void {
        this._onDidChange.fire();
    }

    private updateCatalogRefreshState(
        kind: 'ok' | 'error',
        message: string,
        endpoint: string,
        modelCount?: number,
    ): void {
        this.lastCatalogRefresh = {
            kind,
            message: truncateRetainedText(message),
            timestamp: new Date().toISOString(),
            endpoint,
            modelCount,
        };
    }

    private updateRequestState(
        kind: 'ok' | 'error',
        message: string,
        modelId: string,
        apiModelId: string,
        endpoint: string,
    ): void {
        this.lastRequest = {
            kind,
            message: truncateRetainedText(message),
            timestamp: new Date().toISOString(),
            modelId,
            apiModelId,
            endpoint,
        };
    }

    async getDiagnosticsReport(): Promise<string> {
        const apiKey = await this.configManager.getApiKey();
        const selectedModelId = this.configManager.getModel();
        const modelInfo = this.modelRegistry.findById(selectedModelId);
        const apiModelId = this.configManager.getApiModelId(selectedModelId);
        const modelConfig = this.configManager.getModelConfig(selectedModelId);
        const modelDefaults = this.modelRegistry.getDefaults(selectedModelId);
        const capabilities = this.modelRegistry.getCapabilities(selectedModelId);
        const endpoint = this.configManager.getEndpoint();
        const serverModels = this.configManager.getServerModels() ?? [];
        const catalogSummary = this.lastCatalogRefresh.kind === 'idle'
            ? this.lastCatalogRefresh.message
            : `${this.lastCatalogRefresh.kind.toUpperCase()} — ${this.lastCatalogRefresh.message}`;
        const requestSummary = this.lastRequest.kind === 'idle'
            ? this.lastRequest.message
            : `${this.lastRequest.kind.toUpperCase()} — ${this.lastRequest.message}`;

        const nextSteps: string[] = [];
        if (!apiKey) {
            nextSteps.push('Set an API key with "Kimi Copilot: Set API Key".');
        }
        if (this.lastCatalogRefresh.kind === 'error') {
            nextSteps.push('Check the endpoint and API key; the /models refresh failed.');
        }
        if (this.lastRequest.kind === 'error') {
            nextSteps.push('Inspect the last request error and verify the selected model override.');
        }
        if (!modelInfo) {
            nextSteps.push('Select a registered model from the picker or refresh the provider.');
        }
        if (nextSteps.length === 0) {
            nextSteps.push('No immediate action required.');
        }

        return [
            'Kimi Copilot BYOK diagnostics',
            '',
            `- Timestamp: ${new Date().toISOString()}`,
            `- Selected picker model: ${selectedModelId}`,
            `- Effective API model id: ${apiModelId}`,
            `- API key: ${apiKey ? 'configured (stored securely)' : 'not configured'}`,
            `- Endpoint: ${endpoint}`,
            `- Model catalog refresh: ${catalogSummary}`,
            `- Cached server models: ${serverModels.length}`,
            `- Model defaults: temperature=${modelDefaults?.temperature ?? 'default'}, topP=${modelDefaults?.topP ?? 'default'}, thinking=${modelDefaults?.thinking?.type ?? 'default'}, reasoningEffort=${modelDefaults?.reasoningEffort ?? 'default'}, requestPolicy=${modelDefaults?.requestPolicy ?? 'default'}`,
            `- Model config overrides: toolCalling=${modelConfig.toolCalling ?? 'inherit'}, thinking=${modelConfig.thinking?.type ?? 'inherit'}, reasoningEffort=${modelConfig.reasoningEffort ?? 'inherit'}, overrideModelId=${modelConfig.overrideModelId ?? 'none'}, maxOutputTokens=${modelConfig.maxOutputTokens ?? 'inherit'}`,
            `- Capabilities: toolCalling=${capabilities?.toolCalling ?? 'unknown'}, imageInput=${capabilities?.imageInput ?? 'unknown'}, thinking=${capabilities?.thinking ?? 'unknown'}`,
            `- Server support flags: supportsThinkingType=${modelInfo?.supportsThinkingType ?? 'unknown'}, serverContextLength=${modelInfo?.serverContextLength ?? 'unknown'}`,
            `- Last request: ${requestSummary}`,
            '',
            'Suggested next steps:',
            ...nextSteps.map((step) => `- ${step}`),
        ].join('\n');
    }

    /** Applies the cached server catalog (survives restarts) to the registry. */
    applyCachedServerModels(): void {
        this.modelRegistry.applyServerCatalog(this.configManager.getServerModels());
    }

    /**
     * Fetches GET /models with the API key and layers the returned
     * per-subscription parameters over the hard-coded registry. On success
     * the catalog is cached and the picker is refreshed; on any failure the
     * hard-coded/cached values stay in effect. Safe to fire-and-forget.
     */
    async refreshModelsFromServer(): Promise<void> {
        if (this.modelRefreshInFlight) return this.modelRefreshInFlight;
        const refresh = this.refreshModelsFromServerOnce().finally(() => {
            if (this.modelRefreshInFlight === refresh) {
                this.modelRefreshInFlight = undefined;
            }
        });
        this.modelRefreshInFlight = refresh;
        return refresh;
    }

    private async refreshModelsFromServerOnce(): Promise<void> {
        const apiKey = await this.configManager.getApiKey();
        const endpoint = this.deriveModelsEndpoint();
        if (!apiKey) {
            this.updateCatalogRefreshState('error', 'API key not configured.', endpoint);
            this.outputChannel.info('Skipping /models refresh: API key not set');
            return;
        }
        const result = await fetchKimiModels(apiKey, endpoint, this.configManager.getTimeout());
        if (result.kind !== 'ok') {
            this.updateCatalogRefreshState('error', result.message, endpoint);
            this.outputChannel.warn(
                `Failed to refresh model catalog from ${endpoint}: ${result.message}`,
            );
            return;
        }
        this.modelRegistry.applyServerCatalog(result.models);
        await this.configManager.setServerModels([...result.models]);
        this.updateCatalogRefreshState('ok', `Refreshed ${result.models.length} models from the server.`, endpoint, result.models.length);
        this.outputChannel.info(
            `Model catalog refreshed from server (${result.models.length} models): ` +
            result.models.map((m) => `${m.id} ctx=${m.contextLength}`).join(', '),
        );
        this._onDidChange.fire();
    }

    /** Derives the /models endpoint from the configured chat endpoint. */
    private deriveModelsEndpoint(): string {
        const endpoint = this.configManager.getEndpoint();
        if (endpoint.endsWith('/chat/completions')) {
            return endpoint.slice(0, -'/chat/completions'.length) + '/models';
        }
        return DEFAULT_MODELS_ENDPOINT;
    }

    // ── Model information ──────────────────────────────────────────

    async provideLanguageModelChatInformation(
        _options: vscode.PrepareLanguageModelChatModelOptions,
        _token: vscode.CancellationToken,
    ): Promise<vscode.LanguageModelChatInformation[]> {
        // Always return models — the `silent` flag means "don't prompt for credentials",
        // not "don't report models". The official sample ignores it entirely.
        const hasApiKey = !!(await this.configManager.getApiKey());
        return this.modelRegistry.getAll().map((model) => toChatInfo(model, hasApiKey, this.configManager.getModelConfig(model.id)));
    }

    // ── Chat response ──────────────────────────────────────────────

    async provideLanguageModelChatResponse(
        modelInfo: vscode.LanguageModelChatInformation,
        messages: readonly vscode.LanguageModelChatRequestMessage[],
        options: vscode.ProvideLanguageModelChatResponseOptions,
        progress: vscode.Progress<vscode.LanguageModelResponsePart>,
        token: vscode.CancellationToken,
    ): Promise<void> {
        await this.doChatRequest(modelInfo, messages, options, progress, token);
    }

    /**
     * Sends a lightweight completion request to verify connectivity and credentials.
     * This is exposed for the "Test Connection" command.
     */
    async testConnection(modelId?: string, token?: vscode.CancellationToken): Promise<void> {
        const targetModel = modelId ?? this.configManager.getModel();
        const modelInfo = MODELS.find((m) => m.id === targetModel);
        if (!modelInfo) {
            throw new vscode.LanguageModelError(`Unknown model: ${targetModel}`);
        }

        const fakeProgress: vscode.Progress<vscode.LanguageModelResponsePart> = {
            report: () => { /* no-op */ },
        };

        await this.doChatRequest(
            toChatInfo(modelInfo, true, this.configManager.getModelConfig(modelInfo.id)),
            [vscode.LanguageModelChatMessage.User('ping')],
            { toolMode: vscode.LanguageModelChatToolMode.Auto },
            fakeProgress,
            token ?? new vscode.CancellationTokenSource().token,
            { testMode: true },
        );
    }

    private async doChatRequest(
        modelInfo: vscode.LanguageModelChatInformation,
        messages: readonly vscode.LanguageModelChatRequestMessage[],
        options: vscode.ProvideLanguageModelChatResponseOptions,
        progress: vscode.Progress<vscode.LanguageModelResponsePart>,
        token: vscode.CancellationToken,
        extras?: { testMode?: boolean },
    ): Promise<void> {
        const endpoint = this.configManager.getEndpoint();
        const apiKey = await this.configManager.getApiKey();
        const modelName = this.configManager.getApiModelId(modelInfo.id);
        let normalizedMessages: KimiMessage[];
        let tools: KimiTool[] | undefined;
        let request: KimiRequest;

        try {
            if (!apiKey) {
                this.updateRequestState(
                    'error',
                    'Kimi API key is not configured. Run "Kimi Copilot: Set API Key".',
                    modelInfo.id,
                    modelName,
                    endpoint,
                );
                throw new vscode.LanguageModelError(
                    'Kimi API key is not configured. Run "Kimi Copilot: Set API Key".',
                );
            }

            const modelConfig = this.configManager.getModelConfig(modelInfo.id);
            const modelDefaults = this.modelRegistry.getDefaults(modelInfo.id);
            const modelDefinition = this.modelRegistry.findById(modelInfo.id);
            const requestPolicy = detectRequestPolicy(
                modelName,
                modelDefinition?.requestPolicy ?? modelDefaults?.requestPolicy,
            );

            // ── Resolve thinking (with supports_thinking_type guard) ────
            let thinking =
                modelConfig.thinking ??
                this.configManager.getThinking(modelInfo.id) ??
                modelDefaults?.thinking;
            if (thinking?.type === 'disabled' && modelDefinition?.supportsThinkingType === 'only') {
                this.outputChannel.warn(
                    `Model ${modelInfo.id} does not support disabling thinking (supports_thinking_type: "only"); ignoring the override.`,
                );
                thinking = { type: 'enabled' };
            }

            const reasoningEffort = resolveReasoningEffortFromOptions(
                options,
                modelDefaults,
                modelConfig,
                modelDefinition?.reasoningEfforts,
            );

            // ── Resolve thinking keep (echo previous reasoning back to API) ──
            const thinkingKeep = modelConfig.thinkingKeep;

            const maxTokensSetting = this.configManager.getMaxTokens(modelInfo.id);
            const maxOutputTokens = modelConfig.maxOutputTokens ?? this.modelRegistry.getMaxOutputTokens(modelInfo.id);
            const maxTokens = maxTokensSetting > 0
                ? Math.min(maxTokensSetting, 1048576)
                : maxOutputTokens;

            const enableStreaming = extras?.testMode ? false : this.configManager.getEnableStreaming();
            const memorySafeMaxTokens = enableStreaming
                ? maxTokens
                : Math.min(maxTokens, MAX_NON_STREAMING_OUTPUT_TOKENS);
            if (!enableStreaming && memorySafeMaxTokens < maxTokens && !extras?.testMode) {
                this.outputChannel.warn(
                    `Non-streaming output budget capped at ${MAX_NON_STREAMING_OUTPUT_TOKENS.toLocaleString('en-US')} tokens to avoid buffering an oversized completion in the extension host.`,
                );
            }
            const transliterate = this.configManager.getTransliterate(modelInfo.id);
            let systemPrompt = this.configManager.getSystemPrompt(modelInfo.id);
            if (transliterate) {
                const replyInstruction =
                    this.configManager.getTransliterateSystemPrompt(modelInfo.id) ??
                    TRANSLITERATE_REPLY_INSTRUCTION;
                systemPrompt = `${systemPrompt}\n\n${replyInstruction}`;
            }

            const capabilities = this.modelRegistry.getCapabilities(modelInfo.id);
            const toolCallingEnabled = modelConfig.toolCalling ?? capabilities?.toolCalling ?? false;

            // ── Convert messages ────────────────────────────────────────
            // thinkingKeep 'all' promises the API the previous reasoning, so the
            // history has to carry it back (see convertMessages).
            const allMessages = convertMessages(messages, thinkingKeep === 'all');
            if (systemPrompt.trim().length > 0 && !allMessages.some((m) => m.role === 'system')) {
                allMessages.unshift({ role: 'system', content: systemPrompt });
            }

            if (transliterate) {
                const changed = transliterateMessages(allMessages);
                if (changed > 0) {
                    this.outputChannel.info(`Transliterate: converted Cyrillic content in ${changed} message(s).`);
                }
            }

            // ── Normalize tool call IDs for Kimi API (max 64 chars) ──────
            normalizedMessages = normalizeToolCallIds(allMessages);

            // ── Select tools BEFORE context estimation so top-level tool ──
            // schemas are counted in the token/body estimate (kimi-code
            // commit c0b61c6e5 counts the full request, not just messages).
            const availableTools = convertTools(toolCallingEnabled, options.tools, (toolName, repair) =>
                this.outputChannel.warn(
                    `Tool "${toolName}" declares ${repair.dropped} values of mixed JSON types at ${repair.path}; ` +
                        `Kimi tool schemas support a single type per property, so the constraint was dropped.`,
                ),
            );
            const dynamicToolSelection = selectDynamicTools(
                availableTools,
                normalizedMessages,
                {
                    enabled: this.configManager.getDynamicToolLoading(),
                    maxCount: this.configManager.getDynamicToolMaxCount(),
                    maxBytes: this.configManager.getDynamicToolMaxBytes(),
                },
            );
            tools = dynamicToolSelection.topLevelTools;
            if (dynamicToolSelection.dynamicTools.length > 0) {
                normalizedMessages = [
                    ...normalizedMessages,
                    {
                        role: 'system',
                        tools: dynamicToolSelection.dynamicTools,
                    },
                ];
            }
            if (dynamicToolSelection.loadedCount > 0) {
                this.outputChannel.info(
                    `Dynamic tools: selected ${dynamicToolSelection.loadedCount}/${availableTools?.length ?? 0} definitions for this request.`,
                );
            }

            // ── Context estimation (full-request basis: messages + tools) ──
            const tracker = new SessionContextTracker({
                maxInputTokens: modelConfig.maxInputTokens ?? modelInfo.maxInputTokens,
                singleRequestLimit: modelDefinition?.singleRequestLimit,
                multiTierContext: modelDefinition?.multiTierContext,
                serverContextLength: modelDefinition?.serverContextLength,
                warningThreshold: this.configManager.getContextWarningThreshold(),
                errorThreshold: this.configManager.getContextErrorThreshold(),
                plan: this.configManager.getPlan(),
            });
            const estimate = tracker.estimate(normalizedMessages, tools);
            this.outputChannel.info(
                `Context estimate: ~${estimate.tokens.toLocaleString('en-US')} / ${estimate.limit.toLocaleString('en-US')} tokens (${Math.round(estimate.ratio * 100)}%), per-request cap ${tracker.getRequestLimit().toLocaleString('en-US')}, body ~${formatBytes(estimate.bodyBytes)} / ${formatBytes(DEFAULT_MAX_BODY_BYTES)} (${Math.round(estimate.byteRatio * 100)}%)`,
            );
            try {
                tracker.check(normalizedMessages, tools);
            } catch (err) {
                this.usageTracker.setContextStats(estimate);
                this.triggerAutoCompact('local', true);
                throw err;
            }
            if (estimate.status === 'critical') {
                this.outputChannel.warn(
                    'The context is almost full. Consider starting a new chat session or running "/compact" soon.',
                );
            }
            this.usageTracker.setContextStats(estimate);

            // ── Clamp max completion tokens against remaining context ─────
            // Mirrors kimi-code's completion budget: cap = min(requested, window - used).
            // Prevents the API from rejecting the request because requested output
            // tokens + estimated input tokens exceed the model's context window.
            const remainingContext = estimate.limit - estimate.tokens;
            const clampedMaxTokens = extras?.testMode
                ? 1
                : Math.max(1, Math.min(memorySafeMaxTokens, remainingContext));
            if (clampedMaxTokens < memorySafeMaxTokens && !extras?.testMode) {
                const reductionPct = Math.round((1 - clampedMaxTokens / memorySafeMaxTokens) * 100);
                this.outputChannel.info(
                    `Completion budget clamped: ${maxTokens.toLocaleString('en-US')} → ${clampedMaxTokens.toLocaleString('en-US')} (context window ${estimate.limit.toLocaleString('en-US')} − estimated ${estimate.tokens.toLocaleString('en-US')} input = ${remainingContext.toLocaleString('en-US')} remaining, −${reductionPct}%)`,
                );

                // If clamping cut more than 50% of the requested output budget,
                // the context is too full for a meaningful response — trigger
                // compaction so the NEXT request has room. The current request
                // still goes through with the clamped budget.
                if (reductionPct > 50) {
                    this.outputChannel.warn(
                        `Completion budget cut by ${reductionPct}% — context is nearly full; triggering auto-compact for the next request.`,
                    );
                    this.triggerAutoCompact('local', true);
                }
            }

            const requestPolicyStrategy = getRequestPolicy(requestPolicy);

            const builder = new KimiRequestBuilder(modelInfo.id, modelName)
                .withMessages(normalizedMessages)
                .withStreaming(enableStreaming, enableStreaming)
                .withMaxTokens(clampedMaxTokens)
                .withModelConfig(modelConfig)
                .withModelDefaults(modelDefaults)
                .withGlobalSettings(this.configManager)
                .withThinking(thinking)
                .withReasoningEffort(reasoningEffort)
                .withThinkingKeep(thinkingKeep)
                .withRequestPolicy(requestPolicyStrategy.label as 'k2' | 'k3')
                .withToolCalling(toolCallingEnabled, tools)
                .withSystemPrompt(systemPrompt)
                .withTransliterate(transliterate);

            request = builder.build();
            const requestBodyBytes = measureKimiRequestBodyBytes(request);
            if (requestBodyBytes >= DEFAULT_MAX_BODY_BYTES) {
                throw new vscode.LanguageModelError(
                    `Kimi request-size limit exceeded after including tool schemas and request parameters: ${formatBytes(requestBodyBytes)}. Remove tools, attachments, or conversation history; the API limit is ${formatBytes(DEFAULT_MAX_BODY_BYTES)}.`,
                );
            }
        } catch (err) {
            this.outputChannel.error(`Request setup failed: ${formatErrorForLog(err)}`);
            const message = err instanceof Error ? err.message : String(err);
            this.updateRequestState(
                'error',
                message,
                modelInfo.id,
                modelName,
                endpoint,
            );
            throw new vscode.LanguageModelError(message, { cause: err });
        }

        // ── Send via Facade ─────────────────────────────────────────
        const apiClient = new KimiApiClient(apiKey, endpoint, {
            timeoutMs: this.configManager.getTimeout(),
            maxRetries: this.configManager.getMaxRetries(),
            retryBaseDelayMs: this.configManager.getRetryBaseDelayMs(),
            retryMaxDelayMs: this.configManager.getRetryMaxDelayMs(),
            // Retry once on context overflow: compact first, then the retry
            // has room to succeed. Mirrors kimi-code's retryable context.overflow.
            onContextOverflow: () => {
                this.outputChannel.warn('Context overflow from API — compacting before retry.');
                this.triggerAutoCompact('api', false);
            },
            // Retry once on "body too large": strip images to text markers so
            // the degraded request fits the provider's body cap.
            // Mirrors kimi-code's degraded-media resend (commit 1bf2c9afe).
            onRequestTooLarge: (req) => {
                const degraded = stripImagesToMarkers(req);
                if (!degraded) return null;
                this.outputChannel.warn(
                    'Request body too large — resending with images replaced by text markers.',
                );
                void vscode.window.showWarningMessage(
                    'Kimi Copilot: the request was too large, so attached images were removed and the request was retried.',
                );
                return degraded;
            },
            // Surface retry progress ("attempt N of M") so a failed request
            // does not look unresponsive — mirrors kimi-code web's working
            // status during automatic retries (release 0.34.0, PR #2697).
            onRetry: (info) => {
                const delaySec = (info.delayMs / 1000).toFixed(1);
                const reasonLabel = info.reason === 'transient-error'
                    ? 'transient API error'
                    : info.reason === 'degraded-media'
                        ? 'retrying without images'
                        : 'retrying after context compaction';
                const message = `Retrying Kimi request (attempt ${info.attempt} of ${info.maxAttempts}) in ${delaySec}s — ${reasonLabel}.`;
                this.outputChannel.warn(message);
                vscode.window.setStatusBarMessage(`Kimi: retry ${info.attempt}/${info.maxAttempts} in ${delaySec}s`, info.delayMs);
            },
        });

        this.outputChannel.info(
            `→ ${normalizedMessages.length} messages + ${tools?.length ?? 0} tools → ${endpoint} (model: ${modelName})`,
        );

        const startTime = Date.now();

        try {
            const maxContinuations = extras?.testMode ? 0 : this.configManager.getAutoContinueMaxContinuations();
            let continuationCount = 0;
            let continuationContent = '';
            let continuationReasoning = '';
            let continuationDetails: ReasoningDetailsElement[] = [];

            for (;;) {
                const chatResult = await apiClient.chat(request, token);
                let outcome: StreamOutcome | undefined;
                try {

                    // Log trace-id for request diagnostics (available from response headers
                    // before the stream body, via the OpenAI SDK's withResponse()).
                    if (chatResult.traceId) {
                        this.outputChannel.info(`trace-id: ${chatResult.traceId}`);
                    }

                    const networkTime = Date.now() - startTime;

                    if (chatResult.isStream) {
                        outcome = await streamOpenAIResponse(
                            chatResult.data as AsyncIterable<OpenAI.Chat.ChatCompletionChunk>,
                            progress,
                            token,
                            this.outputChannel,
                            this.usageTracker,
                            this.reasoningDialect,
                            chatResult.signal,
                        );
                        this.outputChannel.info(
                            `← stream done: TTFT ${outcome.ttftMs}ms, decode ${outcome.streamDurationMs}ms, ${outcome.chunkCount} chunks, network ${networkTime}ms, total ${Date.now() - startTime}ms`,
                        );
                    } else {
                        await completeOpenAIResponse(
                            chatResult.data as OpenAI.Chat.Completions.ChatCompletion,
                            progress,
                            this.outputChannel,
                            this.usageTracker,
                            this.reasoningDialect,
                        );
                        this.outputChannel.info(`← completed in ${Date.now() - startTime}ms (non-streaming)`);
                    }
                } finally {
                    chatResult.dispose();
                }

                // ── Auto-continue truncated replies via Kimi Partial Mode ──
                // When the reply was cut off by the output budget
                // (finish_reason: "length"), resend the accumulated reply as a
                // partial assistant message so the model resumes where it
                // stopped. Text replies only: tool-call turns are never
                // continued because resuming mid-arguments corrupts the JSON.
                if (
                    !outcome ||
                    outcome.finishReason !== 'length' ||
                    outcome.hadToolCalls ||
                    outcome.content.length === 0 ||
                    continuationCount >= maxContinuations ||
                    token.isCancellationRequested
                ) {
                    // A content-filtered reply is deterministic: retrying the
                    // same request just re-triggers the provider safety filter
                    // (kimi-code commit d96b4a014), so fail fast with a clear
                    // notice instead of continuing or silently returning empty.
                    if (outcome?.finishReason === 'content_filter') {
                        this.outputChannel.warn(
                            'The reply was blocked by the provider content filter (finish_reason: content_filter). Rephrase the request or remove the flagged content.',
                        );
                    }
                    if (outcome?.finishReason === 'length') {
                        if (outcome.hadToolCalls) {
                            this.outputChannel.warn(
                                'Reply truncated by output budget during tool calls — auto-continue skipped (tool-call turns cannot be resumed safely).',
                            );
                        } else if (!outcome.hadToolCalls && outcome.content.length > 0 && continuationCount >= maxContinuations && maxContinuations > 0) {
                            this.outputChannel.warn(
                                `Reply still truncated after ${maxContinuations} auto-continuation(s) — giving up. Raise kimiCopilot.autoContinueMaxContinuations or the model's maxOutputTokens.`,
                            );
                        }
                    }
                    break;
                }

                continuationCount++;
                continuationContent += outcome.content;
                continuationReasoning += outcome.reasoningContent;
                continuationDetails = mergeReasoningDetails(continuationDetails, outcome.reasoningDetails);
                this.outputChannel.info(
                    `Auto-continue ${continuationCount}/${maxContinuations}: reply truncated by output budget — resuming via Partial Mode (${continuationContent.length} chars retained as prefix).`,
                );
                request = {
                    ...request,
                    messages: [
                        ...request.messages,
                        buildPartialContinuationMessage(continuationContent, continuationReasoning, continuationDetails),
                    ],
                };
            }

            this.updateRequestState(
                'ok',
                `Request completed successfully for ${modelName} at ${endpoint}.`,
                modelInfo.id,
                modelName,
                endpoint,
            );
        } catch (err) {
            this.outputChannel.error(`Request failed: ${formatErrorForLog(err)}`);
            if (err instanceof vscode.LanguageModelError) {
                this.updateRequestState(
                    'error',
                    err.message,
                    modelInfo.id,
                    modelName,
                    endpoint,
                );
                throw err;
            }
            const message = err instanceof Error ? err.message : String(err);
            if (message.includes('fetch failed') || message.includes('ENOTFOUND') || message.includes('ECONNREFUSED')) {
                throw new vscode.LanguageModelError(
                    `Unable to reach Kimi API at ${endpoint}. Check your network connection and endpoint configuration.`,
                    { cause: err },
                );
            }
            if (message.includes('aborted') || message.includes('AbortError') || (err instanceof Error && err.name === 'AbortError')) {
                throw new vscode.LanguageModelError(
                    'Kimi API request was cancelled or timed out.',
                    { cause: err },
                );
            }
            // Check for context-length overflow from the API client's translated error
            if (message.includes('per-request token limit') || message.includes('context_length_exceeded')) {
                this.outputChannel.warn(
                    'Server rejected the request for context length; refreshing model catalog in the background.',
                );
                void this.refreshModelsFromServer();
                this.triggerAutoCompact('api', true);
            }
            this.updateRequestState(
                'error',
                message,
                modelInfo.id,
                modelName,
                endpoint,
            );
            throw new vscode.LanguageModelError(message, { cause: err });
        }
    }

    // ── Token counting ─────────────────────────────────────────────

    async provideTokenCount(
        _model: vscode.LanguageModelChatInformation,
        text: string | vscode.LanguageModelChatRequestMessage,
        _token: vscode.CancellationToken,
    ): Promise<number> {
        if (typeof text === 'string') {
            return Math.max(1, Math.ceil(text.length / 3.5));
        }
        return Math.max(1, Math.ceil(extractTextContent(text).length / 3.5));
    }

    // ── Cleanup ────────────────────────────────────────────────────

    dispose(): void {
        this.outputChannel.dispose();
        this._onDidChange.dispose();
        this.disposables.forEach((d) => d.dispose());
        this.disposables.length = 0;
    }

    // ── HTTP is now delegated to KimiApiClient (Facade) ────────────
    // fetchWithRetry, fetchWithTimeout, retry/backoff logic, and error
    // mapping live in `src/api-client.ts` and `src/error-handlers.ts`.

    // ── Auto-compact fallback ────────────────────────────────────────

    /**
     * Triggers Copilot Chat compaction (/compact) once per session and warns
     * the user. Controlled by `kimiCopilot.autoCompactOnLimit` (default on).
     *
     * @param reason  What triggered the fallback ('api' = server rejected the
     *                request, 'local' = pre-flight estimate exceeded the cap).
     * @param resend  When true, ask the user to resend the request after
     *                compaction finishes (the rejected request was dropped).
     */
    private triggerAutoCompact(reason: 'api' | 'local', resend: boolean): void {
        if (!this.configManager.getAutoCompactOnLimit()) {
            return;
        }
        if (this.autoCompactTriggered) {
            this.outputChannel.info('Auto-compact already triggered this session; skipping.');
            return;
        }
        this.autoCompactTriggered = true;

        const source =
            reason === 'api'
                ? 'The Kimi API rejected the request because it exceeded the token limit.'
                : 'The request exceeds the per-request token limit.';
        const followUp = resend
            ? ' Resend your message once compaction finishes.'
            : '';
        void vscode.window.showWarningMessage(
            `Kimi Copilot: ${source} Compacting the conversation with /compact…${followUp}`,
        );

        // `github.copilot.chat.compact` is the command registered by the
        // GitHub Copilot Chat extension for its /compact feature. It may be
        // unavailable (extension disabled, older version), so check first.
        void vscode.commands.getCommands(true).then((all) => {
            if (all.includes('github.copilot.chat.compact')) {
                this.outputChannel.warn(
                    `Auto-compact triggered (${reason}): running github.copilot.chat.compact`,
                );
                void vscode.commands.executeCommand('github.copilot.chat.compact');
            } else {
                this.outputChannel.warn(
                    'github.copilot.chat.compact is not available; ask the user to run /compact manually.',
                );
                void vscode.window.showWarningMessage(
                    'Kimi Copilot: automatic compaction is unavailable. Please run "/compact" in the Chat input manually.',
                );
            }
        });
    }

    // ── Error mapping is now delegated to ErrorHandler chain ───────
    // (src/error-handlers.ts). The chain is consumed through
    // KimiApiClient.toLanguageModelError() and
    // KimiApiClient.isContextLengthError().
}

// ═══════════════════════════════════════════════════════════════════════
// Internal helpers
// ═══════════════════════════════════════════════════════════════════════

function truncateRetainedText(value: string): string {
    return value.length <= MAX_RETAINED_DIAGNOSTIC_CHARS
        ? value
        : `${value.slice(0, MAX_RETAINED_DIAGNOSTIC_CHARS)}…`;
}

function formatErrorForLog(error: unknown): string {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return truncateRetainedText(message);
}
