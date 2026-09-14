import * as assert from 'assert';
import * as vscode from 'vscode';
import { convertTools, selectDynamicTools, MAX_TOOL_DESCRIPTION_CHARS } from '../tool-selection';
import { KimiRequestBuilder } from '../request-builder';
import type { KimiMessage, KimiTool } from '../types';

suite('convertTools', () => {
    test('returns undefined when tool calling is disabled', () => {
        const result = convertTools(false, [
            { name: 'tool1', description: 'desc', inputSchema: {} },
        ] as vscode.LanguageModelChatTool[]);
        assert.strictEqual(result, undefined);
    });

    suite('mixed-type enum repair', () => {
        test('drops an unrepresentable enum instead of failing the whole request', () => {
            const repairs: string[] = [];
            const tools = convertTools(
                true,
                [{
                    name: 'mixedEnum',
                    description: 'desc',
                    inputSchema: {
                        type: 'object',
                        properties: { mode: { enum: ['auto', 1] } },
                    },
                }] as unknown as vscode.LanguageModelChatTool[],
                (toolName, repair) => repairs.push(`${toolName}:${repair.path}:${repair.dropped}`),
            );

            assert.strictEqual(tools?.length, 1);
            const properties = tools?.[0]?.function.parameters?.['properties'] as Record<string, unknown>;
            assert.deepStrictEqual(properties['mode'], { type: 'string' });
            assert.deepStrictEqual(repairs, ['mixedEnum:$.properties.mode:enum']);
        });

        test('keeps a uniform enum intact', () => {
            const repairs: string[] = [];
            const tools = convertTools(
                true,
                [{
                    name: 'uniformEnum',
                    description: 'desc',
                    inputSchema: { type: 'object', properties: { mode: { enum: ['auto', 'manual'] } } },
                }] as unknown as vscode.LanguageModelChatTool[],
                (toolName, repair) => repairs.push(`${toolName}:${repair.path}`),
            );

            const properties = tools?.[0]?.function.parameters?.['properties'] as Record<string, unknown>;
            assert.deepStrictEqual(properties['mode'], { enum: ['auto', 'manual'], type: 'string' });
            assert.deepStrictEqual(repairs, []);
        });

        test('drops an unrepresentable enum that sits next to a declared type', () => {
            const repairs: string[] = [];
            const tools = convertTools(
                true,
                [{
                    name: 'typedMixedEnum',
                    description: 'desc',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            retries: { type: 'number', enum: [1, 'unlimited'] },
                        },
                    },
                }] as unknown as vscode.LanguageModelChatTool[],
                (toolName, repair) => repairs.push(`${toolName}:${repair.path}:${repair.dropped}`),
            );

            const properties = tools?.[0]?.function.parameters?.['properties'] as Record<string, unknown>;
            assert.deepStrictEqual(properties['retries'], { type: 'number' });
            assert.deepStrictEqual(repairs, ['typedMixedEnum:$.properties.retries:enum']);
        });
    });

    suite('selectDynamicTools', () => {
        test('loads relevant tools as bounded message-level declarations', () => {
            const tools: KimiTool[] = Array.from({ length: 40 }, (_, index) => ({
                type: 'function',
                function: {
                    name: index === 7 ? 'create_github_pr' : `tool_${index}`,
                    description: index === 7 ? 'Create a pull request in GitHub' : 'Unrelated utility',
                    parameters: { type: 'object' },
                },
            }));
            const result = selectDynamicTools(tools, [{ role: 'user', content: 'Please create a GitHub PR' }], {
                enabled: true,
                maxCount: 4,
                maxBytes: 32 * 1024,
            });

            assert.strictEqual(result.topLevelTools, undefined);
            // Only the relevant tool is selected — zero-score tools no
            // longer fill the batch up to maxCount.
            assert.strictEqual(result.loadedCount, 1);
            assert.strictEqual(result.dynamicTools[0].function.name, 'create_github_pr');

            const dynamicMessage = {
                role: 'system' as const,
                tools: result.dynamicTools,
            };
            const wireMessage = JSON.parse(JSON.stringify(dynamicMessage)) as Record<string, unknown>;
            assert.strictEqual(wireMessage.content, undefined);
            assert.ok(Array.isArray(wireMessage.tools));
        });

        test('keeps all tools top-level when dynamic loading is disabled or unnecessary', () => {
            const tools: KimiTool[] = [{
                type: 'function',
                function: { name: 'one', description: 'one', parameters: { type: 'object' } },
            }];
            const result = selectDynamicTools(tools, [{ role: 'user', content: 'hello' }], {
                enabled: true,
                maxCount: 1,
                maxBytes: 1024,
            });
            assert.strictEqual(result.topLevelTools, tools);
            assert.deepStrictEqual(result.dynamicTools, []);
        });

        test('keeps all tools top-level when dynamic loading is disabled, even for large inventories', () => {
            const tools: KimiTool[] = Array.from({ length: 64 }, (_, index) => ({
                type: 'function',
                function: { name: `tool_${index}`, description: 'd', parameters: { type: 'object' } },
            }));
            const result = selectDynamicTools(tools, [{ role: 'user', content: 'anything' }], {
                enabled: false,
                maxCount: 4,
                maxBytes: 1024,
            });
            assert.strictEqual(result.topLevelTools, tools);
            assert.deepStrictEqual(result.dynamicTools, []);
            assert.strictEqual(result.loadedCount, 0);
        });

        test('bounds the zero-match fallback batch instead of filling up to maxCount', () => {
            const tools: KimiTool[] = Array.from({ length: 40 }, (_, index) => ({
                type: 'function',
                function: { name: `tool_${index}`, description: 'Unrelated utility', parameters: { type: 'object' } },
            }));
            const result = selectDynamicTools(tools, [{ role: 'user', content: 'zzz no overlap qqq' }], {
                enabled: true,
                maxCount: 32,
                maxBytes: 256 * 1024,
            });
            assert.strictEqual(result.topLevelTools, undefined);
            assert.ok(result.loadedCount <= 8, `expected bounded fallback, got ${result.loadedCount}`);
            assert.strictEqual(result.dynamicTools[0].function.name, 'tool_0');
        });

        test('trims the selected batch to the byte budget', () => {
            const bigSchema = {
                type: 'object',
                properties: { blob: { type: 'string', description: 'x'.repeat(1024) } },
            };
            const tools: KimiTool[] = Array.from({ length: 40 }, (_, index) => ({
                type: 'function',
                function: {
                    name: `report_tool_${index}`,
                    description: 'Generates a report',
                    parameters: index === 0 ? { type: 'object' } : bigSchema,
                },
            }));
            const result = selectDynamicTools(tools, [{ role: 'user', content: 'generate a report' }], {
                enabled: true,
                maxCount: 32,
                maxBytes: 4 * 1024,
            });
            assert.strictEqual(result.topLevelTools, undefined);
            assert.ok(result.loadedCount >= 1);
            const serialized = Buffer.byteLength(JSON.stringify(result.dynamicTools), 'utf8');
            assert.ok(serialized <= 4 * 1024 + 2048, `batch too large: ${serialized} bytes`);
        });
    });

    test('returns undefined for empty tools', () => {
        const result = convertTools(true, []);
        assert.strictEqual(result, undefined);
    });

    test('converts tools to Kimi format', () => {
        const schema = { type: 'object', properties: {} };
        const tools = [
            { name: 'tool1', description: 'first tool', inputSchema: schema },
        ] as vscode.LanguageModelChatTool[];
        const result = convertTools(true, tools);

        const expected: KimiTool[] = [
            {
                type: 'function',
                function: {
                    name: 'tool1',
                    description: 'first tool',
                    parameters: schema,
                },
            },
        ];
        assert.deepStrictEqual(result, expected);
    });

    test('converts more than 128 tool definitions when within byte budgets', () => {
        const tools = Array.from({ length: 289 }, (_, index) => ({
            name: `tool${index}`,
            description: 'tool',
            inputSchema: { type: 'object' },
        })) as vscode.LanguageModelChatTool[];

        assert.strictEqual(convertTools(true, tools)?.length, 289);
    });

    test('rejects oversized tool descriptions before request construction', () => {
        const tools = [{
            name: 'oversized',
            description: 'x'.repeat(MAX_TOOL_DESCRIPTION_CHARS + 1),
            inputSchema: { type: 'object' },
        }] as vscode.LanguageModelChatTool[];

        assert.throws(() => convertTools(true, tools), /Description.*exceeds/);
    });

    test('rejects schemas whose local references expand beyond the memory budget', () => {
        const defs: Record<string, unknown> = {
            leaf: { type: 'string', description: 'value' },
        };
        for (let level = 0; level < 16; level++) {
            const child = level === 0 ? 'leaf' : `level${level - 1}`;
            defs[`level${level}`] = {
                type: 'object',
                properties: {
                    left: { $ref: `#/$defs/${child}` },
                    right: { $ref: `#/$defs/${child}` },
                },
            };
        }
        const tools = [{
            name: 'expanding',
            description: 'expanding schema',
            inputSchema: {
                type: 'object',
                $defs: defs,
                properties: { root: { $ref: '#/$defs/level15' } },
            },
        }] as vscode.LanguageModelChatTool[];

        assert.throws(() => convertTools(true, tools), /schema is too large/i);
    });
});

suite('KimiRequestBuilder tool wiring', () => {
    const tool: KimiTool = {
        type: 'function',
        function: { name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: {} } },
    };
    const messages: KimiMessage[] = [{ role: 'user', content: 'hi' }];

    test('sends tool_choice only alongside top-level tools', () => {
        const request = new KimiRequestBuilder('kimi-k3', 'kimi-k3')
            .withMessages(messages)
            .withStreaming(false)
            .withToolCalling(true, [tool])
            .build();
        assert.deepStrictEqual(request.tools, [tool]);
        assert.strictEqual(request.tool_choice, 'auto');
    });

    test('omits tool_choice when dynamic loading leaves no top-level tools', () => {
        const request = new KimiRequestBuilder('kimi-k3', 'kimi-k3')
            .withMessages(messages)
            .withStreaming(false)
            .withToolCalling(true, undefined)
            .build();
        assert.strictEqual(request.tools, undefined);
        assert.strictEqual(request.tool_choice, undefined);
    });

    test('omits tools and tool_choice when tool calling is disabled', () => {
        const request = new KimiRequestBuilder('kimi-k3', 'kimi-k3')
            .withMessages(messages)
            .withStreaming(false)
            .withToolCalling(false, [tool])
            .build();
        assert.strictEqual(request.tools, undefined);
        assert.strictEqual(request.tool_choice, undefined);
    });
});
