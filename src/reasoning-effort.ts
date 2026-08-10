// Reasoning-effort resolution — extracted from provider-helpers.ts to keep
// cohesive concerns in dedicated modules. Maps Copilot Chat UI values to Kimi
// K3's accepted low/high/max efforts with a clear precedence chain.

import type { ModelDefaults, ModelConfigOverride } from './types';
import type * as vscode from 'vscode';

/**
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
