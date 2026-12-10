import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createProvider, type Api, type Model, type Provider, type ProviderStreams } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { config } from "../config.ts";

export const CUSTOM_PROVIDER_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;
export type CustomProviderApi = (typeof CUSTOM_PROVIDER_APIS)[number];

export type CustomModelCost = { input: number; output: number; cacheRead: number; cacheWrite: number };

export type CustomModelSpec = {
	id: string;
	name: string;
	reasoning: boolean;
	vision: boolean;
	contextWindow: number;
	maxTokens: number;
	cost?: CustomModelCost;
};

export type CustomProviderSpec = {
	id: string;
	name: string;
	api: CustomProviderApi;
	baseUrl: string;
	keyless?: boolean;
	headers?: Record<string, string>;
	models: CustomModelSpec[];
	createdAt: number;
	updatedAt: number;
};

export type DiscoveredModel = CustomModelSpec & {
	detected: {
		reasoning?: boolean;
		vision?: boolean;
		contextWindow?: boolean;
		maxTokens?: boolean;
	};
	nonChat?: boolean;
};

export type ProbeResult = {
	ok: boolean;
	baseUrl: string;
	probedUrl?: string;
	status?: number;
	error?: string;
	models: DiscoveredModel[];
};

const ZERO_COST: CustomModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export function isCustomProviderApi(v: unknown): v is CustomProviderApi {
	return typeof v === "string" && (CUSTOM_PROVIDER_APIS as readonly string[]).includes(v);
}

/** Validate and normalize a user-supplied base URL. Strips trailing slashes; strips `/v1` for Anthropic SDK. */
export function normalizeCustomBaseUrl(api: CustomProviderApi, raw: string): string {
	let parsed: URL;
	try {
		parsed = new URL(raw.trim());
	} catch {
		throw new Error("Base URL must be a valid http:// or https:// URL");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("Base URL must start with http:// or https://");
	}
	let normalized = parsed.toString().replace(/\/+$/, "");
	if (api === "anthropic-messages") normalized = normalized.replace(/\/v1$/i, "");
	return normalized;
}

/** Generate a clean, collision-free provider id from a display name. */
export function slugifyProviderId(name: string, existingIds: Iterable<string>, reservedIds: Iterable<string>): string {
	const existing = new Set(existingIds);
	const reserved = new Set(reservedIds);
	let base = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	if (!base) base = "custom";
	if (reserved.has(base)) base = `custom-${base}`.slice(0, 48);
	let candidate = base;
	let i = 2;
	while (existing.has(candidate) || reserved.has(candidate)) {
		candidate = `${base.slice(0, 42)}-${i++}`;
	}
	return candidate;
}

/** Persist custom provider definitions in `<dataDir>/custom-providers.json` (secrets stay in credentials.enc.json). */
export class CustomProviderStore {
	constructor(readonly path: string = config.customProvidersFile) {}

	list(): CustomProviderSpec[] {
		if (!existsSync(this.path)) return [];
		try {
			const parsed = JSON.parse(readFileSync(this.path, "utf8"));
			if (!Array.isArray(parsed?.providers)) return [];
			return parsed.providers.filter((p: unknown): p is CustomProviderSpec => !!p && typeof p === "object" && typeof (p as CustomProviderSpec).id === "string");
		} catch {
			return [];
		}
	}

	get(id: string): CustomProviderSpec | undefined {
		return this.list().find((p) => p.id === id);
	}

	saveAll(providers: CustomProviderSpec[]) {
		mkdirSync(dirname(this.path), { recursive: true });
		const tmp = `${this.path}.tmp-${process.pid}`;
		writeFileSync(tmp, JSON.stringify({ v: 1, providers }, null, 2));
		renameSync(tmp, this.path);
	}

	upsert(spec: CustomProviderSpec): CustomProviderSpec {
		const all = this.list();
		const idx = all.findIndex((p) => p.id === spec.id);
		if (idx >= 0) all[idx] = spec;
		else all.push(spec);
		this.saveAll(all);
		return spec;
	}

	delete(id: string): boolean {
		const all = this.list();
		const next = all.filter((p) => p.id !== id);
		if (next.length === all.length) return false;
		this.saveAll(next);
		return true;
	}
}

function apiImpl(api: CustomProviderApi): ProviderStreams {
	switch (api) {
		case "openai-completions":
			return openAICompletionsApi();
		case "openai-responses":
			return openAIResponsesApi();
		case "anthropic-messages":
			return anthropicMessagesApi();
		case "google-generative-ai":
			return googleGenerativeAIApi();
	}
}

/** Build a live pi-ai Provider from a saved CustomProviderSpec. */
export function buildCustomProvider(spec: CustomProviderSpec): Provider<Api> {
	const models: Model<Api>[] = spec.models.map((m) => ({
		id: m.id,
		name: m.name || m.id,
		api: spec.api,
		provider: spec.id,
		baseUrl: spec.baseUrl,
		reasoning: !!m.reasoning,
		input: m.vision ? ["text", "image"] : ["text"],
		cost: m.cost ?? ZERO_COST,
		contextWindow: Math.max(1024, Math.round(m.contextWindow || 128_000)),
		maxTokens: Math.max(256, Math.round(m.maxTokens || 8192)),
		...(spec.headers && Object.keys(spec.headers).length ? { headers: spec.headers } : {}),
	}));

	return createProvider({
		id: spec.id,
		name: spec.name,
		baseUrl: spec.baseUrl,
		...(spec.headers && Object.keys(spec.headers).length ? { headers: spec.headers } : {}),
		auth: {
			apiKey: {
				name: `${spec.name} API key`,
				resolve: async ({ credential, signal }) => {
					signal.throwIfAborted();
					if (credential?.key) {
						return { auth: { apiKey: credential.key }, env: credential.env, source: "stored credential" };
					}
					if (spec.keyless) {
						// pi-ai adapters check for a truthy apiKey unless custom auth headers are present.
						return { auth: { apiKey: "none" }, source: "no key required" };
					}
					return undefined;
				},
			},
		},
		models,
		api: apiImpl(spec.api),
	});
}

// ------------------------------------------------------------------ model & capability discovery

const NON_CHAT_ID = /(^|[-/:_.])(embed(ding)?s?|text-embedding|whisper|tts-\d|dall-e|moderation|omni-moderation|rerank(er)?|transcribe|realtime)([-/:_.]|$)/i;
const VISION_ID = /(-vl\b|vision|llava|pixtral|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|claude-3|claude-4|claude-5|gemini-|gemma-3|llama-4|qwen[\d.]*-vl|internvl|minicpm-v)/i;
const REASONING_ID = /(^|[-/:_.])(o1|o3|o4|gpt-5|r1|qwq|qwen3|reasoner|thinking|thought|deepseek-r|claude-(3-7|sonnet-4|opus-4|haiku-4-5|haiku-5|sonnet-5|opus-5)|gemini-2\.5|gemini-3)/i;

function num(v: unknown): number | undefined {
	if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
	if (typeof v === "string" && v.trim()) {
		const n = Number(v);
		if (Number.isFinite(n) && n > 0) return n;
	}
	return undefined;
}

function costNum(v: unknown): number {
	const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : 0;
	return Number.isFinite(n) && n >= 0 ? n : 0;
}

function extractModel(raw: Record<string, any>, api: CustomProviderApi, ollama?: { capabilities?: string[]; contextLength?: number }, litellm?: Record<string, any>, lmstudio?: Record<string, any>): DiscoveredModel | undefined {
	let id = typeof raw.id === "string" ? raw.id : typeof raw.name === "string" ? raw.name : "";
	if (!id) return undefined;
	if (api === "google-generative-ai" && id.startsWith("models/")) id = id.slice("models/".length);

	const displayName =
		(typeof raw.display_name === "string" && raw.display_name) ||
		(typeof raw.displayName === "string" && raw.displayName) ||
		(typeof raw.name === "string" && raw.name !== id && !raw.name.startsWith("models/") ? raw.name : "") ||
		id;

	const info = (litellm?.model_info && typeof litellm.model_info === "object" ? litellm.model_info : undefined) ?? (raw.model_info && typeof raw.model_info === "object" ? raw.model_info : undefined);

	// Non-chat detection (embeddings, TTS, whisper, image-gen, moderation)
	const explicitNonChat =
		raw.type === "embeddings" ||
		raw.type === "embedding" ||
		raw.type === "audio" ||
		raw.type === "image" ||
		lmstudio?.type === "embeddings" ||
		(Array.isArray(raw.supportedGenerationMethods) && !raw.supportedGenerationMethods.includes("generateContent") && !raw.supportedGenerationMethods.includes("streamGenerateContent"));
	const nonChat = explicitNonChat || NON_CHAT_ID.test(id);

	// Vision capability
	let visionDetected: boolean | undefined;
	if (typeof raw.supports_vision === "boolean") visionDetected = raw.supports_vision;
	else if (typeof raw.vision === "boolean") visionDetected = raw.vision;
	else if (typeof info?.supports_vision === "boolean") visionDetected = info.supports_vision;
	else if (raw.capabilities && typeof raw.capabilities === "object" && !Array.isArray(raw.capabilities) && typeof raw.capabilities.image_input?.supported === "boolean") visionDetected = raw.capabilities.image_input.supported;
	else if (Array.isArray(raw.capabilities)) visionDetected = raw.capabilities.includes("vision");
	else if (Array.isArray(ollama?.capabilities)) visionDetected = ollama.capabilities.includes("vision");
	else if (Array.isArray(raw.input_modalities)) visionDetected = raw.input_modalities.includes("image");
	else if (Array.isArray(raw.architecture?.input_modalities)) visionDetected = raw.architecture.input_modalities.includes("image");
	else if (typeof raw.architecture?.modality === "string") visionDetected = /image/i.test(raw.architecture.modality.split("->")[0] ?? raw.architecture.modality);
	else if (lmstudio?.type === "vlm") visionDetected = true;
	else if (lmstudio?.type === "llm") visionDetected = false;

	// Reasoning / thinking capability
	let reasoningDetected: boolean | undefined;
	if (typeof raw.supports_reasoning === "boolean") reasoningDetected = raw.supports_reasoning;
	else if (typeof raw.reasoning === "boolean") reasoningDetected = raw.reasoning;
	else if (typeof raw.thinking === "boolean") reasoningDetected = raw.thinking;
	else if (typeof info?.supports_reasoning === "boolean") reasoningDetected = info.supports_reasoning;
	else if (raw.capabilities && typeof raw.capabilities === "object" && !Array.isArray(raw.capabilities) && typeof raw.capabilities.thinking?.supported === "boolean") reasoningDetected = raw.capabilities.thinking.supported;
	else if (Array.isArray(raw.capabilities)) reasoningDetected = raw.capabilities.includes("thinking") || raw.capabilities.includes("reasoning");
	else if (Array.isArray(ollama?.capabilities)) reasoningDetected = ollama.capabilities.includes("thinking") || ollama.capabilities.includes("reasoning");
	else if (Array.isArray(raw.supported_parameters)) reasoningDetected = raw.supported_parameters.includes("reasoning") || raw.supported_parameters.includes("include_reasoning");

	// Context window
	const ctxDetected =
		num(raw.context_window) ??
		num(raw.context_length) ??
		num(raw.max_model_len) ??
		num(raw.max_context_length) ??
		num(raw.max_input_tokens) ??
		num(raw.inputTokenLimit) ??
		num(raw.top_provider?.context_length) ??
		num(lmstudio?.max_context_length) ??
		num(ollama?.contextLength) ??
		num(info?.max_input_tokens) ??
		num(info?.max_tokens);

	// Max output tokens
	const maxDetected =
		num(raw.max_output_tokens) ??
		num(raw.max_completion_tokens) ??
		num(raw.max_tokens) ??
		num(raw.outputTokenLimit) ??
		num(raw.top_provider?.max_completion_tokens) ??
		num(info?.max_output_tokens) ??
		num(info?.max_tokens);

	const contextWindow = Math.round(ctxDetected ?? (/claude-/i.test(id) ? 200_000 : /gemini-/i.test(id) ? 1_000_000 : 128_000));
	const maxTokens = Math.round(maxDetected ?? Math.min(16_384, Math.max(4096, Math.floor(contextWindow / 4))));

	// Pricing ($ per 1M tokens)
	let cost: CustomModelCost | undefined;
	if (raw.pricing && typeof raw.pricing === "object") {
		const input = +(costNum(raw.pricing.prompt) * 1_000_000).toFixed(4);
		const output = +(costNum(raw.pricing.completion) * 1_000_000).toFixed(4);
		const cacheRead = +(costNum(raw.pricing.input_cache_read) * 1_000_000).toFixed(4);
		const cacheWrite = +(costNum(raw.pricing.input_cache_write) * 1_000_000).toFixed(4);
		if (input || output || cacheRead || cacheWrite) cost = { input, output, cacheRead, cacheWrite };
	} else if (info && (info.input_cost_per_token !== undefined || info.output_cost_per_token !== undefined)) {
		const input = +(costNum(info.input_cost_per_token) * 1_000_000).toFixed(4);
		const output = +(costNum(info.output_cost_per_token) * 1_000_000).toFixed(4);
		if (input || output) cost = { input, output, cacheRead: 0, cacheWrite: 0 };
	}

	return {
		id,
		name: displayName,
		reasoning: reasoningDetected ?? (!nonChat && REASONING_ID.test(id)),
		vision: visionDetected ?? (!nonChat && VISION_ID.test(id)),
		contextWindow,
		maxTokens,
		...(cost ? { cost } : {}),
		detected: {
			reasoning: reasoningDetected !== undefined,
			vision: visionDetected !== undefined,
			contextWindow: ctxDetected !== undefined,
			maxTokens: maxDetected !== undefined,
		},
		...(nonChat ? { nonChat: true } : {}),
	};
}

async function fetchJson(url: string, init: RequestInit, timeoutMs = 12_000): Promise<{ ok: boolean; status: number; json?: any; text?: string }> {
	const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
	const text = await res.text();
	let json: any;
	try {
		json = JSON.parse(text);
	} catch {
		// non-JSON body
	}
	return { ok: res.ok, status: res.status, json, text };
}

function buildAuthHeaders(api: CustomProviderApi, apiKey?: string, extra?: Record<string, string>): Record<string, string> {
	const headers: Record<string, string> = { accept: "application/json", ...extra };
	const key = apiKey?.trim();
	if (!key) return headers;
	if (api === "anthropic-messages") {
		headers["x-api-key"] = key;
		headers["anthropic-version"] ??= "2023-06-01";
	} else if (api === "google-generative-ai") {
		headers["x-goog-api-key"] = key;
	} else {
		headers.authorization = `Bearer ${key}`;
	}
	return headers;
}

function extractRawModels(json: any): Record<string, any>[] | undefined {
	if (!json) return undefined;
	if (Array.isArray(json.data)) return json.data;
	if (Array.isArray(json.models)) return json.models;
	if (Array.isArray(json)) return json;
	return undefined;
}

/** Query a custom provider endpoint for its models and advertised capabilities. */
export async function probeCustomProvider(input: { api: CustomProviderApi; baseUrl: string; apiKey?: string; headers?: Record<string, string> }): Promise<ProbeResult> {
	const normalized = normalizeCustomBaseUrl(input.api, input.baseUrl);
	const headers = buildAuthHeaders(input.api, input.apiKey, input.headers);

	const candidates: { probeUrl: string; effectiveBaseUrl: string }[] = [];
	if (input.api === "anthropic-messages") {
		candidates.push({ probeUrl: `${normalized}/v1/models`, effectiveBaseUrl: normalized });
	} else if (input.api === "google-generative-ai") {
		candidates.push({ probeUrl: `${normalized}/models`, effectiveBaseUrl: normalized });
		if (!/\/v\d[^/]*$/i.test(new URL(normalized).pathname)) {
			candidates.push({ probeUrl: `${normalized}/v1beta/models`, effectiveBaseUrl: `${normalized}/v1beta` });
			candidates.push({ probeUrl: `${normalized}/v1/models`, effectiveBaseUrl: `${normalized}/v1` });
		}
	} else {
		candidates.push({ probeUrl: `${normalized}/models`, effectiveBaseUrl: normalized });
		if (!/\/v\d+$/i.test(new URL(normalized).pathname)) {
			candidates.push({ probeUrl: `${normalized}/v1/models`, effectiveBaseUrl: `${normalized}/v1` });
		}
	}

	let lastStatus: number | undefined;
	let lastError = "";
	let matched: { probeUrl: string; effectiveBaseUrl: string; rawList: Record<string, any>[] } | undefined;

	for (const c of candidates) {
		try {
			const res = await fetchJson(c.probeUrl, { method: "GET", headers });
			lastStatus = res.status;
			if (res.ok) {
				const rawList = extractRawModels(res.json);
				if (rawList) {
					matched = { ...c, rawList };
					break;
				}
				lastError = `Endpoint returned ${res.status} without a model list`;
				continue;
			}
			const detail = res.json?.error?.message || res.json?.message || res.text?.slice(0, 160) || "";
			lastError = `HTTP ${res.status}${detail ? `: ${detail}` : ""}`;
			// Don't retry fallback URLs on auth failures — the endpoint recognized the route and rejected the key.
			if (res.status === 401 || res.status === 403) break;
		} catch (err) {
			lastError = err instanceof Error ? err.message : String(err);
		}
	}

	// Ollama fallback when /models isn't served or to enrich `/v1/models` with `capabilities` & `context_length`.
	const origin = new URL(normalized).origin;
	const ollamaDetails = new Map<string, { capabilities?: string[]; contextLength?: number }>();
	const litellmMap = new Map<string, Record<string, any>>();
	const lmstudioMap = new Map<string, Record<string, any>>();

	if (input.api === "openai-completions" || input.api === "openai-responses") {
		if (!matched) {
			try {
				const tags = await fetchJson(`${origin}/api/tags`, { method: "GET", headers }, 4000);
				if (tags.ok && Array.isArray(tags.json?.models)) {
					matched = {
						probeUrl: `${origin}/api/tags`,
						effectiveBaseUrl: /\/v\d+$/i.test(normalized) ? normalized : `${origin}/v1`,
						rawList: tags.json.models.map((m: any) => ({ id: m.name ?? m.model, name: m.name ?? m.model })),
					};
				}
			} catch {
				// Not an Ollama endpoint
			}
		}

		if (matched) {
			// Best-effort enrichment: Ollama `/api/show`, LiteLLM `/model/info`, LM Studio `/api/v0/models`
			const baseForExtra = matched.effectiveBaseUrl.replace(/\/v1$/i, "");
			await Promise.all([
				(async () => {
					try {
						const tags = await fetchJson(`${origin}/api/tags`, { method: "GET", headers }, 2500);
						if (!tags.ok || !Array.isArray(tags.json?.models)) return;
						const ids = matched!.rawList.map((r) => String(r.id ?? r.name ?? "")).filter(Boolean).slice(0, 25);
						await Promise.all(
							ids.map(async (name) => {
								try {
									const show = await fetchJson(`${origin}/api/show`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ name }) }, 2500);
									if (!show.ok || !show.json) return;
									const caps = Array.isArray(show.json.capabilities) ? show.json.capabilities.map(String) : undefined;
									let contextLength: number | undefined;
									if (show.json.model_info && typeof show.json.model_info === "object") {
										for (const [k, v] of Object.entries(show.json.model_info)) {
											if (k.endsWith(".context_length") && typeof v === "number" && v > 0) {
												contextLength = v;
												break;
											}
										}
									}
									if (caps || contextLength) ollamaDetails.set(name, { capabilities: caps, contextLength });
								} catch {
									// ignore individual show failure
								}
							}),
						);
					} catch {
						// not Ollama
					}
				})(),
				(async () => {
					try {
						const res = await fetchJson(`${baseForExtra}/model/info`, { method: "GET", headers }, 2500);
						if (res.ok && Array.isArray(res.json?.data)) {
							for (const item of res.json.data) {
								const key = item?.model_name ?? item?.id;
								if (key) litellmMap.set(String(key), item);
							}
						}
					} catch {
						// not LiteLLM
					}
				})(),
				(async () => {
					try {
						const res = await fetchJson(`${origin}/api/v0/models`, { method: "GET", headers }, 2500);
						if (res.ok && Array.isArray(res.json?.data)) {
							for (const item of res.json.data) {
								if (item?.id) lmstudioMap.set(String(item.id), item);
							}
						}
					} catch {
						// not LM Studio
					}
				})(),
			]);
		}
	}

	if (!matched) {
		return {
			ok: false,
			baseUrl: normalized,
			...(lastStatus ? { status: lastStatus } : {}),
			error: lastError || "Could not query models from this endpoint",
			models: [],
		};
	}

	const seen = new Set<string>();
	const models: DiscoveredModel[] = [];
	for (const raw of matched.rawList) {
		if (!raw || typeof raw !== "object") continue;
		const id = typeof raw.id === "string" ? raw.id : typeof raw.name === "string" ? raw.name : "";
		const cleanId = input.api === "google-generative-ai" && id.startsWith("models/") ? id.slice("models/".length) : id;
		if (!cleanId || seen.has(cleanId)) continue;
		seen.add(cleanId);
		const model = extractModel(raw, input.api, ollamaDetails.get(cleanId), litellmMap.get(cleanId), lmstudioMap.get(cleanId));
		if (model) models.push(model);
	}

	return {
		ok: true,
		baseUrl: matched.effectiveBaseUrl,
		probedUrl: matched.probeUrl,
		models,
	};
}
