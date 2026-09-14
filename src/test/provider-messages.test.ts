import * as assert from 'assert';
import * as vscode from 'vscode';
import { convertMessages, extractTextContent, stripImagesToMarkers, buildPartialContinuationMessage, isSupportedImageMimeType, MAX_IMAGE_PAYLOAD_BYTES, MAX_TOOL_RESULT_CHARS, truncateToolResult, formatThinkingAsText } from '../provider-helpers';
import type { KimiRequest } from '../types';
import { thinkingPartText } from '../thinking-parts';

suite('convertMessages', () => {
    test('converts a single user message', () => {
        const messages = [vscode.LanguageModelChatMessage.User('hello')];
        const result = convertMessages(messages);
        assert.strictEqual(result.length, 1);
        assert.strictEqual(result[0].role, 'user');
        assert.strictEqual(result[0].content, 'hello');
    });

    test('converts an assistant message with tool calls', () => {
        const messages = [
            vscode.LanguageModelChatMessage.Assistant([
                new vscode.LanguageModelTextPart('Thinking...'),
                new vscode.LanguageModelToolCallPart('call-1', 'getWeather', { city: 'Paris' }),
            ]),
        ];

        const result = convertMessages(messages);
        assert.strictEqual(result.length, 1);
        assert.strictEqual(result[0].role, 'assistant');
        assert.strictEqual(result[0].content, 'Thinking...');
        assert.deepStrictEqual(result[0].tool_calls, [
            {
                id: 'call-1',
                type: 'function',
                function: {
                    name: 'getWeather',
                    arguments: JSON.stringify({ city: 'Paris' }),
                },
            },
        ]);
    });

    test('converts tool result parts', () => {
        const messages = [
            vscode.LanguageModelChatMessage.Assistant([
                new vscode.LanguageModelToolCallPart('call-1', 'getWeather', { city: 'Paris' }),
            ]),
            vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelToolResultPart('call-1', [
                    new vscode.LanguageModelTextPart('Sunny'),
                ]),
            ]),
        ];

        const result = convertMessages(messages);
        assert.strictEqual(result.length, 2);
        assert.strictEqual(result[0].role, 'assistant');
        assert.strictEqual(result[1].role, 'tool');
        assert.strictEqual(result[1].content, 'Sunny');
        assert.strictEqual(result[1].tool_call_id, 'call-1');
    });

    test('drops orphan tool results without a matching tool call', () => {
        const messages = [
            vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelToolResultPart('call-missing', [
                    new vscode.LanguageModelTextPart('Sunny'),
                ]),
            ]),
        ];
        const result = convertMessages(messages);
        assert.strictEqual(result.length, 0);
    });

    test('converts image data parts to Kimi vision content', () => {
        const messages = [
            vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelTextPart('What is this?'),
                new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), 'image/png'),
            ]),
        ];

        const result = convertMessages(messages);
        assert.deepStrictEqual(result[0].content, [
            { type: 'text', text: 'What is this?' },
            {
                type: 'image_url',
                image_url: { url: 'data:image/png;base64,AQID' },
            },
        ]);
    });

    test('converts HEIC data parts to Kimi vision content', () => {
        // Kimi accepts BMP/HEIC/HEIF on top of the baseline formats
        // (kimi-code 80480c01d); macOS/iOS screenshots arrive as HEIC.
        const messages = [
            vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), 'image/heic'),
            ]),
        ];
        const result = convertMessages(messages);
        assert.deepStrictEqual(result[0].content, [
            {
                type: 'image_url',
                image_url: { url: 'data:image/heic;base64,AQID' },
            },
        ]);
    });

    test('rejects unsupported image formats early', () => {
        const messages = [
            vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), 'image/tiff'),
            ]),
        ];
        assert.throws(() => convertMessages(messages), /Unsupported image format/);
    });

    test('rejects oversized image payloads before base64 encoding', () => {
        const messages = [
            vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelDataPart(
                    new Uint8Array(MAX_IMAGE_PAYLOAD_BYTES + 1),
                    'image/png',
                ),
            ]),
        ];
        assert.throws(() => convertMessages(messages), /Image attachments are too large/);
    });

    test('drops vacuous assistant messages with no content and no tool calls', () => {
        const messages = [
            vscode.LanguageModelChatMessage.User('hello'),
            vscode.LanguageModelChatMessage.Assistant([]),
            vscode.LanguageModelChatMessage.User('again'),
        ];
        const result = convertMessages(messages);
        assert.strictEqual(result.length, 2);
        assert.ok(result.every((m) => m.role === 'user'));
    });

    test('keeps fallback thinking text out of the assistant history', () => {
        // The text fallback (used while the proposed thinking part is
        // unavailable) is plain markdown, so VS Code replays it on later turns;
        // it must not reach the model as visible assistant text, where it would
        // inflate the request body on every later turn.
        const messages = [
            vscode.LanguageModelChatMessage.User('first'),
            vscode.LanguageModelChatMessage.Assistant([
                new vscode.LanguageModelTextPart(`${formatThinkingAsText('internal reasoning')}the answer`),
            ]),
            vscode.LanguageModelChatMessage.User('second'),
        ];

        const result = convertMessages(messages);
        const assistant = result.find((m) => m.role === 'assistant');
        assert.ok(assistant);
        assert.strictEqual(assistant!.content, 'the answer');
    });

    test('drops an assistant message that carried only fallback thinking', () => {
        const messages = [
            vscode.LanguageModelChatMessage.User('first'),
            vscode.LanguageModelChatMessage.Assistant([
                new vscode.LanguageModelTextPart(formatThinkingAsText('only thinking')),
            ]),
            vscode.LanguageModelChatMessage.User('second'),
        ];

        const result = convertMessages(messages);
        assert.ok(result.every((m) => m.role === 'user'));
    });

    test('leaves a quoted thinking block in user text untouched', () => {
        const quoted = formatThinkingAsText('not a block');
        const messages = [vscode.LanguageModelChatMessage.User(`explain this: ${quoted}`)];
        const result = convertMessages(messages);
        assert.strictEqual(result[0].content, `explain this: ${quoted}`);
    });

    test('truncates oversized tool results with a marker', () => {
        // Copilot Chat does not cap tool output; a runaway result must not push
        // the request body into the API's 100 MiB body cap (kimi-code commit 4b044926e).
        const bigOutput = 'x'.repeat(MAX_TOOL_RESULT_CHARS + 5000);
        const messages = [
            vscode.LanguageModelChatMessage.Assistant([
                new vscode.LanguageModelToolCallPart('call-big', 'runBuild', {}),
            ]),
            vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelToolResultPart('call-big', [
                    new vscode.LanguageModelTextPart(bigOutput),
                ]),
            ]),
        ];

        const result = convertMessages(messages);
        assert.strictEqual(result.length, 2);
        const toolMessage = result[1];
        assert.strictEqual(toolMessage.role, 'tool');
        const content = toolMessage.content as string;
        assert.ok(content.length < bigOutput.length, 'content must be truncated');
        assert.ok(content.startsWith('x'.repeat(100)), 'head of the output is preserved');
        assert.match(content, /truncated: 5000 characters omitted/);
    });

    test('keeps tool results within the budget untouched', () => {
        const messages = [
            vscode.LanguageModelChatMessage.Assistant([
                new vscode.LanguageModelToolCallPart('call-ok', 'getWeather', {}),
            ]),
            vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelToolResultPart('call-ok', [
                    new vscode.LanguageModelTextPart('Sunny'),
                ]),
            ]),
        ];
        const result = convertMessages(messages);
        assert.strictEqual(result[1].content, 'Sunny');
    });
});

suite('truncateToolResult', () => {
    test('returns short content unchanged', () => {
        assert.strictEqual(truncateToolResult('short'), 'short');
        assert.strictEqual(truncateToolResult('a'.repeat(MAX_TOOL_RESULT_CHARS)), 'a'.repeat(MAX_TOOL_RESULT_CHARS));
    });

    test('truncates at the budget and reports the omitted count', () => {
        const content = 'b'.repeat(MAX_TOOL_RESULT_CHARS + 42);
        const truncated = truncateToolResult(content);
        assert.ok(truncated.startsWith('b'.repeat(MAX_TOOL_RESULT_CHARS)));
        assert.match(truncated, /42 characters omitted/);
        assert.match(truncated, new RegExp(`${MAX_TOOL_RESULT_CHARS}-character budget`));
    });
});

suite('partial continuation message (auto-continue)', () => {
    test('marks the message as a partial assistant prefix', () => {
        assert.deepStrictEqual(buildPartialContinuationMessage('Dear customer, hel', ''), {
            role: 'assistant',
            content: 'Dear customer, hel',
            partial: true,
        });
    });

    test('echoes accumulated reasoning for thinking models', () => {
        assert.deepStrictEqual(buildPartialContinuationMessage('truncated text', 'some chain of thought'), {
            role: 'assistant',
            content: 'truncated text',
            partial: true,
            reasoning_content: 'some chain of thought',
        });
    });

    test('omits reasoning_content when no reasoning was streamed', () => {
        const message = buildPartialContinuationMessage('text', '');
        assert.strictEqual('reasoning_content' in message, false);
    });

    test('echoes structured reasoning_details alongside reasoning_content', () => {
        // kimi-code a0191da44: a model speaking the structured dialect gets its
        // summaries AND encrypted blobs back, with reasoning_content set too.
        const message = buildPartialContinuationMessage('truncated text', '第一段续第二段', [
            { index: 0, summary: '第一段续' },
            { index: 1, summary: '第二段' },
            { index: 2, encrypted: 'cipher' },
        ]);
        assert.deepStrictEqual(message.reasoning_details, [
            { type: 'summary', summary: '第一段续' },
            { type: 'summary', summary: '第二段' },
            { type: 'encrypted', encrypted: 'cipher' },
        ]);
        assert.strictEqual(message.reasoning_content, '第一段续第二段');
    });

    test('omits reasoning_details when only the plain-string dialect was used', () => {
        const message = buildPartialContinuationMessage('text', 'plain reasoning', []);
        assert.strictEqual('reasoning_details' in message, false);
        assert.strictEqual(message.reasoning_content, 'plain reasoning');
    });

    test('drops empty summaries and blobs from the wire shape', () => {
        const message = buildPartialContinuationMessage('text', 'text', [
            { index: 0, summary: '' },
            { index: 1, encrypted: '' },
        ]);
        assert.strictEqual('reasoning_details' in message, false);
    });
});

suite('stripImagesToMarkers', () => {
    test('replaces image parts with text markers', () => {
        const request: KimiRequest = {
            model: 'kimi-k3',
            stream: false,
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: 'look' },
                        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
                    ],
                },
                { role: 'user', content: 'plain' },
            ],
        };
        const degraded = stripImagesToMarkers(request);
        assert.ok(degraded);
        const parts = degraded!.messages[0].content as Array<{ type: string; text?: string }>;
        assert.strictEqual(parts.length, 2);
        assert.strictEqual(parts[1].type, 'text');
        assert.match(parts[1].text ?? '', /image removed/);
        assert.strictEqual(degraded!.messages[1].content, 'plain');
    });

    test('returns null when the request has no images', () => {
        const request: KimiRequest = {
            model: 'kimi-k3',
            stream: false,
            messages: [{ role: 'user', content: 'no images here' }],
        };
        assert.strictEqual(stripImagesToMarkers(request), null);
    });
});

suite('isSupportedImageMimeType', () => {
    test('accepts png/jpeg/gif/webp/bmp/heic/heif', () => {
        for (const mime of [
            'image/png',
            'image/jpeg',
            'image/jpg',
            'image/gif',
            'image/webp',
            'image/bmp',
            'image/heic',
            'image/heif',
        ]) {
            assert.ok(isSupportedImageMimeType(mime), mime);
        }
    });

    test('rejects avif/tiff/ico', () => {
        for (const mime of ['image/avif', 'image/tiff', 'image/x-icon']) {
            assert.ok(!isSupportedImageMimeType(mime), mime);
        }
    });
});

suite('extractTextContent', () => {
    test('extracts text from string message', () => {
        const msg = vscode.LanguageModelChatMessage.User('hello world');
        assert.strictEqual(extractTextContent(msg), 'hello world');
    });

    test('returns empty string for empty content', () => {
        const msg = vscode.LanguageModelChatMessage.User([]);
        assert.strictEqual(extractTextContent(msg), '');
    });
});

suite('thinkingKeep echo', () => {
    test('adds no reasoning when the history carries no thinking parts', () => {
        const messages = [
            vscode.LanguageModelChatMessage.User('hi'),
            vscode.LanguageModelChatMessage.Assistant([new vscode.LanguageModelTextPart('hello')]),
        ];
        const result = convertMessages(messages, true);
        assert.strictEqual('reasoning_content' in result[1], false);
    });

    test('produces the same messages with preserveThinking off', () => {
        const messages = [
            vscode.LanguageModelChatMessage.User('hi'),
            vscode.LanguageModelChatMessage.Assistant([new vscode.LanguageModelTextPart('hello')]),
        ];
        assert.deepStrictEqual(convertMessages(messages, true), convertMessages(messages, false));
    });

    test('thinkingPartText ignores values that are not thinking parts', () => {
        assert.strictEqual(thinkingPartText(undefined), undefined);
        assert.strictEqual(thinkingPartText(null), undefined);
        assert.strictEqual(thinkingPartText({ value: 'reasoning' }), undefined);
        assert.strictEqual(thinkingPartText(new vscode.LanguageModelTextPart('reasoning')), undefined);
    });

    test('echoes thinking when the runtime exposes the proposed part', () => {
        const Ctor = (vscode as unknown as Record<string, unknown>)['LanguageModelThinkingPart'];
        if (typeof Ctor !== 'function') {
            // The proposed API is not enabled in the test host. The runtime
            // guard is precisely what keeps this path inert instead of failing.
            return;
        }
        const thinking = new (Ctor as new (value: string) => unknown)('step one');
        const messages = [
            vscode.LanguageModelChatMessage.User('hi'),
            vscode.LanguageModelChatMessage.Assistant([
                thinking as unknown as vscode.LanguageModelTextPart,
                new vscode.LanguageModelTextPart('hello'),
            ]),
        ];
        const result = convertMessages(messages, true);
        assert.strictEqual(result[1].reasoning_content, 'step one');
        assert.strictEqual(result[1].content, 'hello');
    });
});
