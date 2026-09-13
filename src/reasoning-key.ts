/**
 * The OpenAI-compatible Chat Completions ecosystem never standardized a wire
 * field for reasoning/thinking content. Three names circulate in the wild:
 *
 * - `reasoning_content` — DeepSeek's original convention, used by the Moonshot
 *   Kimi API, pre-rename vLLM, and most OpenAI-compatible gateways.
 * - `reasoning_details` — OpenRouter.
 * - `reasoning` — OpenAI's GPT-OSS guidance; current vLLM renamed to this.
 *
 * Inbound we accept any of them via a priority scan; outbound we echo back the
 * dialect the peer actually spoke, learned per endpoint by ReasoningKeyDialect.
 *
 * Ported from kimi-code: packages/kosong/src/providers/reasoning-key.ts
 */

// Inbound scan order; the first entry doubles as the default outbound dialect.
export const KNOWN_REASONING_KEYS = [
  'reasoning_content',
  'reasoning_details',
  'reasoning',
] as const;

export type ReasoningKey = (typeof KNOWN_REASONING_KEYS)[number];

export const DEFAULT_REASONING_KEY: ReasoningKey = KNOWN_REASONING_KEYS[0];

/**
 * Find the reasoning text on an inbound chat-completions message or stream
 * delta, returning the wire key it was found under.
 */
export function extractReasoning(
  source: unknown,
  explicitKey?: string,
): { key: string; value: string } | undefined {
  if (typeof source !== 'object' || source === null) return undefined;
  const record = source as Record<string, unknown>;
  const keys: readonly string[] = explicitKey !== undefined ? [explicitKey] : KNOWN_REASONING_KEYS;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return { key, value };
  }
  return undefined;
}

/**
 * Per-endpoint reasoning-field dialect: observes inbound responses, remembers
 * which wire key carried reasoning, and echoes that key when serializing
 * thinking back into outbound messages ("reply in the dialect the peer spoke").
 *
 * Precedence: an explicit constructor key always wins and disables detection;
 * otherwise the last observed key; otherwise DEFAULT_REASONING_KEY.
 */
export class ReasoningKeyDialect {
  private _detected: string | undefined;

  constructor(private readonly _explicitKey?: string) {}

  /**
   * Extract reasoning text from an inbound message or stream delta, remembering
   * the key it arrived under (unless an explicit key pins the dialect).
   */
  observe(source: unknown): string | undefined {
    const found = extractReasoning(source, this._explicitKey);
    if (found === undefined) return undefined;
    if (this._explicitKey === undefined) {
      this._detected = found.key;
    }
    return found.value;
  }

  /** The wire key to serialize thinking content into on outbound messages. */
  outboundKey(): string {
    return this._explicitKey ?? this._detected ?? DEFAULT_REASONING_KEY;
  }
}

// ═══════════════════════════════════════════════════════════════════════
// Structured reasoning — `reasoning_details`
// ═══════════════════════════════════════════════════════════════════════
//
// Newer Kimi models answer with structured reasoning instead of a plain
// string: `reasoning_details: [{ index, type: 'summary' | 'encrypted',
// summary?, encrypted? }]`, where `summary` is displayable thinking text and
// `encrypted` is an opaque blob the model needs back to resume its own chain
// of thought. Ported from kimi-code commit a0191da44 (agent-core-v2
// `requester/bases/openai/reasoning-key.ts`).
//
// Semantics preserved from upstream:
// - parts accumulate per `index`; the position in the array is the fallback
//   index when the item omits one;
// - an explicit `type` other than summary/encrypted marks the item as a
//   foreign dialect and it is skipped entirely;
// - outbound, each think part becomes a `summary` item and each encrypted
//   blob an `encrypted` item.

export const REASONING_DETAILS_KEY = 'reasoning_details';

/** One accumulated reasoning element, keyed by its wire index. */
export interface ReasoningDetailsElement {
	readonly index: number;
	readonly summary?: string;
	readonly encrypted?: string;
}

/** Outbound shape of one `reasoning_details` array item. */
export interface KimiReasoningDetail {
	type: 'summary' | 'encrypted';
	summary?: string;
	encrypted?: string;
}

function toReasoningDetailsElement(
	value: unknown,
	position: number,
): ReasoningDetailsElement | undefined {
	if (typeof value !== 'object' || value === null) return undefined;
	const record = value as Record<string, unknown>;
	const type = typeof record['type'] === 'string' ? (record['type'] as string) : undefined;
	if (type !== undefined && type !== 'summary' && type !== 'encrypted') return undefined;
	const index = typeof record['index'] === 'number' ? (record['index'] as number) : position;
	const summary = typeof record['summary'] === 'string' ? (record['summary'] as string) : undefined;
	const encrypted =
		typeof record['encrypted'] === 'string' ? (record['encrypted'] as string) : undefined;
	return { index, summary, encrypted };
}

/**
 * Reads the structured `reasoning_details` array off an inbound message or
 * stream delta. Returns `undefined` when the field is absent or not an array
 * (i.e. the peer speaks the plain-string dialect).
 */
export function extractReasoningDetails(
	source: unknown,
): ReasoningDetailsElement[] | undefined {
	if (typeof source !== 'object' || source === null) return undefined;
	const value = (source as Record<string, unknown>)[REASONING_DETAILS_KEY];
	if (!Array.isArray(value)) return undefined;
	const elements: ReasoningDetailsElement[] = [];
	for (const [position, item] of value.entries()) {
		const element = toReasoningDetailsElement(item, position);
		if (element !== undefined) elements.push(element);
	}
	return elements;
}

/**
 * Merges reasoning elements by index: summaries concatenate (a model may
 * stream one element's text over several chunks) while the first encrypted
 * blob for an index wins. Mirrors kimi-code's `mergeInPlace` rules.
 */
export function mergeReasoningDetails(
	target: readonly ReasoningDetailsElement[],
	source: readonly ReasoningDetailsElement[],
): ReasoningDetailsElement[] {
	const byIndex = new Map<number, ReasoningDetailsElement>();
	for (const element of [...target, ...source]) {
		const existing = byIndex.get(element.index);
		if (existing === undefined) {
			byIndex.set(element.index, {
				index: element.index,
				summary: element.summary,
				encrypted: element.encrypted,
			});
			continue;
		}
		const summary = `${existing.summary ?? ''}${element.summary ?? ''}`;
		byIndex.set(element.index, {
			index: element.index,
			summary: summary.length > 0 ? summary : undefined,
			// The first blob for an index wins: a replayed or duplicated element
			// must not replace the blob the model already handed over.
			encrypted: existing.encrypted ?? element.encrypted,
		});
	}
	return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

/** Serializes accumulated elements back into the wire `reasoning_details` shape. */
export function reasoningDetailsToWire(
	elements: readonly ReasoningDetailsElement[],
): KimiReasoningDetail[] {
	const out: KimiReasoningDetail[] = [];
	for (const element of elements) {
		if (element.summary !== undefined && element.summary.length > 0) {
			out.push({ type: 'summary', summary: element.summary });
		}
		if (element.encrypted !== undefined && element.encrypted.length > 0) {
			out.push({ type: 'encrypted', encrypted: element.encrypted });
		}
	}
	return out;
}

/** Displayable thinking text of an element list (summaries only). */
export function reasoningDetailsText(
	elements: readonly ReasoningDetailsElement[],
): string {
	return elements.map((element) => element.summary ?? '').join('');
}
