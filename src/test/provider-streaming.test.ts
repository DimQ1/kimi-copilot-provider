import * as assert from 'assert';
import * as vscode from 'vscode';
import { StreamingToolCallAccumulator, MAX_STREAM_TOOL_CALLS, MAX_STREAM_TOOL_ARGUMENT_CHARS, MAX_STREAM_TOOL_ARGUMENT_TOTAL_CHARS } from '../streaming-tool-call';
import { StreamingUsageAccumulator } from '../streaming-usage';
import { formatThinkingAsText, stripThinkingFallback, tryReportThinkingPart, parseToolCallArguments } from '../thinking-parts';
import { buildKimiRequest } from '../request-policy';
import type OpenAI from 'openai';
import { streamOpenAIResponse } from '../response-streaming';
import { ReasoningKeyDialect } from '../reasoning-key';
import { UsageTracker } from '../usage';

function streamingHarness(): {
    reported: vscode.LanguageModelResponsePart[];
    progress: vscode.Progress<vscode.LanguageModelResponsePart>;
    outputChannel: vscode.LogOutputChannel;
    usageTracker: UsageTracker;
    token: vscode.CancellationToken;
} {
    const reported: vscode.LanguageModelResponsePart[] = [];
    const progress = {
        report: (part: vscode.LanguageModelResponsePart): void => {
            reported.push(part);
        },
    } as unknown as vscode.Progress<vscode.LanguageModelResponsePart>;
    const outputChannel = {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
    } as unknown as vscode.LogOutputChannel;
    const memento = {
        get: () => undefined,
        update: async () => undefined,
        keys: () => [],
    } as unknown as vscode.Memento;
    const token = {
        isCancellationRequested: false,
        onCancellationRequested: () => ({ dispose: () => undefined }),
    } as unknown as vscode.CancellationToken;
    return { reported, progress, outputChannel, usageTracker: new UsageTracker(memento), token };
}

function streamOf(chunks: readonly unknown[]): AsyncIterable<OpenAI.Chat.ChatCompletionChunk> {
    return (async function* () {
        for (const chunk of chunks) {
            yield chunk as OpenAI.Chat.ChatCompletionChunk;
        }
    })();
}

suite('streaming structured reasoning_details', () => {
    test('reports summaries as thinking and carries encrypted blobs to the outcome', async () => {
        const { reported, progress, outputChannel, usageTracker, token } = streamingHarness();
        const outcome = await streamOpenAIResponse(
            streamOf([
                { choices: [{ delta: { reasoning_details: [{ index: 0, type: 'summary', summary: 'step one ' }] } }] },
                {
                    choices: [{
                        delta: {
                            reasoning_details: [
                                { index: 0, summary: 'continued' },
                                { index: 1, type: 'encrypted', encrypted: 'blob' },
                            ],
                        },
                    }],
                },
                { choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] },
            ]),
            progress,
            token,
            outputChannel,
            usageTracker,
            new ReasoningKeyDialect(),
            new AbortController().signal,
        );

        assert.strictEqual(outcome.content, 'answer');
        assert.strictEqual(outcome.reasoningContent, 'step one continued');
        assert.deepStrictEqual(outcome.reasoningDetails, [
            { index: 0, summary: 'step one continued', encrypted: undefined },
            { index: 1, summary: undefined, encrypted: 'blob' },
        ]);
        assert.ok(reported.length > 0, 'reasoning must be reported to the Chat UI');
    });

    test('prefers inline reasoning_content over reasoning_details summaries (kimi-code #3735)', async () => {
        const { reported, progress, outputChannel, usageTracker, token } = streamingHarness();
        const outcome = await streamOpenAIResponse(
            streamOf([
                {
                    choices: [{
                        delta: {
                            reasoning_content: '原文一',
                            reasoning_details: [{ index: 0, type: 'summary', summary: '摘一' }],
                        },
                    }],
                },
                {
                    choices: [{
                        delta: {
                            reasoning_content: '原文二',
                            reasoning_details: [{ index: 0, summary: '摘二' }],
                        },
                    }],
                },
                { choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] },
            ]),
            progress,
            token,
            outputChannel,
            usageTracker,
            new ReasoningKeyDialect(),
            new AbortController().signal,
        );

        // The full chain of thought is displayed; summaries stay hidden but the
        // elements are still accumulated for the Partial Mode echo.
        assert.strictEqual(outcome.reasoningContent, '原文一原文二');
        assert.deepStrictEqual(outcome.reasoningDetails, [
            { index: 0, summary: '摘一摘二', encrypted: undefined },
        ]);
        const reportedText = reported
            .map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : JSON.stringify(part)))
            .join('');
        assert.ok(reportedText.includes('原文一'), 'inline reasoning must be reported');
        assert.ok(!reportedText.includes('摘一'), 'duplicate summaries must stay hidden');
    });

    test('shows summaries only for deltas without inline reasoning_content', async () => {
        const { progress, outputChannel, usageTracker, token } = streamingHarness();
        const outcome = await streamOpenAIResponse(
            streamOf([
                { choices: [{ delta: { reasoning_details: [{ index: 0, type: 'summary', summary: '摘一' }] } }] },
                { choices: [{ delta: { reasoning_content: '原文', reasoning_details: [{ index: 0, summary: '摘二' }] } }] },
                { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
            ]),
            progress,
            token,
            outputChannel,
            usageTracker,
            new ReasoningKeyDialect(),
            new AbortController().signal,
        );

        assert.strictEqual(outcome.reasoningContent, '摘一原文');
    });

    test('still handles the plain-string reasoning dialect', async () => {
        const { progress, outputChannel, usageTracker, token } = streamingHarness();
        const outcome = await streamOpenAIResponse(
            streamOf([
                { choices: [{ delta: { reasoning_content: 'plain ' } }] },
                { choices: [{ delta: { reasoning_content: 'thinking' } }] },
                { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
            ]),
            progress,
            token,
            outputChannel,
            usageTracker,
            new ReasoningKeyDialect(),
            new AbortController().signal,
        );

        assert.strictEqual(outcome.reasoningContent, 'plain thinking');
        assert.deepStrictEqual(outcome.reasoningDetails, []);
    });
});

suite('in-stream SSE errors', () => {
    test('rejects a quota error delivered inside the stream', async () => {
        const { progress, outputChannel, usageTracker, token } = streamingHarness();
        await assert.rejects(
            () => streamOpenAIResponse(
                streamOf([
                    { choices: [{ delta: { content: 'partial answer' } }] },
                    {
                        error: {
                            message: 'You exceeded your current quota, please check your plan',
                            type: 'exceeded_current_quota_error',
                        },
                    },
                ]),
                progress,
                token,
                outputChannel,
                usageTracker,
                new ReasoningKeyDialect(),
                new AbortController().signal,
            ),
            /quota or balance is exhausted/,
        );
    });

    test('rejects a non-quota error frame with its message', async () => {
        const { progress, outputChannel, usageTracker, token } = streamingHarness();
        await assert.rejects(
            () => streamOpenAIResponse(
                streamOf([{ error: { message: 'upstream connection reset', code: 'server_error' } }]),
                progress,
                token,
                outputChannel,
                usageTracker,
                new ReasoningKeyDialect(),
                new AbortController().signal,
            ),
            /error while streaming: upstream connection reset/,
        );
    });

    test('does not treat a null error field as a failure', async () => {
        const { progress, outputChannel, usageTracker, token } = streamingHarness();
        const outcome = await streamOpenAIResponse(
            streamOf([
                { error: null, choices: [{ delta: { content: 'fine' } }] },
                { choices: [{ delta: {}, finish_reason: 'stop' }] },
            ]),
            progress,
            token,
            outputChannel,
            usageTracker,
            new ReasoningKeyDialect(),
            new AbortController().signal,
        );

        assert.strictEqual(outcome.content, 'fine');
        assert.strictEqual(outcome.finishReason, 'stop');
    });
});

suite('incomplete streams', () => {
    test('rejects a stream that ends without a finish reason', async () => {
        const { progress, outputChannel, usageTracker, token } = streamingHarness();
        await assert.rejects(
            () => streamOpenAIResponse(
                streamOf([{ choices: [{ delta: { content: 'half an answer' } }] }]),
                progress,
                token,
                outputChannel,
                usageTracker,
                new ReasoningKeyDialect(),
                new AbortController().signal,
            ),
            /before reporting a finish reason/,
        );
    });

    test('rejects a stream that produced nothing at all', async () => {
        const { progress, outputChannel, usageTracker, token } = streamingHarness();
        await assert.rejects(
            () => streamOpenAIResponse(
                streamOf([]),
                progress,
                token,
                outputChannel,
                usageTracker,
                new ReasoningKeyDialect(),
                new AbortController().signal,
            ),
            /before reporting a finish reason/,
        );
    });

    test('does not reject when the user cancelled the request', async () => {
        const { progress, outputChannel, usageTracker } = streamingHarness();
        const cancelled = {
            isCancellationRequested: true,
            onCancellationRequested: () => ({ dispose: () => undefined }),
        } as unknown as vscode.CancellationToken;

        const outcome = await streamOpenAIResponse(
            streamOf([{ choices: [{ delta: { content: 'ignored' } }] }]),
            progress,
            cancelled,
            outputChannel,
            usageTracker,
            new ReasoningKeyDialect(),
            new AbortController().signal,
        );

        assert.strictEqual(outcome.finishReason, null);
        assert.strictEqual(outcome.content, '');
    });
});

suite('streaming tool-call accumulator', () => {
    test('reassembles fragmented calls by index and preserves JSON arguments', () => {
        const accumulator = new StreamingToolCallAccumulator();
        accumulator.append({ index: 1, id: 'call:1', function: { name: 'get', arguments: '{"city"' } });
        accumulator.append({ index: 1, function: { name: 'Weather', arguments: ':"Paris"}' } });

        assert.deepStrictEqual(accumulator.drain(), [{
            id: 'call_1',
            name: 'getWeather',
            args: '{"city":"Paris"}',
            truncated: false,
        }]);
        assert.strictEqual(accumulator.size, 0);
    });

    test('normalizes duplicate and unsafe response IDs without breaking uniqueness', () => {
        const accumulator = new StreamingToolCallAccumulator();
        accumulator.append({ index: 0, id: 'same/id', function: { name: 'first', arguments: '{}' } });
        accumulator.append({ index: 1, id: 'same/id', function: { name: 'second', arguments: '{}' } });

        const calls = accumulator.drain();
        assert.deepStrictEqual(calls.map((call) => call.id), ['same_id', 'same_id_2']);
    });

    test('bounds call count and argument memory', () => {
        const accumulator = new StreamingToolCallAccumulator();
        for (let index = 0; index < MAX_STREAM_TOOL_CALLS + 1; index++) {
            accumulator.append({ index, id: `call-${index}`, function: { name: 'tool', arguments: '{}' } });
        }
        accumulator.append({
            index: 0,
            function: { arguments: 'x'.repeat(MAX_STREAM_TOOL_ARGUMENT_CHARS + 1) },
        });

        const calls = accumulator.drain();
        assert.strictEqual(calls.length, MAX_STREAM_TOOL_CALLS);
        assert.strictEqual(calls[0].args.length, MAX_STREAM_TOOL_ARGUMENT_CHARS);
        assert.strictEqual(calls[0].truncated, true);
    });

    test('bounds aggregate argument memory across parallel calls', () => {
        const accumulator = new StreamingToolCallAccumulator();
        const callCount = Math.ceil(MAX_STREAM_TOOL_ARGUMENT_TOTAL_CHARS / MAX_STREAM_TOOL_ARGUMENT_CHARS) + 1;
        for (let index = 0; index < callCount; index++) {
            accumulator.append({
                index,
                id: `call-${index}`,
                function: {
                    name: 'tool',
                    arguments: 'x'.repeat(MAX_STREAM_TOOL_ARGUMENT_CHARS),
                },
            });
        }

        const calls = accumulator.drain();
        assert.strictEqual(
            calls.reduce((total, call) => total + call.args.length, 0),
            MAX_STREAM_TOOL_ARGUMENT_TOTAL_CHARS,
        );
        assert.strictEqual(calls.at(-1)?.truncated, true);
    });

    test('rejects malformed and non-object argument payloads explicitly', () => {
        assert.deepStrictEqual(parseToolCallArguments('{"ok":true}'), {
            input: { ok: true },
            valid: true,
        });

        suite('streaming usage accumulator', () => {
            test('keeps only the latest usage and drains it once', () => {
                const accumulator = new StreamingUsageAccumulator();
                accumulator.observe({ usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } });
                accumulator.observe({ usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });

                assert.deepStrictEqual(accumulator.drain(), {
                    prompt_tokens: 10,
                    completion_tokens: 2,
                    total_tokens: 12,
                    cached_tokens: undefined,
                });
                assert.strictEqual(accumulator.drain(), null);
            });
        });
        assert.strictEqual(parseToolCallArguments('{"ok":').valid, false);
        assert.match(parseToolCallArguments('{"ok":').reason ?? '', /Unexpected|end/i);
        assert.strictEqual(parseToolCallArguments('[]').valid, false);
    });
});

suite('thinking / reasoning display', () => {
    test('formatThinkingAsText formats single-line reasoning', () => {
        const result = formatThinkingAsText('I need to analyze this carefully.');
        assert.ok(result.startsWith('> 💭 **Thinking**'));
        assert.ok(result.includes('> I need to analyze this carefully.'));
        assert.ok(result.includes('---'));
    });

    test('formatThinkingAsText formats multi-line reasoning', () => {
        const result = formatThinkingAsText('Line 1\nLine 2\nLine 3');
        assert.ok(result.startsWith('> 💭 **Thinking**'));
        assert.ok(result.includes('> Line 1'));
        assert.ok(result.includes('> Line 2'));
        assert.ok(result.includes('> Line 3'));
    });

    test('formatThinkingAsText trims trailing whitespace', () => {
        const result = formatThinkingAsText('  hello  ');
        assert.ok(result.includes('> hello'));
        assert.ok(!result.includes('  hello  '));
    });

    test('stripThinkingFallback removes a complete block and keeps the answer', () => {
        const stripped = stripThinkingFallback(`${formatThinkingAsText('step one\nstep two')}the answer`);
        assert.strictEqual(stripped, 'the answer');
    });

    test('stripThinkingFallback removes every block in a multi-turn history', () => {
        const text = `${formatThinkingAsText('a')}first${formatThinkingAsText('b')}second`;
        assert.strictEqual(stripThinkingFallback(text), 'firstsecond');
    });

    test('stripThinkingFallback leaves text without a block untouched', () => {
        assert.strictEqual(stripThinkingFallback('the answer'), 'the answer');
        assert.strictEqual(stripThinkingFallback(''), '');
    });

    test('stripThinkingFallback leaves an unterminated marker untouched', () => {
        // Only a block this provider produced carries the closing fence; a bare
        // mention of the marker must survive.
        const mention = '> 💭 **Thinking** is the header this provider uses';
        assert.strictEqual(stripThinkingFallback(mention), mention);
    });

    test('tryReportThinkingPart returns true and reports when constructor is available', () => {
        const reported: unknown[] = [];
        const fakeProgress = {
            report: (value: unknown) => { reported.push(value); },
        };

        // If LanguageModelThinkingPart exists in this test runtime, use it
        const result = tryReportThinkingPart(
            fakeProgress as vscode.Progress<vscode.LanguageModelResponsePart>,
            'test reasoning',
        );

        // In test env (which doesn't have proposals enabled), it falls back
        if ((vscode as unknown as Record<string, unknown>).LanguageModelThinkingPart) {
            assert.strictEqual(result, true);
            assert.strictEqual(reported.length, 1);
        } else {
            // Fallback expected — no report, function returns false
            assert.strictEqual(result, false);
            assert.strictEqual(reported.length, 0);
        }
    });

    test('buildKimiRequest for K2.x sends thinking when enabled', () => {
        const request = buildKimiRequest({
            model: 'kimi-for-coding-highspeed',
            messages: [{ role: 'user', content: 'hi' }],
            stream: true,
            requestPolicy: 'k2',
            maxTokens: 1024,
            temperature: 1.0,
            topP: 0.95,
            presencePenalty: 0,
            frequencyPenalty: 0,
            thinking: { type: 'enabled' },
        });

        assert.deepStrictEqual(request.thinking, { type: 'enabled' });
        assert.strictEqual('reasoning_effort' in request, false);
    });

    test('buildKimiRequest for K3 sends reasoning_effort, not thinking', () => {
        const request = buildKimiRequest({
            model: 'kimi-k3',
            messages: [{ role: 'user', content: 'hi' }],
            stream: true,
            requestPolicy: 'k3',
            maxTokens: 1024,
            temperature: 1.0,
            topP: 0.95,
            presencePenalty: 0,
            frequencyPenalty: 0,
            thinking: { type: 'enabled' },
            reasoningEffort: 'high',
        });

        assert.strictEqual(request.reasoning_effort, 'high');
        assert.strictEqual('thinking' in request, false);
    });

    test('buildKimiRequest for K3 defaults reasoning_effort to max', () => {
        const request = buildKimiRequest({
            model: 'kimi-k3',
            messages: [{ role: 'user', content: 'hi' }],
            stream: true,
            requestPolicy: 'k3',
            maxTokens: 1024,
            temperature: 1.0,
            topP: 0.95,
            presencePenalty: 0,
            frequencyPenalty: 0,
        });

        assert.strictEqual(request.reasoning_effort, 'max');
    });
});
