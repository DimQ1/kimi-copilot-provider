import * as assert from 'assert';
import * as vscode from 'vscode';
import { buildKimiRequest } from '../request-policy';
import { resolveReasoningEffort, resolveReasoningEffortFromOptions } from '../reasoning-effort';
import { MODELS, toChatInfo } from '../models';
import { applyServerModels, MAX_SERVER_MODELS, sanitizeServerModels } from '../models-client';
import { ReasoningKeyDialect } from '../reasoning-key';
import { getDefaultApiModelId } from '../config';

suite('Kimi K3 model', () => {
    test('maps picker ids to official Kimi Code API ids', () => {
        assert.strictEqual(getDefaultApiModelId('kimi-k3'), 'k3');
        assert.strictEqual(getDefaultApiModelId('kimi-k3-256k'), 'k3-256k');
        assert.strictEqual(getDefaultApiModelId('kimi-k2.7-code'), 'kimi-for-coding');
        assert.strictEqual(getDefaultApiModelId('kimi-k2.7-code-highspeed'), 'kimi-for-coding-highspeed');
        assert.strictEqual(getDefaultApiModelId('custom-model'), 'custom-model');
    });

    test('is registered with the K3 API contract', () => {
        const model = MODELS.find((item) => item.id === 'kimi-k3');
        assert.ok(model);
        assert.strictEqual(model.requestPolicy, 'k3');
        assert.strictEqual(model.maxInputTokens, 1048576);
        assert.strictEqual(model.maxOutputTokens, 32768);
        assert.strictEqual(model.capabilities.imageInput, true);
        assert.strictEqual(model.defaults?.reasoningEffort, 'max');
        assert.strictEqual(model.singleRequestLimit, 1048576);
        assert.deepStrictEqual(model.multiTierContext, { default: 1048576, allegretto: 1048576 });
    });

    test('builds a K3 request without K2-only parameters', () => {
        const request = buildKimiRequest({
            model: 'kimi-k3',
            messages: [{ role: 'user', content: 'hello' }],
            stream: true,
            requestPolicy: 'k3',
            maxTokens: 32768,
            temperature: 1,
            topP: 0.95,
            presencePenalty: 0,
            frequencyPenalty: 0,
            thinking: { type: 'enabled' },
        });

        assert.strictEqual(request.max_completion_tokens, 32768);
        assert.strictEqual(request.reasoning_effort, 'max');
        assert.strictEqual('max_tokens' in request, false);
        assert.strictEqual('thinking' in request, false);
        assert.strictEqual('temperature' in request, false);
        assert.strictEqual('top_p' in request, false);
        assert.strictEqual('presence_penalty' in request, false);
        assert.strictEqual('frequency_penalty' in request, false);
    });

    test('maps UI reasoning effort values to Kimi values', () => {
        assert.strictEqual(resolveReasoningEffort({ reasoning_effort: 'none' }, undefined, {}), 'low');
        assert.strictEqual(resolveReasoningEffort({ reasoning_effort: 'low' }, undefined, {}), 'low');
        assert.strictEqual(resolveReasoningEffort({ reasoning_effort: 'medium' }, undefined, {}), 'high');
        assert.strictEqual(resolveReasoningEffort({ reasoning_effort: 'high' }, undefined, {}), 'high');
        assert.strictEqual(resolveReasoningEffort({ reasoning_effort: 'max' }, undefined, {}), 'max');
        assert.strictEqual(resolveReasoningEffort({ reasoning_effort: 'ultra' }, undefined, {}), 'max');
        assert.strictEqual(resolveReasoningEffort(undefined, { reasoningEffort: 'high' }, {}), 'high');
        assert.strictEqual(resolveReasoningEffort(undefined, undefined, { reasoningEffort: 'low' }), 'low');
        assert.strictEqual(resolveReasoningEffort(undefined, undefined, {}), 'max');
    });

    test('exposes configurationSchema for Thinking Effort on K3', () => {
        const info = toChatInfo(MODELS.find((m) => m.id === 'kimi-k3')!, true);
        const schema = (info as unknown as { configurationSchema?: { properties?: { reasoningEffort?: { enum: string[] } } } }).configurationSchema;
        assert.ok(schema);
        assert.deepStrictEqual(schema!.properties!.reasoningEffort!.enum, ['low', 'high', 'max']);
    });

    test('does not expose configurationSchema for non-reasoning models', () => {
        const info = toChatInfo(MODELS.find((m) => m.id === 'kimi-k2.7-code')!, true);
        const schema = (info as unknown as { configurationSchema?: unknown }).configurationSchema;
        assert.strictEqual(schema, undefined);
    });

    test('exposes pricing metadata for K3', () => {
        const info = toChatInfo(MODELS.find((m) => m.id === 'kimi-k3')!, true);
        assert.strictEqual(info.inputCost, '$3.00');
        assert.strictEqual(info.outputCost, '$15.00');
        assert.strictEqual(info.cacheCost, '$0.30');
        assert.strictEqual(info.priceCategory, 'medium');
    });

    test('exposes pricing metadata for K2.7 Code', () => {
        const info = toChatInfo(MODELS.find((m) => m.id === 'kimi-k2.7-code')!, true);
        assert.strictEqual(info.inputCost, '$0.95');
        assert.strictEqual(info.outputCost, '$4.00');
        assert.strictEqual(info.cacheCost, '$0.19');
        assert.strictEqual(info.priceCategory, 'low');
    });
});

suite('applyServerModels context limits', () => {
    test('cached server catalogs are bounded and sanitized', () => {
        const sanitized = sanitizeServerModels(Array.from(
            { length: MAX_SERVER_MODELS + 10 },
            (_, index) => ({
                id: `model-${String(index)}${'x'.repeat(400)}`,
                contextLength: 1024,
                supportsReasoning: false,
                supportsImageIn: false,
                supportsVideoIn: false,
                supportsToolUse: true,
            }),
        ));
        assert.strictEqual(sanitized.length, MAX_SERVER_MODELS);
        assert.strictEqual(sanitized[0]!.id.length, 256);
    });

    test('server context_length becomes the source of truth', () => {
        const merged = applyServerModels(MODELS, [
            {
                id: 'k3',
                contextLength: 1048576,
                supportsReasoning: true,
                supportsImageIn: true,
                supportsVideoIn: true,
                supportsToolUse: true,
            },
        ]);
        const k3 = merged.find((m) => m.id === 'kimi-k3');
        assert.ok(k3);
        assert.strictEqual(k3.maxInputTokens, 1048576);
        assert.strictEqual(k3.serverContextLength, 1048576);
        // The per-request cap follows the context window (no fixed cap
        // below it) and is clamped by the server window when smaller.
        assert.strictEqual(k3.singleRequestLimit, 1048576);
        assert.deepStrictEqual(k3.multiTierContext, { default: 1048576, allegretto: 1048576 });
    });

    test('per-request cap shrinks with a smaller server window', () => {
        const merged = applyServerModels(MODELS, [
            {
                id: 'k3',
                contextLength: 131072,
                supportsReasoning: true,
                supportsImageIn: true,
                supportsVideoIn: true,
                supportsToolUse: true,
            },
        ]);
        const k3 = merged.find((m) => m.id === 'kimi-k3');
        assert.ok(k3);
        assert.strictEqual(k3.serverContextLength, 131072);
        assert.strictEqual(k3.singleRequestLimit, 131072);
    });

    test('models without a server entry keep hard-coded limits', () => {
        const merged = applyServerModels(MODELS, [
            {
                id: 'kimi-for-coding',
                contextLength: 262144,
                supportsReasoning: true,
                supportsImageIn: false,
                supportsVideoIn: false,
                supportsToolUse: true,
            },
        ]);
        const k3 = merged.find((m) => m.id === 'kimi-k3');
        assert.ok(k3);
        assert.strictEqual(k3.maxInputTokens, 1048576);
        assert.strictEqual(k3.serverContextLength, undefined);
        assert.strictEqual(k3.singleRequestLimit, 1048576);
    });

    test('server supports_thinking_type and default_effort are applied', () => {
        const merged = applyServerModels(MODELS, [
            {
                id: 'k3',
                contextLength: 1048576,
                supportsReasoning: true,
                supportsImageIn: true,
                supportsVideoIn: true,
                supportsToolUse: true,
                supportsThinkingType: 'only',
                supportEfforts: ['low', 'high', 'max'],
                defaultEffort: 'high',
            },
        ]);
        const k3 = merged.find((m) => m.id === 'kimi-k3');
        assert.ok(k3);
        // Thinking cannot be disabled on this model.
        assert.strictEqual(k3.supportsThinkingType, 'only');
        // The server default_effort wins over the hard-coded 'max'.
        assert.strictEqual(k3.defaults?.reasoningEffort, 'high');
    });

    test('a default_effort outside valid_efforts is ignored', () => {
        const merged = applyServerModels(MODELS, [
            {
                id: 'k3',
                contextLength: 1048576,
                supportsReasoning: true,
                supportsImageIn: true,
                supportsVideoIn: true,
                supportsToolUse: true,
                supportEfforts: ['low', 'high'],
                defaultEffort: 'max',
            },
        ]);
        const k3 = merged.find((m) => m.id === 'kimi-k3');
        assert.ok(k3);
        // 'max' is not in valid_efforts → keep the hard-coded default.
        assert.strictEqual(k3.defaults?.reasoningEffort, 'max');
    });

    test('server effort levels constrain picker and request fallback', () => {
        const merged = applyServerModels(MODELS, [
            {
                id: 'k3',
                contextLength: 1048576,
                supportsReasoning: true,
                supportsImageIn: true,
                supportsVideoIn: true,
                supportsToolUse: true,
                supportEfforts: ['low', 'high'],
                defaultEffort: 'high',
            },
        ]);
        const k3 = merged.find((m) => m.id === 'kimi-k3');
        assert.ok(k3);
        const info = toChatInfo(k3, true);
        const schema = (info as unknown as { configurationSchema?: { properties?: { reasoningEffort?: { enum: string[] } } } }).configurationSchema;
        assert.deepStrictEqual(schema?.properties?.reasoningEffort?.enum, ['low', 'high']);
        assert.strictEqual(
            resolveReasoningEffortFromOptions(
                { modelOptions: { reasoning_effort: 'max' } } as unknown as vscode.ProvideLanguageModelChatResponseOptions,
                k3.defaults,
                {},
                k3.reasoningEfforts,
            ),
            'low',
        );
    });
});

suite('reasoning key dialect', () => {
    test('learns the response key for outbound continuation', () => {
        const dialect = new ReasoningKeyDialect();
        assert.strictEqual(dialect.outboundKey(), 'reasoning_content');
        assert.strictEqual(dialect.observe({ reasoning_details: 'step' }), 'step');
        assert.strictEqual(dialect.outboundKey(), 'reasoning_details');
    });
});
