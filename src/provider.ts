// Barrel file for backward compatibility.
// The actual implementation has been split into:
//   - provider-class.ts    (KimiChatProvider)
//   - provider-helpers.ts  (exported helper functions)
//   - response-streaming.ts (stream/complete OpenAI responses)
//   - streaming-tool-call.ts (StreamingToolCallAccumulator)
//   - streaming-usage.ts   (StreamingUsageAccumulator)
//
// New code should import from the specific module instead of this barrel
// to avoid pulling in unnecessary transitive dependencies.

export { KimiChatProvider } from './provider-class';

export {
    completeOpenAIResponse,
    streamOpenAIResponse,
    reportCopilotContextUsage,
} from './response-streaming';
export type { StreamOutcome, StreamTiming } from './response-streaming';

export {
    buildKimiRequest,
} from './request-policy';

export {
    parseRetryAfterMs,
    parseRetryAfterMs as parseRetryAfterHeader,
    computeBackoffDelayMs,
} from './retry-policy';

export {
    convertMessages,
    extractTextContent,
    stripImagesToMarkers,
    buildPartialContinuationMessage,
    isSupportedImageMimeType,
    MAX_IMAGE_PAYLOAD_BYTES,
} from './provider-helpers';
export { resolveReasoningEffort, resolveReasoningEffortFromOptions } from './reasoning-effort';
export { formatThinkingAsText, tryReportThinkingPart, parseToolCallArguments } from './thinking-parts';
export {
    convertTools,
    selectDynamicTools,
    MAX_TOOL_DESCRIPTION_CHARS,
} from './tool-selection';

export {
    StreamingToolCallAccumulator,
    MAX_STREAM_TOOL_CALLS,
    MAX_STREAM_TOOL_ARGUMENT_CHARS,
    MAX_STREAM_TOOL_ARGUMENT_TOTAL_CHARS,
} from './streaming-tool-call';

export {
    StreamingUsageAccumulator,
} from './streaming-usage';
