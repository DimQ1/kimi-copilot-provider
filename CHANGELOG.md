# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.11.18] - 2026-09-15

### Fixed

- **One malformed tool schema no longer fails the whole request**: some MCP servers and extensions declare `enum`/`const` values of mixed JSON types (for example `enum: ['auto', 1]`). Kimi tool schemas declare a single `type` per node, so the normalizer threw, the throw reached request setup, and chat failed before the model ran with `Request setup failed: Error: Mixed JSON Schema enum or const types are not supported by Kimi tool schemas.` Upstream kimi-code fails fast because its tool schemas are authored by the user; provider schemas come from extensions and cannot be fixed at the source, so the unrepresentable `enum`/`const` is now dropped, the node's type falls back to its structural hint (`string` when there is none), and the repair is reported to the Kimi Copilot output channel with the tool name and JSON path.

## [1.11.17] - 2026-09-15

### Fixed

- **Thinking shows the full chain of thought, not the summary**: newer Kimi models may send both `reasoning_content` (the full reasoning text) and `reasoning_details` (display summaries) in the same delta. The provider preferred the structured summaries, so the short summary was displayed instead of the full thinking text. Inline `reasoning_content` now wins for display and summaries from the same delta stay hidden, while `reasoning_details` elements are still accumulated so Partial Mode continuations can echo the encrypted blobs back. Mirrors kimi-code commit `cd0d4a1d3` (kimi-code #3735).

## [1.11.16] - 2026-09-14

### Fixed

- **The request-body byte guard no longer refuses bodies the API accepts**: it was hard-coded to 2 MiB, but live probing of `POST /coding/v1/chat/completions` (2026-09-14) shows the API's edge accepts a body of exactly 100 MiB — 104,857,600 bytes returns 200, one byte more returns `413 Request Entity Too Large` before the model runs. The guard now uses that measured cap, so 8 MiB bodies that the API answers with 200 are no longer blocked locally. The model's token limit stays the binding constraint; the byte guard only catches byte-heavy, token-light payloads such as base64 images.

## [1.11.15] - 2026-09-14

### Changed

- **The status bar card is laid out like the Copilot status panel**: it opens with a banner (the quota resets automatically, or a warning once a limit is close), then one block per quota with a ten-cell bar, the counts and the reset hint on their own line, then the Session row and the Local stats, and closes with the action links. Markdown cannot host a real progress element, so the bar is drawn with block glyphs; the figures are the ones this extension actually has.

## [1.11.14] - 2026-09-14

### Changed

- **The status bar tooltip is now a proper card**: it opens with the Session row, lists every plan quota row with its reset hint (dates for day-scale windows), shows the local totals, and ends with a row of clickable actions — Open details, Refresh, Kimi console — so the whole picture is readable from the bottom-right corner without opening the picker. The links are command links, which is why the tooltip is now marked trusted.

## [1.11.13] - 2026-09-14

### Fixed

- **The usage indicator is back on the right-hand side of the status bar**: it was moved to the left in 1.11.12, which is not where it belongs. The richer tooltip added in that release is kept.

## [1.11.12] - 2026-09-14

### Changed

- **The usage indicator now sits in the bottom-left and its tooltip carries the figures**: the status bar item was right-aligned with a one-line static tooltip, so the information window never appeared where Copilot puts it. It is left-aligned now, and its tooltip lists the session context, every plan quota row with its reset hint (dates included for day-scale windows) and the local totals, while a click still opens the full panel.

## [1.11.11] - 2026-09-14

### Changed

- **The usage panel leads with session information, then the plan, then local statistics**: it used to open with the plan quota, so the first thing in view had nothing to do with the conversation in progress. It now starts with a Session row — context window usage in tokens and percent, plus the same advice the context thresholds use once the window fills up — and the remaining rows sit under `Plan quota`, `Actions` and `Local stats` headers.

### Fixed

- **Reset hints now include the date once the window is a day or longer**: a countdown alone ("resets in 6d 23h 55m") says how long, not when, which is the wrong shape for a weekly plan. Past 24 hours the absolute moment is appended — "resets in 6d 23h 55m (Sep 21, 09:41)" — and the year appears when it differs; hour-scale windows keep the short form.

## [1.11.10] - 2026-09-14

### Fixed

- **All console links now come from one constant**: the "top up your account or check your plan" text in the quota-exhausted message existed in three copies (`error-handlers.ts`, `api-client.ts`, the in-stream error path) and hardcoded `www.kimi.com/code/console`, while the button used a different domain. `KIMI_CODE_CONSOLE_URL` lives in `config.ts` and is used by the button, the critical-quota notification and all three messages, so they cannot drift apart again.
- **"Open Kimi Console" opens the Kimi Code console**: the button went to `platform.kimi.ai/console`, the Moonshot Open Platform console that manages API keys for `api.moonshot.ai`. It does not show the Coding plan quota reported in the usage panel, so subscription users landed on a page they are not signed in to — the command and the critical-quota notification now open `www.kimi.ai/code/console` from a single shared constant.
- **The usage summary is readable again**: "Kimi Copilot: Show Usage Stats" assembled a multi-line summary and passed it to `showInformationMessage`, which collapses newlines — quota, limits and token statistics arrived as one unreadable paragraph (only copying preserved the line breaks, and the `░` progress bars were noise). It now opens a quick pick: one row per limit with its reset hint on a line of its own, then the actions, then one row per local statistic.

### Changed

- **The minimum supported VS Code version is now 1.106**, matching what the extension actually needs: it uses `lm.registerLanguageModelChatProvider`, `LanguageModelChatProvider` and `LanguageModelResponsePart`, none of which exist in 1.105 and earlier. The previous `^1.93.0` floor let affected users install the extension and run into runtime failures. `@types/vscode` is pinned to exactly the floor so the declared minimum is also enforced at compile time.

## [1.11.9] - 2026-09-13

### Fixed

- **Errors delivered inside the response stream are now surfaced**: the API can report a failure as an in-stream frame (`data: {"error": …}`) instead of an HTTP status — quota exhaustion in particular arrives after a 200. Such a frame carries no `choices` and was skipped, so the reply ended silently truncated. It is now classified (quota exhaustion reuses the top-up message) and raised as an error (mirrors kimi-code commit `cdbd33c13`).
- **A stream that ends without a finish reason is no longer reported as a successful reply**: a dropped connection, a proxy timeout, or an empty stream used to return normally with `finishReason: null`, so a truncated answer looked complete. It now fails with an explicit message, after the content and usage already streamed are preserved; explicit cancellation is not treated as a failure.
- **Thinking text no longer leaks into the conversation history**: while the proposed `LanguageModelThinkingPart` API is unavailable, reasoning is rendered as markdown, and VS Code kept that block inside the assistant message and replayed it on later turns — the model read its own chain of thought as visible conversation text and the request body grew against the 2 MiB cap. The block is now stripped from the assistant history (a marker quoted in user text is left untouched).
- **`modelConfigs.<model>.thinkingKeep` now works and is declared in the settings schema**: the code read the option and sent `extra_body.thinking.keep`, but it was absent from the manifest (flagged as an unknown property) and had no effect, because previous reasoning was never sent back. With `thinkingKeep: "all"` the history now carries the reasoning returned by VS Code, and the option is documented in the settings UI.

## [1.11.8] - 2026-09-13

### Added

- **Kimi K2.8 Preview support** (`kimi-k2.8`): the Kimi Code API's `kimi-for-coding` alias now serves K2.8 Preview, so the picker entry wired to that alias (`kimi-k2.7-code`) is retired and replaced. The new entry mirrors the catalog the API returns for the alias — 1M context, native vision, `reasoning_effort` low / high / max with a server default of `max` — and uses the K3 request contract (`max_completion_tokens` + `reasoning_effort`) because the K2.x policy cannot express effort levels. It is now the default `kimiCopilot.model`.
- **Structured `reasoning_details` are read and round-tripped**: when a response carries `reasoning_details: [{ index, type: "summary" | "encrypted", … }]` instead of a plain reasoning string, the summaries are streamed as thinking and the items are echoed back on the Partial Mode continuation message alongside `reasoning_content`, so an auto-continued reply resumes with the model's own chain of thought (mirrors kimi-code commit `a0191da44`).

### Changed

- **BMP, HEIC, and HEIF images are accepted** in addition to PNG/JPEG/GIF/WebP, matching what the Kimi API takes; the rejection message now lists the full set. HEIC matters in practice because macOS and iOS screenshots use that format (mirrors kimi-code commit `80480c01d`).

## [1.11.7] - 2026-09-03

### Fixed

- **Cancelling a request now aborts the retry backoff wait too**: previously the backoff sleep resolved early on cancellation but the retry attempt still fired into the dead session, wasting a request. Cancellation is now re-checked after every backoff wait (transient error, degraded media, and context overflow paths), so no retry attempt fires once the user cancels (mirrors kimi-code commit `e6a302b31`: abort stays effective during backoff waits).

### Changed

- **Oversized tool results are truncated to a 50,000-character budget** with a clear `[... truncated: N characters omitted]` marker. Copilot Chat does not cap tool output, so a single runaway result (build log, test dump, huge file read) could push the request body straight into the 2 MiB API cap; the head of the output is preserved so the model can usually continue (mirrors kimi-code's unified tool-result budget, commit `4b044926e`).

## [1.11.6] - 2026-08-21

### Fixed

- **Disabled the OpenAI SDK's hidden internal retries** (`maxRetries: 0`): the SDK's default two silent retries duplicated the provider's own retry budget and did not report progress through `onRetry`. All retries now go through the provider's own retry policy with visible progress (mirrors kimi-code commit `30f56a2d2`).
- **Content-filtered replies are now surfaced immediately**: when a response ends with `finish_reason: content_filter` (provider safety filter), a clear warning is shown in the output channel instead of silently returning an empty reply or auto-continuing — replaying such a request is deterministic and only re-triggers the filter (mirrors kimi-code commit `d96b4a014`).

### Changed

- **Context estimation now counts the full request basis**: top-level tool schemas are included in the token and body-size estimate, so the estimate no longer drops between turns when tool definitions are large (mirrors kimi-code commit `c0b61c6e5`).

## [1.11.5] - 2026-08-10

### Fixed

- **Quota notifications no longer stack**: while a quota warning/critical toast is on screen, new notifications are suppressed and only the highest pending ratio is remembered; once the user dismisses the toast, a single follow-up is shown with the freshest percentage instead of an accumulated queue of near-identical messages.

## [1.11.4] - 2026-08-10

### Changed

- Split provider, API client, helper, and provider test modules to reduce file size and improve VS Code memory usage while preserving behavior.

## [1.11.3] - 2026-08-10

### Added

- **Retry progress reporting** (ported from kimi-code 0.34.0, PR #2697): during automatic retries after a failed model request, a status-bar message now shows "retry N of M in Xs" (transient error / degraded media / context compaction) instead of the chat looking unresponsive; each retry is also logged as a warning in the *Kimi Copilot* output channel.

### Fixed

- Removed unused type imports in `provider-class.ts` left over from the provider split, restoring a clean lint pass.

## [1.11.2] - 2026-08-06

### Added

- **Video analysis in Copilot Chat**: use `@kimi /video` or **Kimi Copilot: Ask About Video** to upload a local video, receive a textual answer, and continue from that answer without retaining the raw video.
- **Workspace indexing exclusions**: generated output, dependencies, VS Code test files, probe artifacts, Git metadata, and VSIX packages are excluded from Explorer search and file watching to reduce open-file and memory pressure.

## [1.11.0] - 2026-08-06

### Added
- **Auto-continue truncated replies** (`kimiCopilot.autoContinueMaxContinuations`): when a reply is cut off by the output budget (`finish_reason: "length"`), the partial reply is sent back as a partial assistant message via Kimi Partial Mode and the model resumes where it stopped. `0` disables the feature. Text replies only — tool-call turns are never continued.

## [1.10.0] - 2026-08-05

### Added
- **Kimi K3 256K model** (`kimi-k3-256k`): the Moderato+ tier 256K-context variant of K3, with reasoning effort `low / high / max` (default `high`), image input, and no video input. The API id `k3-256k` is mapped to the picker id so the live `/models` catalog overrides apply. Verified against the official Kimi Code models documentation and the live `GET /coding/v1/models` catalog.

### Fixed
- **Official Kimi Code model IDs**: picker IDs are now translated to the API IDs expected by the coding endpoint (`k3`, `k3-256k`, `kimi-for-coding`, and `kimi-for-coding-highspeed`), preventing 401 errors such as `other:kimi-k3-256k`.

## [1.9.12] - 2026-08-04

### Fixed
- **Dynamic tool batch relevance**: tool selection no longer pads batches with zero-score definitions up to `dynamicToolMaxCount`; only keyword-matched tools are selected, with a bounded fallback batch (up to 8) when nothing matches.
- **`tool_choice` wire shape**: `tool_choice: "auto"` is now sent only alongside top-level `tools[]`, matching the kosong reference provider; the dynamic-loading path (message-level `messages[].tools`) no longer emits it. Verified against the live Kimi API.

## [1.9.11] - 2026-08-04

### Fixed
- **Timeout truncation diagnostics**: incomplete SSE responses caused by the request timeout are no longer reported as successful streams, preventing malformed downstream JSON. The default timeout is now 180 seconds for long K3 reasoning/tool requests.

## [1.9.10] - 2026-08-04

### Fixed
- **Kimi dynamic tool tokenization**: omit `content` from dynamic `system.tools` messages as required by the API, normalize missing tool descriptions/parameter schemas, and include dynamically loaded definitions in context/body accounting.
- **Long K3 streams**: detect a timeout that otherwise appeared as a successful end-of-stream and increase the default request timeout to three minutes.

## [1.9.9] - 2026-08-04

### Added
- **Kimi dynamic tool loading**: large VS Code/MCP tool inventories are ranked against recent user messages and exposed as bounded `messages[].tools` declarations instead of sending every definition top-level. The behavior is enabled by default and configurable through `dynamicToolLoading`, `dynamicToolMaxCount`, and `dynamicToolMaxBytes`.

## [1.9.8] - 2026-08-04

### Changed
- **Unlimited tool count**: removed the local 128-tool rejection so all tools supplied by VS Code/MCP are forwarded to Kimi. Per-tool name/description/schema, combined tool-definition, request-body, and streaming argument safety limits remain active.

## [1.9.7] - 2026-08-02

### Fixed
- **Bounded catalog and quota parsing**: model and usage response bodies, model metadata, reasoning efforts, and quota rows are now capped before being retained.
- **Refresh deduplication and disposal**: concurrent model/quota refreshes share one request, and clients, trackers, and webviews release timers, listeners, and abort controllers during shutdown.
- **Safer usage webview lifecycle**: hidden panels no longer retain their webview context and active panels are cleared on disposal.
- **Secret storage synchronization**: API-key changes invalidate the server model cache without refreshing on unrelated configuration changes.

## [1.9.6] - 2026-08-02

### Fixed
- **Streaming lifecycle memory**: request timeout and cancellation listeners now remain active until the response body is fully consumed and are disposed on completion, cancellation, early iterator return, and retry-delay exit.
- **Streaming usage overcounting**: usage is recorded once from the final stream state instead of once per usage-bearing chunk, preventing inflated request counts, repeated global-state writes, and redundant UI refreshes.
- **Bounded tool memory**: parallel tool-call arguments now share a 1 MiB aggregate cap; tool count, descriptions, schemas, schema dereference expansion, and the final request body are bounded before dispatch.
- **Safe malformed tool calls**: invalid or truncated arguments now fail explicitly instead of executing a tool with substituted empty input.
- **Reduced transient allocations**: Cyrillic transliteration is single-pass, multi-part user messages avoid a discarded concatenated copy, and image Base64 encoding reuses the existing byte buffer.
- **Non-streaming response guard**: output is capped at 65,536 tokens when streaming is disabled to prevent oversized completions from being buffered in the extension host.

## [1.9.5] - 2026-08-02

### Fixed
- **Reduced memory usage**: bounded fallback reasoning, streaming tool-call, and image buffers to prevent oversized requests from consuming excessive memory.
- **Hardened streaming tool calls**: fragmented calls are reassembled by index, response IDs are normalized and deduplicated, and malformed or truncated arguments are surfaced in the output log instead of being silently treated as valid input.
- **Aligned reasoning effort with the live model catalog**: the picker and request fallback now honor the effort levels returned by `/models`.

## [1.9.3] - 2026-07-30

### Fixed
- **Friendly message for cancelled/timed-out requests**: the OpenAI SDK's `APIUserAbortError` is an `APIError` subclass with `status === undefined`, so a cancelled or timed-out request used to surface as `Kimi API: Request was aborted. (HTTP undefined).` Abort-like errors are now detected before the generic `APIError` status branch, and the user sees a clear "request was cancelled or timed out" message instead.

## [1.9.2] - 2026-07-28

### Added
- **Quota-exhausted 429 fail-fast** (ported from kimi-code kosong `cdbd33c13`): a 429 caused by an exhausted Moonshot quota/balance (`exceeded_current_quota_error`, `insufficient_quota`, or billing wording like "insufficient balance" / "recharge your account") is now distinguished from a transient rate limit. Such errors are no longer retried (previously they could burn the retry budget for nothing), and the user gets a clear "quota or balance is exhausted" message with a link to the Kimi console instead of a generic 429. Transient rate-limit wording (e.g. "token quota per minute") is deliberately not matched.

## [1.9.1] - 2026-07-27

### Added
- **Hardened retries** (ported from kimi-code `9f66ec416` / `074bb9ba1`): transient statuses 408/409/429/529 and 5xx are retried, an embedded upstream `status_code=429` inside a stream error body is recognized, and dropped streams (undici `terminated`, `ECONNRESET`, `socket hang up`) are retried as connection errors. Server `Retry-After` continues to take precedence over local backoff.
- **Degraded-media retry on HTTP 413** (ported from kimi-code `1bf2c9afe`): when the API rejects the request body as too large (413 or a folded 400), images are replaced with text markers and the request is resent once automatically, with a user-visible warning.
- **Unsupported image format refusal** (ported from kimi-code `db61c9e2d`): AVIF/HEIC/BMP/TIFF/ICO images are rejected locally with a clear error instead of poisoning the session with a repeating API 400 on every turn.
- **Vacuous assistant message guard** (ported from kimi-code `71bcfba54`): assistant messages holding neither content nor tool calls are dropped before sending — they used to wedge sessions with a repeating "message must not be empty" 400.

### Fixed
- **Empty system prompt**: the provider no longer injects a `system` message with empty content when `kimiCopilot.systemPrompt` is cleared — the request is sent without a system message instead of being rejected by the API.
- **Explicit thinking off** (ported from kimi-code `3d5d630c1`): when thinking is disabled, `reasoning_effort` is no longer sent on K3 requests and `thinking.keep` is suppressed, so the effort field can't silently switch reasoning back on.

## [1.9.0] - 2026-07-25

### Changed
- **OpenAI SDK**: Replaced raw `fetch()` + manual SSE parsing with the official `openai` SDK (v6.x, same as kimi-code). The SDK's `withResponse()` gives access to `x-trace-id` from response headers before the stream body — trace IDs are now logged for every request.
- **Reasoning dialect auto-detection**: Ported `ReasoningKeyDialect` from kimi-code's kosong layer. The provider now scans `reasoning_content`, `reasoning`, and `reasoning_details` (in priority order) and remembers which key the server used, echoing thinking back under the same key.
- **JSON Schema normalization for tools**: Ported `normalizeKimiToolSchema` + `derefJsonSchema` from kimi-code. Tool input schemas with `$ref` pointers are now dereferenced and missing `type` fields are inferred before sending.
- **Tool call ID sanitization**: Tool call IDs are now normalized to at most 64 characters and safe characters (`a-zA-Z0-9_-`).
- **Completion budget clamping**: `maxTokens` is now clamped against remaining context window space (`min(requested, window − estimatedInput)`), preventing API rejections when the context is near full.
- **Stream instrumentation**: TTFT (time-to-first-token), decode duration, and chunk count are now logged per request alongside the trace-id.
- **Auto-compact threshold**: When the completion budget is cut by more than 50%, auto-compact triggers proactively so the next request has room.
- **Echo thinking / keep**: New `thinkingKeep` option sends previous reasoning content back to the API, improving multi-step tool-calling quality.
- **Message-level tools**: Tools are now injected into the system message as `messages[].tools` for progressive tool disclosure.
- **Context overflow retry**: When the API returns `context_length_exceeded`, auto-compact runs first, then the same request is retried once — no manual resend needed.

### Fixed
- `parseRetryAfterMs` return type changed from `number | undefined` to `number | null` for consistency with the OpenAI SDK error path.

## [1.8.5] - 2026-07-21

### Removed
- Dead code cleanup: unused `KimiModelsResponse` interface, `UsageTracker.getFormattedStats()` / `getContextStats()`, `KimiChatProvider.getUsageTracker()`, `SessionContextTracker.formatStatus()` / `updateOptions()`, and the standalone `estimateTextTokens()` helper (none had any production callers). Also dropped the redundant `DEFAULT_ENDPOINT` fallback in `provider.ts` — `ConfigurationManager.getEndpoint()` already always returns a non-empty URL. No behavior changes.

## [1.8.0] - 2026-07-20

### Added
- **Transliterate optimizer** (`kimiCopilot.modelConfigs.<model>.transliterate`, default `false`): transliterates Cyrillic request content to Latin before sending. Measured effect: 5.3 → 2.7 bytes/token, roughly halving the request body for Cyrillic-heavy chats and delaying the 2 MiB body cap; K3 understands transliterated Russian and still answers in Russian. Applies to text parts, string content and tool arguments; image payloads, tool call ids and function names are untouched. Runs before the context estimator, so the reported byte count reflects what is actually sent. New module `src/transliterate.ts` with unit tests.

### Changed
- K3 limits aligned with live API probing: session context window and per-request cap are both 1048576 (1M). There is no fixed per-request token cap below the window — the only hard stop is the 2 MiB request body. `maxInputTokens` now reports the full window so the Chat "Session Info" popover shows the real context size.

## [1.7.0] - 2026-07-20

### Changed
- The server-resolved `context_length` from `GET /models` is now the source of truth for the session context window (256K Moderato / 1M Allegretto+). The manual `kimiCopilot.plan` hint is only a fallback used before the first successful catalog fetch.
- The per-request API cap (262144 tokens) is now tracked separately from the session context window: a 1M subscription still cannot send more than 262144 tokens in a single request, and the error message now says so explicitly.

### Added
- `SessionContextTracker.getRequestLimit()` — returns the hard per-request cap, clamped to the session window.
- Automatic background refresh of the `/models` catalog when the API rejects a request for context length (HTTP 400) — picks up subscription tier changes (e.g. downgrade from Allegretto+ to Moderato) without a manual refresh.
- A dedicated error message for HTTP 400 context-length rejections explaining the 262144 per-request cap.
- **Auto-compact fallback** (`kimiCopilot.autoCompactOnLimit`, default `true`): when a request exceeds the token limit — either caught by the local pre-flight estimate or rejected by the API with HTTP 400 — the provider warns the user and runs `github.copilot.chat.compact` (the Copilot Chat `/compact` command) once per session, then asks the user to resend the message. Falls back to a manual `/compact` hint when the command is unavailable.
- **Automatic retry on 429 / 5xx** (`kimiCopilot.maxRetries` default 5, `kimiCopilot.retryBaseDelayMs` default 2000, `kimiCopilot.retryMaxDelayMs` default 60000): rate-limit (HTTP 429) and server-error (500/502/503) responses are now retried inside the fetch loop — previously the retry logic only caught network exceptions, so a 429 failed the request immediately. The wait between attempts honors the server `Retry-After` header (delta-seconds or HTTP-date), otherwise exponential backoff with ±25% jitter. A one-time information message tells the user the request is being retried; every attempt is logged to the output channel. Cancellation aborts the wait immediately.
- **2 MiB request-body guard**: the context tracker now also estimates the UTF-8 byte size of the request body and rejects it before sending when it crosses the API's hard 2 MiB cap (confirmed by live probing — the real ceiling is bytes, not tokens; CJK/Cyrillic text weighs 2-3 bytes per character, so ~450-500K tokens is the practical maximum even on a 1M plan). The output channel log shows both the token and the byte estimate.
- **`supports_thinking_type` handling**: parsed from `GET /models` and stored on the model definition. When the server declares `"only"` (all current Kimi Code models), a stale user override `thinking: disabled` is ignored with a warning instead of failing the request.
- **Server `default_effort` wins over the hard-coded default**: K3 now starts at `high` (the server-declared default) instead of the previously hard-coded `max`; an out-of-range `default_effort` is ignored.
- Unit tests covering: server context wins over the plan hint (both directions), per-request cap on a 1M plan, cap shrinking with a smaller server window, `applyServerModels` propagating `serverContextLength` / `supportsThinkingType` / `defaultEffort`, `parseRetryAfterHeader` (delta-seconds / HTTP-date / invalid values), `computeBackoffDelayMs` (Retry-After precedence, cap, exponential growth, jitter bounds), and the 2 MiB body guard (UTF-8 byte counting, override, `formatBytes`).

## [1.4.5] - 2026-07-18

### Fixed
- Reduced default `maxInputTokens` for `kimi-k3` to 262144 (256K) to match the Kimi Code Moderato plan limit. Allegretto+ users can still override to 1M via `kimiCopilot.modelConfigs`.

## [1.4.4] - 2026-07-18

### Fixed
- Added `stream_options: { include_usage: true }` to streaming chat completion requests so the status bar usage counter updates correctly.

## [1.6.1] - 2026-07-20

### Fixed
- Removed `languageModelThinkingPart` from `enabledApiProposals` — the VS Code proposal gate was blocking third-party access. The class is available at runtime because `GitHub.copilot-chat` has it enabled.
- Fixed duplicate reporting of the first `reasoning_content` delta in streaming responses (probe-then-report pattern, same approach as `deepseek-v4-for-copilot`).

### Added
- Unit tests for `formatThinkingAsText`, `tryReportThinkingPart`, and `buildKimiRequest` thinking parameters (K2.x `thinking` vs K3 `reasoning_effort`).

## [1.6.0] - 2026-07-20

### Added
- **Thinking / reasoning content is now displayed** in Copilot Chat. When the Kimi API returns `reasoning_content` in streaming or non-streaming responses, the provider forwards it to the Chat UI via `LanguageModelThinkingPart` (VS Code proposed API) so it renders as a collapsible "Thinking" section. When the proposed API is unavailable, the thinking text falls back to a formatted markdown blockquote prefixed before the first text chunk.

## [1.5.7] - 2026-07-19

### Added
- The extension now fetches the live model catalog from the Kimi Code `GET /models` endpoint with the configured API key on startup (and after setting the API key). Server-returned parameters — context window (`context_length`), capability flags, and thinking effort levels — are layered over the hard-coded model registry, so per-subscription limits (e.g. K3 1M context on Allegretto+) apply automatically.
- The fetched catalog is cached in `globalState` and re-applied on the next start; it is cleared when the API key is removed. On any fetch failure the extension silently falls back to the hard-coded/cached values (details in the "Kimi Copilot" log channel).

## [1.5.6] - 2026-07-18

### Fixed
- Reported Kimi API usage back to Copilot Chat via `LanguageModelDataPart` with mime type `usage`, matching the undocumented convention used by DeepSeek V4 for Copilot. This enables the native "Session Info" / "Context Window" UI to update token counts.

## [1.5.5] - 2026-07-18

### Added
- Added referral links to the README and extension description so new users can subscribe or sign up on Kimi and both sides receive up to 1-Year Membership Credits.

## [1.5.4] - 2026-07-18

### Added
- Added `SessionContextTracker` that estimates the token size of the current chat session (history + prompt + files + images) before sending a request.
- Context usage is shown in the status bar as a percentage (e.g. `Ctx 45%`).
- Added `kimiCopilot.contextWarningThreshold` (default 0.8) and `kimiCopilot.contextErrorThreshold` (default 0.95) settings.
- When the context error threshold is exceeded, the request is rejected with a clear message telling the user to start a new session, run `/compact`, or remove files from the context.
- Added `kimiCopilot.plan` setting (`moderato`/`allegretto`/`allegro`/`vivace`) so K3 can use the higher 1M context window on Allegretto+ while still enforcing the 262144 single-request limit.
- Added unit tests for the session context tracker.

### Changed
- The status bar now shows context usage alongside the existing quota/token summary.
- The usage tooltip and usage panel include the current context estimate when available.

## [1.5.3] - 2026-07-18

### Fixed
- Reduced `kimi-k3` `maxInputTokens` to 262144 to match the Kimi Code API single-request limit (prompt + history + files). Allegretto+ users can still override to 1M via `kimiCopilot.modelConfigs`.
- Reduced `kimi-k3` `maxOutputTokens` to 32768, aligning with the recommended coding-agent maximum.
- Added `singleRequestLimit` and `multiTierContext` metadata to the K3 model definition for clearer limit reporting.

## [1.5.2] - 2026-07-18

### Changed
- Status-bar click now opens a standard VS Code notification popup with the usage summary and action buttons.
- Replaced the QuickPick usage popup with a clearer notification layout: each quota/limit is shown on its own line with an ASCII progress bar, used/remaining counts, and reset time.
- Local token statistics are listed per metric (requests, prompt, completion, total, cached) for easier reading.
- Added "Open details" button in the popup to open the rich editor usage panel.

## [1.5.1] - 2026-07-18

### Added
- Added a detailed usage panel that opens on status-bar click. It shows the Kimi Code quota with a progress bar, remaining credits, reset time, extra usage / booster wallet balance, and local token statistics.
- Added Refresh Quota and Open Kimi Console buttons inside the usage panel.
- Status-bar tooltip now indicates that clicking opens the detailed usage panel.

## [1.5.0] - 2026-07-18

### Fixed
- Restored default `maxInputTokens` for `kimi-k3` to 1048576 (1M) to match the Kimi K3 up-to-1M context window. Users on the Moderato plan can lower it to 262144 via `kimiCopilot.modelConfigs`.
- Added support for Copilot Chat's **Thinking Effort** UI option for `kimi-k3`. Values from the UI (`modelOptions.reasoning_effort` or proposed `modelConfiguration.reasoningEffort`) are now mapped to Kimi's `low`/`high`/`max` and sent to the API, taking precedence over model defaults and per-model config.

### Added
- Added managed Kimi Code quota / usage tracking via the `/usages` endpoint. The status bar now shows the current quota percentage (e.g., `41% used (59 left)`) instead of local token counts, with a hover exposing the full breakdown and any limits.
- Added `Kimi Copilot: Refresh Quota` command to fetch the latest usage on demand.
- Added `Kimi Copilot: Open Kimi Console` command to jump to the Kimi platform console.
- Added quota threshold notifications at 80% (warning) and 95% (critical) to warn before limits are reached.
- Added per-model pricing metadata (`inputCost`, `outputCost`, `cacheCost`, `priceCategory`) to render the native Copilot Chat cost panel for Kimi models.
- Added Kimi K3 support with up to 1M context, `reasoning_effort`, native image input conversion, and K3-specific request parameters.
- Added a command to clear the stored API key and diagnostics for invalid credentials.
- Added local usage statistics tracking (prompt/completion/total/cached tokens and request count) from Kimi API responses, shown in the status bar.
- Added ESLint configuration using `typescript-eslint`.
- Added GitHub Actions CI workflow for build and lint checks.
- Added per-model `modelConfigs` overrides (temperature, topP, max tokens, system prompt, tool calling, etc.).
- Added `kimiCopilot.modelIdOverrides` setting to remap picker model IDs to custom API model IDs.
- Added secure API key storage via VS Code SecretStorage with plain-text fallback for migration.
- Added `Kimi Copilot: Test Connection` command.
- Added `Kimi Copilot: Edit Model Configuration` command.
- Added exponential backoff retry for transient Kimi API errors (429, 5xx).
- Added request latency logging.
- Added unit tests for message/tool conversion helpers.
- Added Prettier configuration and `npm run format` script.

### Changed
- Updated model registry to Kimi K2.x series: `kimi-k2.7-code`, `kimi-k2.7-code-highspeed`, `kimi-k2.6`, `kimi-k2.5`.
- README updated to reflect the current model lineup and settings.
- Improved SSE streaming and non-streaming response handling.
- Improved error mapping for Kimi API HTTP status codes and network failures.
- `Kimi Copilot: Test Connection` now performs a real lightweight API call instead of only listing models.
- `top_p` now respects per-model defaults instead of being hard-coded to 0.95 for every model.
- Upgraded TypeScript `moduleResolution` from `node10` to `node16`.

### Deprecated
- `kimiCopilot.apiKey` plain-text setting is deprecated; use the `Kimi Copilot: Set API Key` command instead.

### Fixed
- Tool calling conversion now correctly accumulates streamed tool call deltas.
- System prompt is only prepended when the request does not already contain one.
- Fixed `Disposable` leak: configuration change listener is now properly disposed.
- Fixed model picker behavior in silent mode by returning an empty model list when `silent` is requested.

## [1.3.0] - 2026-07-10

### Added
- Added support for `kimi-k2.7-code-highspeed` model.
- Added `toolCalling` capability flag per model.

### Changed
- Refactored configuration into `ConfigurationManager`.

## [1.2.0] - 2026-07-09

### Added
- Introduced `kimiCopilot.modelConfigs` per-model overrides.

## [1.1.0] - 2026-07-08

### Changed
- Migrated API key storage from plain-text settings to SecretStorage.

## [1.0.0] - 2026-07-07

### Added
- Initial release with `kimi-k2.7-code` support.
- SSE streaming response support.
- Basic model picker integration for GitHub Copilot Chat.
