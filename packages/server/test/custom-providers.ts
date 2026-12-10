/**
 * Custom providers wizard backend: endpoint probing, capability extraction, live registration,
 * streaming chat through a custom provider, persistence across restart, edit, and removal.
 *
 * Run: pnpm --filter @outpost/server test -- custom-providers
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { check, finish, freePort, until } from "./lib/harness.ts";

const { normalizeCustomBaseUrl, probeCustomProvider, slugifyProviderId } = await import("../src/kernel/custom-providers.ts");

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
	return new Promise((resolve) => {
		const srv = createServer(handler);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address() as { port: number };
			resolve({
				url: `http://127.0.0.1:${addr.port}`,
				close: () => new Promise<void>((r) => srv.close(() => r())),
			});
		});
	});
}

// ------------------------------------------------------------------ 1. probe & normalization unit checks

check("anthropic baseUrl strips trailing /v1 so the SDK won't double it", normalizeCustomBaseUrl("anthropic-messages", "https://proxy.example.com/v1/") === "https://proxy.example.com");
check("openai baseUrl keeps /v1", normalizeCustomBaseUrl("openai-completions", "https://proxy.example.com/v1/") === "https://proxy.example.com/v1");
check("slugify avoids built-in provider ids", slugifyProviderId("OpenAI", [], ["openai", "anthropic", "outpost-demo"]) === "custom-openai");
check("slugify deduplicates existing custom ids", slugifyProviderId("My Box", ["my-box"], ["openai"]) === "my-box-2");

let lastAuth = "";
let lastChatAuth = "";
const openaiMock = await listen((req, res) => {
	lastAuth = String(req.headers.authorization ?? "");
	const url = req.url ?? "/";
	if (url === "/models") {
		res.writeHead(404).end("not found");
		return;
	}
	if (url === "/v1/models") {
		if (lastAuth === "Bearer bad-key") {
			res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Invalid API key" } }));
			return;
		}
		res.writeHead(200, { "content-type": "application/json" }).end(
			JSON.stringify({
				data: [
					{
						id: "mock-thinker",
						name: "Mock Thinker",
						max_model_len: 262144,
						max_output_tokens: 32768,
						supported_parameters: ["reasoning", "tools"],
						architecture: { input_modalities: ["text", "image"] },
						pricing: { prompt: "0.000001", completion: "0.000002" },
					},
					{
						id: "mock-plain",
						context_length: 65536,
						supports_reasoning: false,
						supports_vision: false,
					},
					{
						id: "text-embedding-3-small",
					},
				],
			}),
		);
		return;
	}
	if (url === "/v1/chat/completions" && req.method === "POST") {
		lastChatAuth = lastAuth;
		let body = "";
		req.on("data", (d) => (body += d));
		req.on("end", () => {
			const parsed = JSON.parse(body || "{}");
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
				`data: ${JSON.stringify({ id: "cmpl_1", object: "chat.completion.chunk", created: 1, model: parsed.model || "mock-thinker", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
			res.write(chunk({ role: "assistant", content: "Hello from custom mock!" }));
			res.write(chunk({}, "stop"));
			res.write("data: [DONE]\n\n");
			res.end();
		});
		return;
	}
	res.writeHead(404).end();
});

const ollamaMock = await listen((req, res) => {
	const url = req.url ?? "/";
	if (url === "/v1/models") {
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "qwen3-vl:8b" }] }));
		return;
	}
	if (url === "/api/tags") {
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ models: [{ name: "qwen3-vl:8b" }] }));
		return;
	}
	if (url === "/api/show" && req.method === "POST") {
		res.writeHead(200, { "content-type": "application/json" }).end(
			JSON.stringify({
				capabilities: ["completion", "vision", "thinking", "tools"],
				model_info: { "qwen3vl.context_length": 262144 },
			}),
		);
		return;
	}
	res.writeHead(404).end();
});

let anthropicKeySeen = "";
const anthropicMock = await listen((req, res) => {
	anthropicKeySeen = String(req.headers["x-api-key"] ?? "");
	if (req.url === "/v1/models") {
		res.writeHead(200, { "content-type": "application/json" }).end(
			JSON.stringify({
				data: [
					{
						id: "claude-custom-1",
						display_name: "Claude Custom 1",
						max_input_tokens: 200000,
						max_tokens: 64000,
						capabilities: { thinking: { supported: true }, image_input: { supported: true } },
					},
				],
			}),
		);
		return;
	}
	res.writeHead(404).end();
});

try {
	const p1 = await probeCustomProvider({ api: "openai-completions", baseUrl: openaiMock.url, apiKey: "secret-123" });
	check("openai probe discovers /v1/models when root /models 404s", p1.ok && p1.baseUrl === `${openaiMock.url}/v1`, p1);
	const thinker = p1.models.find((m) => m.id === "mock-thinker");
	const plain = p1.models.find((m) => m.id === "mock-plain");
	const embed = p1.models.find((m) => m.id === "text-embedding-3-small");
	check("probe extracts reasoning, vision, context, maxTokens, and pricing", !!thinker && thinker.reasoning && thinker.vision && thinker.contextWindow === 262144 && thinker.maxTokens === 32768 && thinker.cost?.input === 1, thinker);
	check("probe respects explicit false capabilities", !!plain && !plain.reasoning && !plain.vision && plain.contextWindow === 65536, plain);
	check("probe marks embedding models as nonChat", !!embed?.nonChat, embed);

	const bad = await probeCustomProvider({ api: "openai-completions", baseUrl: openaiMock.url, apiKey: "bad-key" });
	check("401 returns ok=false with status 401", !bad.ok && bad.status === 401, bad);

	const ol = await probeCustomProvider({ api: "openai-completions", baseUrl: ollamaMock.url });
	const qwen = ol.models.find((m) => m.id === "qwen3-vl:8b");
	check("ollama probe enriches vision, thinking, and context_length from /api/show", ol.ok && !!qwen?.vision && !!qwen?.reasoning && qwen?.contextWindow === 262144 && qwen.detected.vision && qwen.detected.reasoning, qwen);

	const ant = await probeCustomProvider({ api: "anthropic-messages", baseUrl: `${anthropicMock.url}/v1`, apiKey: "ant-key" });
	const c1 = ant.models[0];
	check("anthropic probe sends x-api-key, strips /v1 on baseUrl, and reads capabilities", ant.ok && anthropicKeySeen === "ant-key" && ant.baseUrl === anthropicMock.url && !!c1?.reasoning && !!c1?.vision && c1?.contextWindow === 200000, { ant, anthropicKeySeen });

	// ------------------------------------------------------------------ 2. end-to-end against real server + restart
	const dir = join(tmpdir(), `outpost-custom-prov-${process.pid}-${Date.now()}`);
	mkdirSync(dir, { recursive: true });
	const cfgPath = join(dir, "outpost.config.json");
	writeFileSync(
		cfgPath,
		JSON.stringify({
			dataDir: join(dir, "data"),
			models: { only: ["anthropic"], demo: true, ambientEnv: false },
		}),
	);

	const startServer = async (port: number) => {
		let log = "";
		const child: ChildProcess = spawn(process.execPath, [join(import.meta.dirname, "..", "node_modules", "tsx", "dist", "cli.mjs"), join(import.meta.dirname, "..", "src", "main.ts")], {
			env: { ...process.env, PORT: String(port), OUTPOST_CONFIG: cfgPath, INIT_CWD: dir },
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stdout!.on("data", (d) => (log += d));
		child.stderr!.on("data", (d) => (log += d));
		const base = `http://127.0.0.1:${port}`;
		const up = await until("custom-providers server", () => fetch(`${base}/api/me`).then(() => true), 60_000);
		if (!up) throw new Error(`server didn't start:\n${log}`);
		return { child, base };
	};

	const stopServer = async (child: ChildProcess) => {
		child.kill("SIGKILL");
		await new Promise((r) => child.on("exit", r));
	};

	let srv1 = await startServer(await freePort());
	let cookie = "";
	try {
		const signup = await fetch(`${srv1.base}/api/auth/signup`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ username: "tester", password: "password123" }),
		});
		cookie = signup.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
		const wsRes = await (await fetch(`${srv1.base}/api/workspaces`, { headers: { cookie } })).json();
		const wsId = wsRes.workspaces[0].id as string;

		const apiProbe = await (
			await fetch(`${srv1.base}/api/providers/custom/probe`, {
				method: "POST",
				headers: { cookie, "content-type": "application/json" },
				body: JSON.stringify({ api: "openai-completions", baseUrl: openaiMock.url, apiKey: "secret-123" }),
			})
		).json();
		check("HTTP /api/providers/custom/probe returns models", apiProbe.ok && apiProbe.models.length === 3, apiProbe);

		const created = await (
			await fetch(`${srv1.base}/api/providers/custom`, {
				method: "POST",
				headers: { cookie, "content-type": "application/json" },
				body: JSON.stringify({
					name: "Local Mock",
					api: "openai-completions",
					baseUrl: apiProbe.baseUrl,
					apiKey: "secret-123",
					models: apiProbe.models.filter((m: any) => !m.nonChat),
				}),
			})
		).json();
		check("POST /api/providers/custom creates provider with slug id", created.provider?.id === "local-mock", created);

		const providersList = await (await fetch(`${srv1.base}/api/providers`, { headers: { cookie } })).json();
		const customRow = (providersList.providers as any[]).find((p) => p.id === "local-mock");
		check("custom provider appears in /api/providers even when models.only is set", !!customRow && customRow.custom === true && customRow.configured === true && customRow.models === 2, customRow);

		const modelsList = await (await fetch(`${srv1.base}/api/models`, { headers: { cookie } })).json();
		const mThinker = (modelsList.models as any[]).find((m) => m.provider === "local-mock" && m.id === "mock-thinker");
		check("custom models appear in /api/models with capabilities", !!mThinker && mThinker.reasoning && mThinker.vision && mThinker.contextWindow === 262144, mThinker);

		// Stream a real chat turn using the custom provider
		const chat = await (
			await fetch(`${srv1.base}/api/w/${wsId}/chats`, {
				method: "POST",
				headers: { cookie, "content-type": "application/json" },
				body: JSON.stringify({ title: "custom test", model: { provider: "local-mock", modelId: "mock-thinker" } }),
			})
		).json();
		const wsSock = new WebSocket(srv1.base.replace("http", "ws") + "/ws", { headers: { cookie } });
		const events: any[] = [];
		await new Promise<void>((res, rej) => {
			wsSock.on("open", () => {
				wsSock.send(JSON.stringify({ t: "sub", kind: "chat", ws: wsId, chat: chat.id }));
				res();
			});
			wsSock.on("error", rej);
		});
		wsSock.on("message", (raw) => {
			const msg = JSON.parse(String(raw));
			if (msg.t === "chat.events") events.push(...(msg.events ?? []));
		});
		const msgRes = await fetch(`${srv1.base}/api/w/${wsId}/chats/${chat.id}/messages`, {
			method: "POST",
			headers: { cookie, "content-type": "application/json" },
			body: JSON.stringify({ content: "Say hi" }),
		});
		check("message submission accepted", msgRes.ok, msgRes.status);
		const replied = await until(
			"assistant reply from custom provider",
			async () => events.some((e) => e.type === "run_end" || (e.entry?.kind === "model" && JSON.stringify(e.entry).includes("Hello from custom mock!"))),
			15_000,
		);
		const hasText = events.some((e) => JSON.stringify(e).includes("Hello from custom mock!"));
		wsSock.close();
		check("chat streams a reply through the custom provider with stored api key", replied && hasText && lastChatAuth === "Bearer secret-123", { replied, hasText, lastChatAuth, events: events.slice(-4) });

		// Keyless custom provider
		const keylessRes = await (
			await fetch(`${srv1.base}/api/providers/custom`, {
				method: "POST",
				headers: { cookie, "content-type": "application/json" },
				body: JSON.stringify({
					name: "Local Ollama",
					api: "openai-completions",
					baseUrl: `${ollamaMock.url}/v1`,
					keyless: true,
					models: [{ id: "qwen3-vl:8b", name: "Qwen3 VL", reasoning: true, vision: true, contextWindow: 262144, maxTokens: 16384 }],
				}),
			})
		).json();
		const pAfterKeyless = await (await fetch(`${srv1.base}/api/providers`, { headers: { cookie } })).json();
		const olRow = (pAfterKeyless.providers as any[]).find((p) => p.id === keylessRes.provider?.id);
		check("keyless custom provider is ready with 'no key required'", !!olRow?.configured && olRow.source === "no key required", olRow);

		// Edit existing custom provider
		const updated = await (
			await fetch(`${srv1.base}/api/providers/custom/local-mock`, {
				method: "PUT",
				headers: { cookie, "content-type": "application/json" },
				body: JSON.stringify({
					name: "Local Mock Renamed",
					api: "openai-completions",
					baseUrl: apiProbe.baseUrl,
					models: [{ id: "mock-thinker", name: "Mock Thinker v2", reasoning: true, vision: false, contextWindow: 131072, maxTokens: 8192 }],
				}),
			})
		).json();
		check("PUT /api/providers/custom/:id updates name & model list live", updated.provider?.name === "Local Mock Renamed" && updated.provider?.models.length === 1, updated);
	} finally {
		await stopServer(srv1.child);
	}

	// Restart and verify persistence
	const srv2 = await startServer(await freePort());
	try {
		const login = await fetch(`${srv2.base}/api/auth/login`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ username: "tester", password: "password123" }),
		});
		const c2 = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
		const p2 = await (await fetch(`${srv2.base}/api/providers`, { headers: { cookie: c2 } })).json();
		const persisted = (p2.providers as any[]).find((p) => p.id === "local-mock");
		check("custom provider and encrypted key survive server restart", !!persisted && persisted.name === "Local Mock Renamed" && persisted.configured && persisted.models === 1, persisted);

		const del = await fetch(`${srv2.base}/api/providers/custom/local-mock`, { method: "DELETE", headers: { cookie: c2 } });
		const p3 = await (await fetch(`${srv2.base}/api/providers`, { headers: { cookie: c2 } })).json();
		check("DELETE /api/providers/custom/:id removes provider", del.ok && !(p3.providers as any[]).some((p) => p.id === "local-mock"), p3.providers);
	} finally {
		await stopServer(srv2.child);
		rmSync(dir, { recursive: true, force: true });
	}
} finally {
	await Promise.all([openaiMock.close(), ollamaMock.close(), anthropicMock.close()]);
}

await finish();
