import { hasUsage } from './usage';

export type StreamUsage = {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cached_tokens?: number;
};

export class StreamingUsageAccumulator {
    private latest: StreamUsage | null = null;

    observe(chunk: Record<string, unknown>): void {
        const usage = extractChunkUsage(chunk);
        if (usage && hasUsage(usage)) {
            this.latest = usage;
        }
    }

    drain(): StreamUsage | null {
        const usage = this.latest;
        this.latest = null;
        return usage;
    }
}

/**
 * Extract usage from a streaming chunk, checking both top-level and
 * choices[0].usage (Moonshot proprietary placement).
 */
export function extractChunkUsage(chunk: Record<string, unknown>): StreamUsage | null {
    // Top-level usage
    const topUsage = chunk['usage'];
    if (topUsage !== null && topUsage !== undefined && typeof topUsage === 'object') {
        const u = topUsage as Record<string, unknown>;
        if (typeof u['total_tokens'] === 'number') {
            return {
                prompt_tokens: (typeof u['prompt_tokens'] === 'number' ? u['prompt_tokens'] : 0) as number,
                completion_tokens: (typeof u['completion_tokens'] === 'number' ? u['completion_tokens'] : 0) as number,
                total_tokens: u['total_tokens'] as number,
                cached_tokens: typeof u['cached_tokens'] === 'number' ? u['cached_tokens'] as number : undefined,
            };
        }

    }
    // choices[0].usage (Moonshot proprietary)
    const choices = chunk['choices'];
    if (!Array.isArray(choices) || choices.length === 0) return null;
    const firstChoice = choices[0] as Record<string, unknown> | undefined;
    if (!firstChoice) return null;
    const choiceUsage = firstChoice['usage'];
    if (choiceUsage !== null && choiceUsage !== undefined && typeof choiceUsage === 'object') {
        const u = choiceUsage as Record<string, unknown>;
        if (typeof u['total_tokens'] === 'number') {
            return {
                prompt_tokens: (typeof u['prompt_tokens'] === 'number' ? u['prompt_tokens'] : 0) as number,
                completion_tokens: (typeof u['completion_tokens'] === 'number' ? u['completion_tokens'] : 0) as number,
                total_tokens: u['total_tokens'] as number,
                cached_tokens: typeof u['cached_tokens'] === 'number' ? u['cached_tokens'] as number : undefined,
            };
        }
    }
    return null;
}
