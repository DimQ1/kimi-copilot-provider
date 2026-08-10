import * as assert from 'assert';
import * as vscode from 'vscode';
import { StreamingToolCallAccumulator, MAX_STREAM_TOOL_CALLS, MAX_STREAM_TOOL_ARGUMENT_CHARS, MAX_STREAM_TOOL_ARGUMENT_TOTAL_CHARS } from '../streaming-tool-call';
import { StreamingUsageAccumulator } from '../streaming-usage';
import { formatThinkingAsText, tryReportThinkingPart, parseToolCallArguments } from '../thinking-parts';
import { buildKimiRequest } from '../request-policy';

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
        if ((vscode as any).LanguageModelThinkingPart) {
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
            model: 'kimi-k2.7-code',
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
