// Tool selection & conversion — extracted from provider-helpers.ts (cohesion:
// everything that turns VS Code tool declarations into Kimi tool definitions
// and picks a relevant subset). Holds the single source of truth for the
// tool-size limits (re-exported via the provider.ts barrel).

import * as vscode from 'vscode';
import { normalizeKimiToolSchema, type SchemaRepair } from './kimi-schema';
import { formatBytes } from './context-tracker';
import type { KimiMessage, KimiTool } from './types';

export const MAX_TOOL_NAME_CHARS = 1024;
export const MAX_TOOL_DESCRIPTION_CHARS = 64 * 1024;
export const MAX_TOOL_SCHEMA_BYTES = 256 * 1024;
export const MAX_TOTAL_TOOL_BYTES = 1024 * 1024;
export const DEFAULT_DYNAMIC_TOOL_THRESHOLD = 32;
export const DEFAULT_DYNAMIC_TOOL_MAX_COUNT = 32;
export const DEFAULT_DYNAMIC_TOOL_MAX_BYTES = 256 * 1024;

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
    onSchemaRepair?: (toolName: string, repair: SchemaRepair) => void,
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
                ? normalizeKimiToolSchema(
                    rawParams,
                    onSchemaRepair === undefined
                        ? undefined
                        : (repair) => onSchemaRepair(tool.name, repair),
                )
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
