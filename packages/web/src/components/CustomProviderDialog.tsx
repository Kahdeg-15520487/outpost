import { useMemo, useState } from "react";
import { api } from "../api";
import { Dialog } from "./bits";

export type CustomProviderApi = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";

export type CustomModelSpec = {
	id: string;
	name: string;
	reasoning: boolean;
	vision: boolean;
	contextWindow: number;
	maxTokens: number;
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

type DiscoveredModel = CustomModelSpec & {
	detected?: { reasoning?: boolean; vision?: boolean; contextWindow?: boolean; maxTokens?: boolean };
	nonChat?: boolean;
};

export type ExistingCustomProvider = {
	id: string;
	name: string;
	api: CustomProviderApi;
	baseUrl: string;
	keyless?: boolean;
	stored?: boolean;
	customModels?: CustomModelSpec[];
};

const API_OPTIONS: { value: CustomProviderApi; label: string; placeholder: string; hint: string }[] = [
	{
		value: "openai-completions",
		label: "OpenAI Chat Completions (/chat/completions)",
		placeholder: "https://api.example.com/v1 or http://localhost:11434/v1",
		hint: "Works with Ollama, vLLM, LM Studio, LiteLLM, OpenRouter, Groq, and most OpenAI-compatible servers.",
	},
	{
		value: "openai-responses",
		label: "OpenAI Responses (/responses)",
		placeholder: "https://api.example.com/v1",
		hint: "For endpoints implementing OpenAI's Responses API.",
	},
	{
		value: "anthropic-messages",
		label: "Anthropic Messages (/v1/messages)",
		placeholder: "https://api.anthropic.com or https://proxy.example.com",
		hint: "The Anthropic SDK appends /v1/messages automatically, so omit any trailing /v1.",
	},
	{
		value: "google-generative-ai",
		label: "Google Gemini (/models)",
		placeholder: "https://generativelanguage.googleapis.com/v1beta",
		hint: "For Gemini-compatible endpoints.",
	},
];

function previewSlug(name: string): string {
	return (
		name
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "custom"
	);
}

/** Two-step wizard to probe a custom provider endpoint, review discovered capabilities, and save it. */
export function CustomProviderDialog({
	existing,
	onSaved,
	onClose,
}: {
	existing?: ExistingCustomProvider;
	onSaved: () => void;
	onClose: () => void;
}) {
	const isEdit = !!existing;
	const [step, setStep] = useState<"connect" | "models">("connect");
	const [name, setName] = useState(existing?.name ?? "");
	const [apiKind, setApiKind] = useState<CustomProviderApi>(existing?.api ?? "openai-completions");
	const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? "");
	const [apiKey, setApiKey] = useState("");
	const [keyless, setKeyless] = useState(existing?.keyless ?? false);
	const [probing, setProbing] = useState(false);
	const [probeErr, setProbeErr] = useState("");
	const [probeNote, setProbeNote] = useState("");
	const [rows, setRows] = useState<(DiscoveredModel & { selected: boolean })[]>(() =>
		(existing?.customModels ?? []).map((m) => ({ ...m, selected: true })),
	);
	const [filter, setFilter] = useState("");
	const [manualId, setManualId] = useState("");
	const [saving, setSaving] = useState(false);
	const [saveErr, setSaveErr] = useState("");

	const apiMeta = API_OPTIONS.find((o) => o.value === apiKind) ?? API_OPTIONS[0]!;
	const selectedCount = useMemo(() => rows.filter((r) => r.selected).length, [rows]);
	const needle = filter.trim().toLowerCase();
	const visibleRows = useMemo(
		() => rows.filter((r) => !needle || r.id.toLowerCase().includes(needle) || r.name.toLowerCase().includes(needle)),
		[rows, needle],
	);

	const runProbe = async (stayOnError = false) => {
		if (!name.trim()) {
			setProbeErr("Give this provider a name first.");
			return;
		}
		if (!baseUrl.trim()) {
			setProbeErr("Enter the provider's base URL.");
			return;
		}
		if (!keyless && !apiKey.trim() && !(isEdit && existing?.stored)) {
			setProbeErr("Enter an API key, or check 'No key required'.");
			return;
		}
		setProbing(true);
		setProbeErr("");
		setProbeNote("");
		try {
			const res = await api.post("/api/providers/custom/probe", {
				api: apiKind,
				baseUrl: baseUrl.trim(),
				...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
				...(isEdit ? { id: existing!.id } : {}),
			});
			if (res.baseUrl && res.baseUrl !== baseUrl.trim()) setBaseUrl(res.baseUrl);
			if (!res.ok) {
				setProbeErr(res.error || "Could not query models from that endpoint.");
				if (!stayOnError) return;
			}
			const existingById = new Map(rows.map((r) => [r.id, r]));
			const discovered: (DiscoveredModel & { selected: boolean })[] = (res.models as DiscoveredModel[]).map((m) => {
				const prev = existingById.get(m.id);
				if (prev && isEdit) return { ...m, ...prev, selected: true };
				return { ...m, selected: !m.nonChat };
			});
			// Preserve any manually-added models from edit mode that weren't in the endpoint response
			for (const prev of rows) {
				if (prev.selected && !discovered.some((d) => d.id === prev.id)) discovered.push(prev);
			}
			setRows(discovered);
			const detCount = discovered.filter((d) => d.detected?.reasoning || d.detected?.vision || d.detected?.contextWindow).length;
			setProbeNote(
				res.models.length
					? `Found ${res.models.length} model${res.models.length === 1 ? "" : "s"} from ${res.probedUrl ?? res.baseUrl}${detCount ? ` (${detCount} with advertised capabilities)` : " (capabilities defaulted — review below)"}.`
					: "Endpoint responded with 0 models — add models manually below.",
			);
			setStep("models");
		} catch (e: any) {
			setProbeErr(e.message || "Failed to query endpoint.");
		} finally {
			setProbing(false);
		}
	};

	const updateRow = (id: string, patch: Partial<DiscoveredModel & { selected: boolean }>) => {
		setRows((list) => list.map((r) => (r.id === id ? { ...r, ...patch } : r)));
	};

	const addManualModel = () => {
		const id = manualId.trim();
		if (!id) return;
		if (rows.some((r) => r.id === id)) {
			updateRow(id, { selected: true });
			setManualId("");
			return;
		}
		setRows((list) => [
			...list,
			{
				id,
				name: id,
				reasoning: false,
				vision: false,
				contextWindow: 128_000,
				maxTokens: 16_384,
				selected: true,
			},
		]);
		setManualId("");
	};

	const save = async () => {
		const chosen: CustomModelSpec[] = rows
			.filter((r) => r.selected)
			.map(({ id, name: mName, reasoning, vision, contextWindow, maxTokens, cost }) => ({
				id,
				name: mName.trim() || id,
				reasoning,
				vision,
				contextWindow: Math.max(1024, Number(contextWindow) || 128_000),
				maxTokens: Math.max(256, Number(maxTokens) || 8192),
				...(cost ? { cost } : {}),
			}));
		if (!chosen.length) {
			setSaveErr("Select or add at least one model.");
			return;
		}
		setSaving(true);
		setSaveErr("");
		try {
			const payload = {
				name: name.trim(),
				api: apiKind,
				baseUrl: baseUrl.trim(),
				keyless,
				...(apiKey.trim() ? { apiKey: apiKey.trim() } : keyless && isEdit && !apiKey ? {} : {}),
				models: chosen,
			};
			if (isEdit) {
				await api.put(`/api/providers/custom/${encodeURIComponent(existing!.id)}`, payload);
			} else {
				await api.post("/api/providers/custom", payload);
			}
			onSaved();
			onClose();
		} catch (e: any) {
			setSaveErr(e.message || "Could not save custom provider.");
			setSaving(false);
		}
	};

	return (
		<Dialog onClose={onClose} className="cp-dialog">
			<div className="row" style={{ alignItems: "baseline", marginBottom: 4 }}>
				<h2 className="grow">{isEdit ? `Edit ${existing!.name}` : "Add custom provider"}</h2>
				<span className="mono muted" style={{ fontSize: 12 }}>
					Step {step === "connect" ? "1" : "2"} of 2
				</span>
			</div>

			{step === "connect" ? (
				<form
					style={{ display: "grid", gap: 10, marginTop: 8 }}
					onSubmit={(e) => {
						e.preventDefault();
						runProbe();
					}}
				>
					<div>
						<label className="label">Provider name</label>
						<input
							className="input"
							placeholder="e.g. Local Ollama, My vLLM, Work Gateway"
							value={name}
							onChange={(e) => setName(e.target.value)}
							autoFocus
						/>
						<div className="mono muted" style={{ fontSize: 11, marginTop: 3 }}>
							id: {isEdit ? existing!.id : previewSlug(name)}
						</div>
					</div>

					<div>
						<label className="label">API format</label>
						<select className="input" value={apiKind} onChange={(e) => setApiKind(e.target.value as CustomProviderApi)}>
							{API_OPTIONS.map((o) => (
								<option key={o.value} value={o.value}>
									{o.label}
								</option>
							))}
						</select>
						<div className="muted" style={{ fontSize: 12, marginTop: 3 }}>
							{apiMeta.hint}
						</div>
					</div>

					<div>
						<label className="label">Base URL</label>
						<input className="input mono" placeholder={apiMeta.placeholder} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
					</div>

					<div>
						<div className="row" style={{ marginBottom: 4 }}>
							<label className="label grow" style={{ margin: 0 }}>
								API key
							</label>
							<label className="row" style={{ fontSize: 12.5, gap: 6, cursor: "pointer" }}>
								<input type="checkbox" checked={keyless} onChange={(e) => setKeyless(e.target.checked)} />
								<span>No key required (local server)</span>
							</label>
						</div>
						<input
							className="input mono"
							type="password"
							disabled={keyless}
							placeholder={keyless ? "No key needed" : isEdit && existing?.stored ? "Leave blank to keep existing key" : "sk-..."}
							value={apiKey}
							onChange={(e) => setApiKey(e.target.value)}
						/>
					</div>

					{probeErr && (
						<div className="err" style={{ display: "grid", gap: 6 }}>
							<span>{probeErr}</span>
							<div>
								<button
									type="button"
									className="btn ghost small"
									onClick={() => {
										setProbeErr("");
										setProbeNote("Skipped endpoint query — add your model IDs manually below.");
										setStep("models");
									}}
								>
									Continue &amp; add models manually →
								</button>
							</div>
						</div>
					)}

					<div className="row" style={{ marginTop: 6 }}>
						<button type="button" className="btn ghost" onClick={onClose}>
							Cancel
						</button>
						<div className="grow" />
						<button
							type="button"
							className="btn ghost"
							disabled={!name.trim() || !baseUrl.trim() || (!keyless && !apiKey.trim() && !(isEdit && existing?.stored))}
							onClick={() => {
								setProbeErr("");
								setProbeNote(isEdit ? "Reviewing saved models — click Re-query to refresh from the endpoint." : "Add model IDs manually below.");
								setStep("models");
							}}
						>
							{isEdit ? "Review saved models →" : "Add manually →"}
						</button>
						<button type="submit" className="btn primary" disabled={probing}>
							{probing ? "Querying…" : "Query models →"}
						</button>
					</div>
				</form>
			) : (
				<div style={{ display: "flex", flexDirection: "column", gap: 10, minHeight: 0, flex: 1 }}>
					{probeNote && (
						<div className="muted" style={{ fontSize: 12.5 }}>
							{probeNote}
						</div>
					)}
					{probeErr && <div className="err">{probeErr}</div>}

					<div className="row" style={{ gap: 8 }}>
						<input className="input grow" placeholder="Filter models…" value={filter} onChange={(e) => setFilter(e.target.value)} />
						<button
							type="button"
							className="btn ghost small"
							onClick={() => {
								const ids = new Set(visibleRows.map((r) => r.id));
								setRows((list) => list.map((r) => (ids.has(r.id) ? { ...r, selected: true } : r)));
							}}
						>
							Select all
						</button>
						<button
							type="button"
							className="btn ghost small"
							onClick={() => {
								const ids = new Set(visibleRows.map((r) => r.id));
								setRows((list) => list.map((r) => (ids.has(r.id) ? { ...r, selected: false } : r)));
							}}
						>
							Deselect all
						</button>
					</div>

					<div className="cp-list">
						{visibleRows.length === 0 ? (
							<div className="muted" style={{ padding: 18, textAlign: "center", fontSize: 13 }}>
								{rows.length === 0 ? "No models yet. Add one by ID below." : "No models match that filter."}
							</div>
						) : (
							visibleRows.map((m) => (
								<div key={m.id} className={`cp-row${m.selected ? " selected" : ""}`}>
									<div className="cp-row-top">
										<input type="checkbox" checked={m.selected} aria-label={`Include ${m.id}`} onChange={(e) => updateRow(m.id, { selected: e.target.checked })} />
										<div className="cp-id-col">
											<div className="mono cp-id" title={m.id}>
												{m.id}
												{m.nonChat && (
													<span className="pill" style={{ marginLeft: 6, fontSize: 10 }}>
														non-chat
													</span>
												)}
											</div>
											<input
												className="input cp-name-input"
												value={m.name}
												aria-label={`Display name for ${m.id}`}
												onChange={(e) => updateRow(m.id, { name: e.target.value })}
												placeholder="Display name"
											/>
										</div>
									</div>
									<div className="cp-caps">
										<label className="cp-cap" title={m.detected?.reasoning ? "Reported by endpoint" : "Default / editable"}>
											<input type="checkbox" checked={m.reasoning} onChange={(e) => updateRow(m.id, { reasoning: e.target.checked })} />
											<span>Reasoning{m.detected?.reasoning ? " *" : ""}</span>
										</label>
										<label className="cp-cap" title={m.detected?.vision ? "Reported by endpoint" : "Default / editable"}>
											<input type="checkbox" checked={m.vision} onChange={(e) => updateRow(m.id, { vision: e.target.checked })} />
											<span>Vision{m.detected?.vision ? " *" : ""}</span>
										</label>
										<label className="cp-num-wrap" title={m.detected?.contextWindow ? "Reported by endpoint" : "Default context window"}>
											<span className="muted">Ctx</span>
											<input
												type="number"
												min={1024}
												step={1024}
												className="input mono cp-num"
												value={m.contextWindow}
												onChange={(e) => updateRow(m.id, { contextWindow: Number(e.target.value) })}
											/>
										</label>
										<label className="cp-num-wrap" title={m.detected?.maxTokens ? "Reported by endpoint" : "Default max output tokens"}>
											<span className="muted">Max</span>
											<input
												type="number"
												min={256}
												step={512}
												className="input mono cp-num"
												value={m.maxTokens}
												onChange={(e) => updateRow(m.id, { maxTokens: Number(e.target.value) })}
											/>
										</label>
									</div>
								</div>
							))
						)}
					</div>

					<form
						className="row"
						style={{ gap: 8 }}
						onSubmit={(e) => {
							e.preventDefault();
							addManualModel();
						}}
					>
						<input className="input grow mono" placeholder="Add model ID manually (e.g. qwen3:32b)" value={manualId} onChange={(e) => setManualId(e.target.value)} />
						<button type="submit" className="btn ghost small" disabled={!manualId.trim()}>
							+ Add model
						</button>
					</form>

					{saveErr && <div className="err">{saveErr}</div>}

					<div className="row" style={{ marginTop: 2 }}>
						<button type="button" className="btn ghost" onClick={() => setStep("connect")}>
							← Back
						</button>
						<button type="button" className="btn ghost" disabled={probing} onClick={() => runProbe(true)}>
							{probing ? "Querying…" : "Re-query"}
						</button>
						<div className="grow muted" style={{ textAlign: "right", fontSize: 12.5, whiteSpace: "nowrap" }}>
							{selectedCount} selected
						</div>
						<button type="button" className="btn primary" disabled={saving || selectedCount === 0} onClick={save}>
							{saving ? "Saving…" : isEdit ? "Save changes" : "Create provider"}
						</button>
					</div>
				</div>
			)}
		</Dialog>
	);
}
