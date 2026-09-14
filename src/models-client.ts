import type { KimiServerModelInfo, ModelDefinition } from './types';
import { readBoundedResponseText, ResponseBodyTooLargeError } from './response-body';

// ═══════════════════════════════════════════════════════════════════════
// Kimi Code managed /models client
//
// Fetches the live model catalog from the Kimi Code `/models` endpoint
// using the user's API key. This is the same endpoint the official Kimi
// Code CLI refreshes its config.toml model table from.
//
// Endpoint: GET https://api.kimi.com/coding/v1/models
// Headers:  Authorization: Bearer <api key>
//           Accept: application/json
//
// The server resolves the catalog per token: `context_length` (and even
// model availability) may differ between subscription plans, so values
// returned here take precedence over the hard-coded MODELS table.
// ═══════════════════════════════════════════════════════════════════════

export type KimiModelsFetchResult =
	| { kind: 'ok'; models: readonly KimiServerModelInfo[] }
	| { kind: 'error'; status?: number; message: string };

export const MAX_MODELS_RESPONSE_BYTES = 512 * 1024;
export const MAX_SERVER_MODELS = 128;
const MAX_MODEL_METADATA_CHARS = 256;
const MAX_MODEL_EFFORTS = 16;

function boundedString(value: unknown): string | undefined {
	if (typeof value !== 'string' || value.length === 0) return undefined;
	return value.slice(0, MAX_MODEL_METADATA_CHARS);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStringArray(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out = value
		.slice(0, MAX_MODEL_EFFORTS)
		.map(boundedString)
		.filter((v): v is string => v !== undefined);
	return out.length > 0 ? out : undefined;
}

/** Parse the nested `think_efforts` object: { support, valid_efforts, default_effort }. */
function parseThinkEfforts(value: unknown): {
	supportEfforts: readonly string[] | undefined;
	defaultEffort: string | undefined;
} {
	if (!isRecord(value) || value['support'] !== true) {
		return { supportEfforts: undefined, defaultEffort: undefined };
	}
	const rawDefault = value['default_effort'];
	return {
		supportEfforts: parseStringArray(value['valid_efforts']),
		defaultEffort:
			typeof rawDefault === 'string' && rawDefault.length > 0 ? rawDefault : undefined,
	};
}

function toModelInfo(item: unknown): KimiServerModelInfo | undefined {
	if (!isRecord(item)) {
		return undefined;
	}
	const id = boundedString(item['id']);
	if (!id) return undefined;
	const contextLength = Number(item['context_length']);
	if (!Number.isInteger(contextLength) || contextLength <= 0) {
		return undefined;
	}
	const displayName = boundedString(item['display_name']);
	const thinkEfforts = parseThinkEfforts(item['think_efforts']);
	const thinkingType = item['supports_thinking_type'];
	return {
		id,
		contextLength,
		supportsReasoning: Boolean(item['supports_reasoning']),
		supportsImageIn: Boolean(item['supports_image_in']),
		supportsVideoIn: Boolean(item['supports_video_in']),
		supportsToolUse: Object.hasOwn(item, 'supports_tool_use')
			? Boolean(item['supports_tool_use'])
			: true,
		displayName,
		supportsThinkingType:
			thinkingType === 'only' || thinkingType === 'no' || thinkingType === 'both'
				? thinkingType
				: undefined,
		supportEfforts: thinkEfforts.supportEfforts ? [...thinkEfforts.supportEfforts] : undefined,
		defaultEffort: thinkEfforts.defaultEffort,
	};
}

export function sanitizeServerModels(
	models: readonly KimiServerModelInfo[],
): KimiServerModelInfo[] {
	const sanitized: KimiServerModelInfo[] = [];
	for (const model of models.slice(0, MAX_SERVER_MODELS)) {
		const parsed = toModelInfo({
			id: model.id,
			context_length: model.contextLength,
			supports_reasoning: model.supportsReasoning,
			supports_image_in: model.supportsImageIn,
			supports_video_in: model.supportsVideoIn,
			supports_tool_use: model.supportsToolUse,
			display_name: model.displayName,
			supports_thinking_type: model.supportsThinkingType,
			think_efforts: {
				support: Boolean(model.supportEfforts?.length),
				valid_efforts: model.supportEfforts,
				default_effort: model.defaultEffort,
			},
		});
		if (parsed) sanitized.push(parsed);
	}
	return sanitized;
}

/**
 * GET {modelsEndpoint} with Bearer auth. Returns a discriminated result so
 * callers can degrade gracefully (401/402/403 = credential/subscription
 * problems, everything else = transient or schema issues).
 */
export async function fetchKimiModels(
	apiKey: string,
	modelsEndpoint: string,
	timeoutMs = 15000,
): Promise<KimiModelsFetchResult> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(modelsEndpoint, {
			headers: {
				Authorization: `Bearer ${apiKey}`,
				Accept: 'application/json',
			},
			signal: controller.signal,
		});
		const text = await readBoundedResponseText(response, MAX_MODELS_RESPONSE_BYTES);
		if (!response.ok) {
			return {
				kind: 'error',
				status: response.status,
				message: `GET /models failed (HTTP ${response.status})${text ? `: ${text.slice(0, 200)}` : ''}`,
			};
		}
		let payload: unknown;
		try {
			payload = JSON.parse(text);
		} catch {
			return { kind: 'error', message: 'The /models response was not valid JSON.' };
		}
		if (!isRecord(payload) || !Array.isArray(payload['data'])) {
			return { kind: 'error', message: 'Unexpected /models response shape.' };
		}
		const models = payload['data']
			.slice(0, MAX_SERVER_MODELS)
			.map(toModelInfo)
			.filter((m): m is KimiServerModelInfo => m !== undefined);
		if (models.length === 0) {
			return { kind: 'error', message: 'The /models response contained no usable models.' };
		}
		return { kind: 'ok', models };
	} catch (error) {
		const message =
			error instanceof ResponseBodyTooLargeError
				? `GET /models response exceeded ${String(MAX_MODELS_RESPONSE_BYTES)} bytes`
				: controller.signal.aborted
				? `GET /models timed out after ${timeoutMs}ms`
				: error instanceof Error
					? error.message
					: String(error);
		return { kind: 'error', message };
	} finally {
		clearTimeout(timer);
	}
}

// ── Mapping API model ids → picker model ids ─────────────────────────────
//
// The /models payload uses API ids (`k3`, `kimi-for-coding`, ...), while the
// picker registry in models.ts is keyed by VS Code picker ids (`kimi-k3`,
// `kimi-k2.7-code`, ...). Explicit pairs cover the known catalog; the
// fallback also accepts a direct id match so custom deployments work.
const API_TO_PICKER_ID: Readonly<Record<string, string>> = {
	'k3': 'kimi-k3',
	'k3-256k': 'kimi-k3-256k',
	// The `kimi-for-coding` alias is the coding model of the day; since
	// 2026-09 the API returns it with displayName "K2.8 Preview".
	'kimi-for-coding': 'kimi-k2.8',
	'kimi-for-coding-highspeed': 'kimi-k2.7-code-highspeed',
};

function findPickerModel(
	apiModel: KimiServerModelInfo,
	registry: readonly ModelDefinition[],
): ModelDefinition | undefined {
	const mapped = API_TO_PICKER_ID[apiModel.id];
	if (mapped) {
		const byMapping = registry.find((m) => m.id === mapped);
		if (byMapping) return byMapping;
	}
	return registry.find((m) => m.id === apiModel.id);
}

function clampEffort(
	effort: string | undefined,
	valid: readonly string[] | undefined,
): 'low' | 'high' | 'max' | undefined {
	if (effort === 'low' || effort === 'high' || effort === 'max') {
		if (valid && valid.length > 0 && !valid.includes(effort)) return undefined;
		return effort;
	}
	return undefined;
}

/**
 * Applies the server-returned catalog on top of the hard-coded registry.
 * Only fields the server actually declares are overwritten; pricing, request
 * policy and other local-only metadata survive. Returns a NEW array — the
 * input registry is not mutated.
 */
export function applyServerModels(
	registry: readonly ModelDefinition[],
	serverModels: readonly KimiServerModelInfo[],
): ModelDefinition[] {
	return registry.map((local) => {
		const server = serverModels.find((s) => findPickerModel(s, [local]) !== undefined);
		if (!server) return local;

		const next: ModelDefinition = { ...local, capabilities: { ...local.capabilities } };

		// Context window comes from the server (per-subscription value) and is
		// the source of truth for the session limit — no manual plan hint needed.
		next.maxInputTokens = server.contextLength;
		next.serverContextLength = server.contextLength;
		if (local.multiTierContext) {
			// The per-request cap never exceeds the context window.
			next.multiTierContext = {
				default: Math.min(local.multiTierContext.default, server.contextLength),
				allegretto: server.contextLength,
			};
		}
		if (local.singleRequestLimit !== undefined) {
			// No fixed per-request token cap below the context window: the
			// cap follows the subscription window and only shrinks when the
			// server window is smaller. The model's token limit is the real stop.
			next.singleRequestLimit = Math.min(local.singleRequestLimit, server.contextLength);
		}

		// Capabilities declared by the server.
		next.capabilities = {
			toolCalling: server.supportsToolUse,
			imageInput: server.supportsImageIn,
			thinking: server.supportsReasoning,
		};
		if (server.supportsThinkingType !== undefined) {
			next.supportsThinkingType = server.supportsThinkingType;
		}
		const reasoningEfforts = server.supportEfforts?.filter(
			(effort): effort is 'low' | 'high' | 'max' =>
				effort === 'low' || effort === 'high' || effort === 'max',
		);
		if (reasoningEfforts && reasoningEfforts.length > 0) {
			next.reasoningEfforts = [...reasoningEfforts];
		}

		// Reasoning effort levels (only when the server declares them). The
		// server default_effort wins over the hard-coded default — e.g. K3
		// ships default_effort: "high" while the local table says "max".
		if (server.supportEfforts && server.supportEfforts.length > 0) {
			const defaultEffort = clampEffort(server.defaultEffort, server.supportEfforts);
			if (defaultEffort !== undefined) {
				next.defaults = { ...local.defaults, reasoningEffort: defaultEffort };
			}
		}

		return next;
	});
}
