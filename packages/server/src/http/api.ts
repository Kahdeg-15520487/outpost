import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { config } from "../config.ts";
import { describeAirlock, AIRLOCKS } from "../airlocks/catalog.ts";
import { CONNECTOR_INFO } from "../airlocks/connectors/types.ts";
import { buildFrame, FRAME_CSP } from "../modules/frame.ts";
import { bundleFileName, checkBundle, importBundle, makeBundle, parseBundle } from "../modules/bundle.ts";
import { capabilities } from "../modules/compat.ts";
import { blueprintInfo, declaredApi, diffFiles, findBlueprint } from "../modules/inspect.ts";
import { builtinProviderIds, credentials, customProviders, defaultModel, DEMO_MODEL, listModels, listProviders, models, removeCustomProvider, upsertCustomProvider } from "../kernel/models.ts";
import { isCustomProviderApi, normalizeCustomBaseUrl, probeCustomProvider, slugifyProviderId, type CustomModelSpec, type CustomProviderSpec } from "../kernel/custom-providers.ts";
import { home, markSeen, summarize } from "../kernel/home.ts";
import { oauthLogins } from "../kernel/oauth.ts";
import { blueprints, modules, HttpError, sessions, sign, users, verify, workspaces, ROLE_RANK, type Role, type User } from "../kernel/system-db.ts";
import { Workspace } from "../kernel/workspace.ts";
import { hub } from "../collab/hub.ts";
import { parseCookies, readRaw, Router, type Req } from "./util.ts";

/**
 * The session cookie. When previews live on `<slug>.<preview.baseDomain>`, the cookie is scoped to that
 * domain so the proxy can recognize the viewer there too — a preview is code execution, so "not public"
 * has to hold on the preview hostname as well as on outpost's own. `Secure` is added only in that setup:
 * without a base domain the cookie stays byte-for-byte what it always was (and outpost may be plain HTTP
 * on a LAN, where a Secure cookie would be dropped).
 */
const cookie = (token: string, maxAge: number, req?: Req) => {
	const host = (req?.raw.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
	const base = config.preview.baseDomain;
	const domain = base && (host === base || host.endsWith(`.${base}`)) ? `; Domain=.${base}` : "";
	const https = (req?.raw.socket as { encrypted?: boolean } | undefined)?.encrypted || String(req?.raw.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim() === "https";
	return `outpost_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${domain}${base && https ? "; Secure" : ""}`;
};
const asRole = (r: unknown): Role => {
	if (r === "viewer" || r === "editor" || r === "owner") return r;
	throw new HttpError(400, "role must be viewer|editor|owner");
};

async function member(req: Req, min: Role = "viewer") {
	const user = req.need();
	const role = workspaces.role(req.params.ws!, user.id);
	if (!role) throw new HttpError(404, "No such workspace");
	if (ROLE_RANK[role] < ROLE_RANK[min]) throw new HttpError(403, `Requires ${min}`);
	return { user, role, ws: await Workspace.get(req.params.ws!) };
}

function moduleView(g: ReturnType<typeof modules.get> & {}, role: Role) {
	const ws = workspaces.get(g.workspaceId);
	const bp = g.blueprintId ? blueprints.get(g.blueprintId) : undefined;
	const blueprint = bp && { name: bp.name, description: bp.description, version: bp.version, rootId: bp.rootId, ...bp.intro };
	// A draft is a module the agent (or a preview) made: reachable and editable, but not one of the user's.
	return { ...g, role, draft: g.hidden === true, workspaceName: ws?.name, owner: users.get(g.ownerId)?.displayName, blueprint };
}

function signIn(req: Req, user: User) {
	req.res.setHeader("set-cookie", cookie(sessions.create(user.id), 30 * 86400, req));
	return { user };
}

/** One click of a review in pieces: which item, and whether it looks right or needs a change. */
async function reviewVerdict(req: Req) {
	const { item, verdict, note } = await req.body();
	if (typeof item !== "string" || !item) throw new HttpError(400, "item: the id of the review item");
	if (verdict !== "ok" && verdict !== "changes" && verdict !== "clear") throw new HttpError(400, "verdict: ok, changes or clear");
	return { item, verdict: verdict as "ok" | "changes" | "clear", note: note === undefined ? undefined : String(note) };
}

export function createApi(): Router {
	const r = new Router();

	// ------------------------------------------------------------ auth
	r.post("/api/auth/signup", async (req) => {
		const { username, password, displayName } = await req.body();
		const user = users.create(String(username ?? ""), String(password ?? ""), displayName);
		workspaces.create(`${user.displayName}'s workspace`, user.id);
		return signIn(req, user);
	});
	r.post("/api/auth/login", async (req) => {
		const { username, password } = await req.body();
		return signIn(req, users.login(String(username ?? ""), String(password ?? "")));
	});
	r.post("/api/auth/logout", (req) => {
		const token = /outpost_session=([^;]+)/.exec(req.raw.headers.cookie ?? "")?.[1];
		if (token) sessions.delete(token);
		req.res.setHeader("set-cookie", cookie("", 0, req));
		return { ok: true };
	});
	r.get("/api/me", (req) => {
		// A session that predates preview hostnames is host-only, so the preview proxy would turn it away.
		// Re-issuing the same token with the domain attribute costs nothing and fixes it on the next page load.
		const token = parseCookies(req.raw.headers.cookie).outpost_session;
		if (req.user && token && config.preview.baseDomain) req.res.setHeader("set-cookie", cookie(token, 30 * 86400, req));
		return { user: req.user ?? null, firstRun: users.count() === 0 };
	});

	// ------------------------------------------------------------ models & providers
	r.get("/api/models", async (req) => {
		const user = req.need();
		const ws = req.query.get("ws");
		const settings = ws && workspaces.role(ws, user.id) ? workspaces.get(ws)?.settings : undefined;
		// What a new chat would get, so the picker can show it before the chat exists.
		const picker = users.prefs(user.id).modelPicker ?? {};
		return { models: await listModels(), default: await defaultModel(settings?.defaultModel, picker), picker };
	});
	/** Which models this user's picker shows: { provider: [modelId…] }; omitted providers show everything. */
	r.put("/api/me/model-picker", async (req) => {
		const user = req.need();
		const { picker } = await req.body();
		if (picker !== null && (typeof picker !== "object" || Array.isArray(picker))) throw new HttpError(400, "picker must be an object or null");
		const clean: Record<string, string[]> = {};
		for (const [provider, ids] of Object.entries(picker ?? {}).slice(0, 200)) {
			if (!Array.isArray(ids)) throw new HttpError(400, `picker.${provider} must be an array of model ids`);
			clean[String(provider).slice(0, 100)] = [...new Set(ids.map(String))].slice(0, 2000);
		}
		return { picker: users.setPrefs(user.id, { modelPicker: Object.keys(clean).length ? clean : undefined }).modelPicker ?? {} };
	});
	r.get("/api/providers", async (req) => {
		req.need();
		const providers = await Promise.all((await listProviders()).map(async (p) => ({ ...p, oauth: await oauthLogins.describe(p.id) })));
		// `only`: the providers this instance offers (models.only), so the page can say why the list is short.
		return { providers, configPath: config.configPath, configFound: config.configFound, ambientEnv: config.ambientEnv, only: config.onlyProviders };
	});
	// OAuth sign-in (device-code flows, e.g. GitHub Copilot). The flow runs here; Settings polls it.
	r.post("/api/providers/:id/oauth", async (req) => ({ login: oauthLogins.start(req.params.id!, req.need().displayName) }));
	r.get("/api/providers/:id/oauth", async (req) => (req.need(), { login: oauthLogins.get(req.params.id!) ?? null }));
	r.post("/api/providers/:id/oauth/answer", async (req) => {
		req.need();
		const { promptId, value } = await req.body();
		return { login: oauthLogins.answer(req.params.id!, Number(promptId), String(value ?? "")) };
	});
	r.post("/api/providers/:id/oauth/cancel", async (req) => (req.need(), { login: oauthLogins.cancel(req.params.id!) ?? null }));
	r.delete("/api/providers/:id/oauth", async (req) => {
		req.need();
		await oauthLogins.signOut(req.params.id!);
		return { ok: true };
	});
	r.post("/api/providers/:id/key", async (req) => {
		req.need();
		const { key } = await req.body();
		if (!models.getProvider(req.params.id!)) throw new HttpError(404, "Unknown provider");
		if (credentials.managedByConfig(req.params.id!)) throw new HttpError(409, `The ${req.params.id} key is set in outpost.config.json; change it there.`);
		if (key) await credentials.modify(req.params.id!, async (current) => ({ ...(current?.type === "api_key" ? current : {}), type: "api_key", key: String(key) }));
		else await credentials.delete(req.params.id!);
		return { ok: true };
	});

	// ------------------------------------------------------------ custom providers
	const parseCustomModels = (raw: unknown): CustomModelSpec[] => {
		if (!Array.isArray(raw) || raw.length === 0) throw new HttpError(400, "Select or add at least one model");
		const out: CustomModelSpec[] = [];
		const seen = new Set<string>();
		for (const item of raw.slice(0, 500)) {
			if (!item || typeof item !== "object") continue;
			const id = String((item as any).id ?? "").trim().slice(0, 200);
			if (!id || seen.has(id)) continue;
			seen.add(id);
			const name = String((item as any).name ?? id).trim().slice(0, 200) || id;
			const cw = Number((item as any).contextWindow);
			const mt = Number((item as any).maxTokens);
			const c = (item as any).cost;
			const cost =
				c && typeof c === "object"
					? {
							input: Math.max(0, Number(c.input) || 0),
							output: Math.max(0, Number(c.output) || 0),
							cacheRead: Math.max(0, Number(c.cacheRead) || 0),
							cacheWrite: Math.max(0, Number(c.cacheWrite) || 0),
						}
					: undefined;
			out.push({
				id,
				name,
				reasoning: !!(item as any).reasoning,
				vision: !!(item as any).vision,
				contextWindow: Number.isFinite(cw) && cw >= 1024 ? Math.round(cw) : 128_000,
				maxTokens: Number.isFinite(mt) && mt >= 256 ? Math.round(mt) : 8192,
				...(cost ? { cost } : {}),
			});
		}
		if (!out.length) throw new HttpError(400, "Select or add at least one valid model");
		return out;
	};

	r.post("/api/providers/custom/probe", async (req) => {
		req.need();
		const body = await req.body();
		if (!isCustomProviderApi(body.api)) throw new HttpError(400, "Unsupported API format");
		let baseUrl: string;
		try {
			baseUrl = normalizeCustomBaseUrl(body.api, String(body.baseUrl ?? ""));
		} catch (e) {
			throw new HttpError(400, (e as Error).message);
		}
		let apiKey = typeof body.apiKey === "string" && body.apiKey.trim() ? body.apiKey.trim() : undefined;
		if (!apiKey && typeof body.id === "string" && body.id.trim()) {
			const cred = await credentials.read(body.id.trim());
			if (cred?.type === "api_key" && cred.key) apiKey = cred.key;
		}
		return await probeCustomProvider({ api: body.api, baseUrl, apiKey });
	});

	r.post("/api/providers/custom", async (req) => {
		req.need();
		const body = await req.body();
		const name = String(body.name ?? "").trim().slice(0, 80);
		if (!name) throw new HttpError(400, "Provider name is required");
		if (!isCustomProviderApi(body.api)) throw new HttpError(400, "Unsupported API format");
		let baseUrl: string;
		try {
			baseUrl = normalizeCustomBaseUrl(body.api, String(body.baseUrl ?? ""));
		} catch (e) {
			throw new HttpError(400, (e as Error).message);
		}
		const keyless = !!body.keyless;
		const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
		if (!keyless && !apiKey) throw new HttpError(400, "Enter an API key or enable keyless mode");
		const list = parseCustomModels(body.models);

		const reserved = new Set([...builtinProviderIds(), DEMO_MODEL.provider]);
		const existing = new Set(customProviders.list().map((c) => c.id));
		let id: string;
		if (typeof body.id === "string" && body.id.trim()) {
			id = body.id.trim().toLowerCase();
			if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) throw new HttpError(400, "Provider id must use lowercase letters, digits, and hyphens");
			if (reserved.has(id) || existing.has(id)) throw new HttpError(409, `Provider id "${id}" is already in use`);
		} else {
			id = slugifyProviderId(name, existing, reserved);
		}

		if (apiKey) {
			await credentials.modify(id, async () => ({ type: "api_key", key: apiKey }));
		}
		const now = Date.now();
		const spec: CustomProviderSpec = { id, name, api: body.api, baseUrl, ...(keyless ? { keyless: true } : {}), models: list, createdAt: now, updatedAt: now };
		return { provider: upsertCustomProvider(spec) };
	});

	r.put("/api/providers/custom/:id", async (req) => {
		req.need();
		const id = req.params.id!;
		const cur = customProviders.get(id);
		if (!cur) throw new HttpError(404, "No such custom provider");
		const body = await req.body();
		const name = String(body.name ?? "").trim().slice(0, 80);
		if (!name) throw new HttpError(400, "Provider name is required");
		if (!isCustomProviderApi(body.api)) throw new HttpError(400, "Unsupported API format");
		let baseUrl: string;
		try {
			baseUrl = normalizeCustomBaseUrl(body.api, String(body.baseUrl ?? ""));
		} catch (e) {
			throw new HttpError(400, (e as Error).message);
		}
		const keyless = !!body.keyless;
		const list = parseCustomModels(body.models);
		const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : undefined;
		if (apiKey) {
			if (credentials.managedByConfig(id)) throw new HttpError(409, `The ${id} key is set in outpost.config.json; change it there.`);
			await credentials.modify(id, async (prev) => ({ ...(prev?.type === "api_key" ? prev : {}), type: "api_key", key: apiKey }));
		} else if (keyless && body.apiKey === "") {
			if (!credentials.managedByConfig(id)) await credentials.delete(id);
		} else if (!keyless && !(await credentials.read(id))) {
			throw new HttpError(400, "Enter an API key or enable keyless mode");
		}
		const spec: CustomProviderSpec = {
			...cur,
			name,
			api: body.api,
			baseUrl,
			...(keyless ? { keyless: true } : {}),
			models: list,
			updatedAt: Date.now(),
		};
		if (!keyless) delete spec.keyless;
		return { provider: upsertCustomProvider(spec) };
	});

	r.delete("/api/providers/custom/:id", async (req) => {
		req.need();
		if (!(await removeCustomProvider(req.params.id!))) throw new HttpError(404, "No such custom provider");
		return { ok: true };
	});

	// ------------------------------------------------------------ workspaces
	r.get("/api/workspaces", (req) => ({ workspaces: workspaces.forUser(req.need().id) }));
	r.post("/api/workspaces", async (req) => {
		const { name } = await req.body();
		return { workspace: workspaces.create(String(name || "Untitled workspace").slice(0, 80), req.need().id) };
	});
	r.get("/api/w/:ws", async (req) => {
		const { role } = await member(req);
		return { workspace: { ...workspaces.get(req.params.ws!), role }, members: workspaces.members(req.params.ws!) };
	});
	r.patch("/api/w/:ws", async (req) => {
		await member(req, "owner");
		const { name, settings } = await req.body();
		workspaces.update(req.params.ws!, { name, settings });
		return { workspace: workspaces.get(req.params.ws!) };
	});
	r.post("/api/w/:ws/members", async (req) => {
		await member(req, "owner");
		const { username, role } = await req.body();
		const target = users.byUsername(String(username));
		if (!target) throw new HttpError(404, `No user "${username}"`);
		workspaces.setMember(req.params.ws!, target.id, role === null ? null : asRole(role));
		return { members: workspaces.members(req.params.ws!) };
	});

	// ------------------------------------------------------------ homepage
	/** What you were doing, and what happened while you were away. No model calls: the page loads instantly. */
	r.get("/api/w/:ws/home", async (req) => {
		const { user, ws } = await member(req);
		return await home(ws, user);
	});
	/** Mark the homepage as read; the next visit measures from this moment. */
	r.post("/api/w/:ws/home/seen", async (req) => {
		const { user, ws } = await member(req);
		return { since: markSeen(ws, user) };
	});
	/** One model-written line per chat, cached until that chat has newer runs. */
	r.post("/api/w/:ws/home/summaries", async (req) => {
		const { user, ws } = await member(req);
		const { chats } = await req.body();
		return await summarize(ws, user, Array.isArray(chats) ? chats.map(String) : []);
	});

	// ------------------------------------------------------------ chats
	r.post("/api/w/:ws/chats", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { title, model } = await req.body();
		return { id: await ws.createChat(user, title, model) };
	});
	r.patch("/api/w/:ws/chats/:chat", async (req) => {
		const { ws } = await member(req, "editor");
		const { title, model, thinkingLevel, archived } = await req.body();
		if (typeof archived === "boolean") await ws.archiveChat(req.params.chat!, archived);
		if (title) await ws.renameChat(req.params.chat!, String(title));
		if (model || thinkingLevel) {
			const c = await ws.conversation(req.params.chat!);
			await c.configure({ ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) }, ctx);
		}
		return { ok: true };
	});
	r.delete("/api/w/:ws/chats/:chat", async (req) => {
		const { ws } = await member(req, "editor");
		await ws.archiveChat(req.params.chat!);
		return { ok: true };
	});
	r.post("/api/w/:ws/chats/:chat/messages", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { content, mode, files, module } = await req.body();
		const fileIds = Array.isArray(files) ? files.map(String).slice(0, 20) : [];
		if (!String(content ?? "").trim() && !fileIds.length) throw new HttpError(400, "Empty message");
		return { submission: await ws.send(req.params.chat!, user, String(content ?? ""), mode === "steer" ? "steer" : "followUp", fileIds, typeof module === "string" ? module : undefined) };
	});
	r.post("/api/w/:ws/chats/:chat/abort", async (req) => {
		const { ws } = await member(req, "editor");
		await (await ws.conversation(req.params.chat!)).abort(ctx);
		return { ok: true };
	});
	r.post("/api/w/:ws/chats/:chat/compact", async (req) => {
		const { ws } = await member(req, "editor");
		await (await ws.conversation(req.params.chat!)).compact(undefined, ctx);
		return { ok: true };
	});
	r.get("/api/w/:ws/tasks", async (req) => {
		const { ws } = await member(req);
		const inspection = await ws.harness.inspect(ctx);
		return {
			scheduling: inspection.scheduling,
			tasks: inspection.tasks.map((t) => ({ id: t.record.id, kind: t.record.kind, conversationId: t.record.conversationId, state: t.state.kind, reason: (t.state as any).reason })),
		};
	});
	r.post("/api/w/:ws/tasks/:task/retry", async (req) => {
		const { ws } = await member(req, "editor");
		await ws.harness.retryTask(Number(req.params.task) as any, ctx);
		return { ok: true };
	});
	r.get("/api/w/:ws/usage", async (req) => {
		const { ws } = await member(req);
		return await ws.harness.usage(ctx);
	});

	// ------------------------------------------------------------ files
	// Upload: raw body; name in `x-file-name` (URI-encoded), type in content-type.
	r.post("/api/w/:ws/files", async (req) => {
		const { user, ws } = await member(req, "editor");
		const name = decodeURIComponent(String(req.raw.headers["x-file-name"] ?? "upload"));
		const bytes = await readRaw(req, config.maxUploadBytes);
		const meta = await ws.files.put(bytes, { name, mime: req.raw.headers["content-type"], createdBy: user.displayName, source: "upload", chatId: req.query.get("chat") ?? undefined });
		return { file: meta };
	});
	r.get("/api/w/:ws/files", async (req) => {
		const { ws } = await member(req);
		return { files: await ws.files.list() };
	});
	r.get("/api/w/:ws/files/:id", async (req) => {
		const { ws } = await member(req);
		const meta = await ws.files.get(req.params.id!).catch(() => {
			throw new HttpError(404, "No such file");
		});
		// Uploaded files are untrusted: never render them as active content on our origin.
		const inlineSafe = req.query.has("inline") && /^image\/(png|jpeg|gif|webp|bmp)$|^text\/plain$|^application\/pdf$/.test(meta.mime);
		req.res.writeHead(200, {
			"content-type": inlineSafe ? meta.mime : "application/octet-stream",
			"content-length": meta.size,
			"content-disposition": `${inlineSafe ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
			"content-security-policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
			"x-content-type-options": "nosniff",
			"cache-control": "private, max-age=3600",
		});
		req.res.end(ws.files.all(meta));
	});
	r.patch("/api/w/:ws/files/:id", async (req) => {
		const { ws } = await member(req, "editor");
		const { name, modules: allow } = await req.body();
		await ws.files.get(req.params.id!);
		await ws.files.update(req.params.id!, (m) => {
			if (typeof name === "string" && name.trim()) m.name = name.trim().slice(0, 240);
			if (Array.isArray(allow)) m.modules = allow.map(String).filter((g) => modules.get(g)?.workspaceId === ws.id);
		});
		return { ok: true };
	});
	// Write a text file back in place — a Markdown checklist ticked in the chat, a fixed typo. The
	// id, name, shares and any embeddings stay the same; the parse cache for both hashes is dropped.
	r.put("/api/w/:ws/files/:id/content", async (req) => {
		const { ws } = await member(req, "editor");
		const { text } = await req.body();
		if (typeof text !== "string") throw new HttpError(400, "text is required");
		const meta = await ws.files.get(req.params.id!);
		if (!/^text\/|^application\/(json|xml|javascript|x-yaml)$/.test(meta.mime)) throw new HttpError(400, `${meta.name} is not a text file`);
		const next = await ws.files.replaceText(meta.id, Buffer.from(text, "utf8"));
		const { clearParseCache } = await import("../files/parse/index.ts");
		clearParseCache(ws.files.dir, meta.sha256);
		clearParseCache(ws.files.dir, next.sha256);
		return { ok: true, size: next.size };
	});
	r.delete("/api/w/:ws/files/:id", async (req) => {
		const { ws } = await member(req, "editor");
		await ws.files.delete(req.params.id!);
		return { ok: true };
	});

	// Parsed views of a file (Office, PDF, archives, delimited text). Cached server-side by hash.
	r.get("/api/w/:ws/files/:id/parsed", async (req) => {
		const { ws } = await member(req);
		const meta = await ws.files.get(req.params.id!).catch(() => {
			throw new HttpError(404, "No such file");
		});
		const { publicParsed, markdownFor, htmlFor, imageList } = await import("../files/parse/index.ts");
		const { summaryOf } = await import("../files/parse/model.ts");
		const parsed = await ws.parsed(meta, { refresh: req.query.get("refresh") === "1" });
		const view = req.query.get("view") ?? "summary";
		const cap = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}
…[truncated at ${max} characters]` : text);
		const body: Record<string, unknown> = {
			id: meta.id,
			name: meta.name,
			size: meta.size,
			kind: parsed.kind,
			format: parsed.format,
			engine: parsed.engine ?? "native",
			summary: summaryOf(parsed),
			notes: parsed.notes ?? [],
			images: imageList(parsed).map(({ ref, name, mime, width, height, alt }) => ({ ref, name, mime, width, height, alt })),
			...(parsed.design ? { design: parsed.design } : {}),
		};
		if (view === "markdown") body.markdown = cap(markdownFor(parsed), 400_000);
		else if (view === "html") body.html = cap(htmlFor(parsed, { inlineImages: false, imgSrc: (image) => `/api/w/${ws.id}/files/${meta.id}/parsed/image/${image.ref}` }), 400_000);
		else if (view === "json" || view === "structure") body.parsed = publicParsed(parsed);
		else body.markdown = cap(markdownFor(parsed), 20_000);
		return body;
	});
	// Images extracted while parsing (data URIs are too big to send inline).
	r.get("/api/w/:ws/files/:id/parsed/image/:ref", async (req) => {
		const { ws } = await member(req);
		const meta = await ws.files.get(req.params.id!);
		const { imageList } = await import("../files/parse/index.ts");
		const parsed = await ws.parsed(meta);
		const image = imageList(parsed).find((i) => i.ref === req.params.ref);
		if (!image) throw new HttpError(404, "No such image in this parse");
		req.res.writeHead(200, { "content-type": image.mime, "content-length": image.bytes.length, "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" });
		req.res.end(image.bytes);
	});
	// Conversion: writes derived files next to the original and returns them.
	r.post("/api/w/:ws/files/:id/convert", async (req) => {
		const { user, ws } = await member(req, "editor");
		const meta = await ws.files.get(req.params.id!).catch(() => {
			throw new HttpError(404, "No such file");
		});
		const { to } = await req.body();
		const allowed = ["markdown", "html", "text", "csv", "json"] as const;
		const target = allowed.find((t) => t === String(to));
		if (!target) throw new HttpError(400, `Convert to one of ${allowed.join(", ")}`);
		const files = await ws.convertFile(meta, target, user.displayName);
		if (!files.length) throw new HttpError(400, `Nothing to convert for ${meta.kind} → ${target}`);
		return { files };
	});
	// Archive extraction: entries become workspace files, paths preserved.
	r.post("/api/w/:ws/files/:id/extract", async (req) => {
		const { user, ws } = await member(req, "editor");
		const meta = await ws.files.get(req.params.id!).catch(() => {
			throw new HttpError(404, "No such file");
		});
		const parsed = await ws.parsed(meta);
		if (parsed.kind !== "archive") throw new HttpError(400, "Not an archive");
		const { extractArchive } = await import("../files/parse/archive.ts");
		const { match } = await req.body();
		const entries = await extractArchive(parsed.archive, ws.files.all(meta), match ? new RegExp(String(match)) : undefined);
		const files = [];
		for (const entry of entries.slice(0, 500)) {
			files.push(await ws.files.put(entry.bytes, { name: `${meta.name}/${entry.path}`, createdBy: user.displayName, source: "extract", parent: meta.id }));
		}
		return { files, count: files.length };
	});

	// ------------------------------------------------------------ missions (agent teams)
	/** The roles a team can be built from: what the lead picks from, so the user can pick the same. */
	r.get("/api/w/:ws/mission-roles", async (req) => {
		await member(req);
		const { roleCatalog } = await import("../missions/roles.ts");
		return { roles: roleCatalog() };
	});
	r.get("/api/w/:ws/missions", async (req) => {
		const { ws } = await member(req);
		// `archived` so the sidebar can offer a way back: archiving is not a one-way door.
		return { missions: await ws.missions.list(), archived: await ws.missions.listArchived() };
	});
	r.post("/api/w/:ws/missions", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { goal, name, model, files } = await req.body();
		const chosen = model?.provider && model?.modelId ? { provider: String(model.provider), modelId: String(model.modelId) } : await defaultModel(ws.row.settings.defaultModel, users.prefs(user.id).modelPicker);
		return { mission: await ws.missions.create(user, { goal: String(goal ?? ""), name: name ? String(name).slice(0, 80) : undefined, model: chosen, files: Array.isArray(files) ? files.map(String) : [] }) };
	});
	r.get("/api/w/:ws/missions/:p", async (req) => {
		const { ws } = await member(req);
		return await ws.missions.snapshot(req.params.p!);
	});
	r.patch("/api/w/:ws/missions/:p", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { model, applyToAgents } = await req.body();
		if (model) await ws.missions.setMissionModel(req.params.p!, { provider: String(model.provider), modelId: String(model.modelId) }, user, !!applyToAgents);
		return { ok: true };
	});
	r.patch("/api/w/:ws/missions/:p/agents/:key", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { model } = await req.body();
		if (!model) throw new HttpError(400, "Nothing to change");
		await ws.missions.meta(req.params.p!);
		await ws.missions.setAgentModel(req.params.p!, req.params.key!, { provider: String(model.provider), modelId: String(model.modelId) }, user);
		return { ok: true };
	});
	r.delete("/api/w/:ws/missions/:p", async (req) => {
		const { ws } = await member(req, "editor");
		await ws.missions.archive(req.params.p!);
		return { ok: true };
	});
	/** Put an archived mission back in the list. Its agents are re-followed and the build resumes. */
	r.post("/api/w/:ws/missions/:p/unarchive", async (req) => {
		const { ws } = await member(req, "editor");
		return { mission: await ws.missions.unarchive(req.params.p!) };
	});
	/** Rename a mission (the goal is fixed: it is what the team was briefed on). */
	r.patch("/api/w/:ws/missions/:p/name", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { name } = await req.body();
		return { mission: await ws.missions.rename(req.params.p!, String(name ?? ""), user) };
	});
	r.post("/api/w/:ws/missions/:p/stop", async (req) => {
		const { ws } = await member(req, "editor");
		await ws.missions.stopAll(req.params.p!);
		return { ok: true };
	});
	/** Stop one agent's turn without touching the rest of the team. */
	r.post("/api/w/:ws/missions/:p/agents/:key/stop", async (req) => {
		const { ws } = await member(req, "editor");
		await ws.missions.meta(req.params.p!);
		await ws.missions.stopAgent(req.params.p!, req.params.key!);
		return { ok: true };
	});
	/** Add an agent the user asked for: a role from the catalog (or a title of their own) and a brief. */
	r.post("/api/w/:ws/missions/:p/agents", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { role, title, name, brief, start } = await req.body();
		const agent = await ws.missions.addAgent(req.params.p!, {
			role: role ? String(role) : "specialist",
			title: title ? String(title).slice(0, 60) : undefined,
			name: name ? String(name).slice(0, 40) : undefined,
			brief: String(brief ?? ""),
			start: start !== false,
			from: { name: user.displayName, key: `user:${user.id}` },
		});
		return { agent };
	});
	/** Remove an agent from the team (it stops; its branch and worktree stay). */
	r.delete("/api/w/:ws/missions/:p/agents/:key", async (req) => {
		const { user, ws } = await member(req, "editor");
		await ws.missions.meta(req.params.p!);
		return await ws.missions.removeAgent(req.params.p!, req.params.key!, user);
	});
	// Document gates (M2): requirements and design.
	r.post("/api/w/:ws/missions/:p/gates/:gate/approve", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { comment } = await req.body();
		await ws.missions.meta(req.params.p!);
		const gate = req.params.gate === "design" ? "design" : req.params.gate === "requirements" ? "requirements" : undefined;
		if (!gate) throw new HttpError(404, "No such gate");
		await ws.missions.approveGate(req.params.p!, gate, user, comment ? String(comment) : undefined);
		return { ok: true };
	});
	// One item of a pending review: it's fine, or it needs a change (with the note the team gets).
	r.post("/api/w/:ws/missions/:p/gates/:gate/review", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { item, verdict, note } = await reviewVerdict(req);
		await ws.missions.meta(req.params.p!);
		const gate = req.params.gate === "design" ? "design" : req.params.gate === "requirements" ? "requirements" : undefined;
		if (!gate) throw new HttpError(404, "No such gate");
		await ws.missions.reviewGateItem(req.params.p!, gate, user, item, verdict, note);
		return { ok: true };
	});
	r.post("/api/w/:ws/missions/:p/gates/:gate/changes", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { comment } = await req.body();
		await ws.missions.meta(req.params.p!);
		const gate = req.params.gate === "design" ? "design" : req.params.gate === "requirements" ? "requirements" : undefined;
		if (!gate) throw new HttpError(404, "No such gate");
		await ws.missions.gateChanges(req.params.p!, gate, user, String(comment ?? ""));
		return { ok: true };
	});
	// Questions: blocking flag, dismiss (answering is a message to the agent, above).
	r.patch("/api/w/:ws/missions/:p/questions/:id", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { blocking } = await req.body();
		await ws.missions.meta(req.params.p!);
		if (typeof blocking !== "boolean") throw new HttpError(400, "blocking: true or false");
		await ws.missions.setQuestionBlocking(req.params.p!, req.params.id!, blocking, user);
		return { ok: true };
	});
	r.post("/api/w/:ws/missions/:p/questions/:id/dismiss", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { note } = await req.body();
		await ws.missions.meta(req.params.p!);
		await ws.missions.dismissQuestion(req.params.p!, req.params.id!, user, note ? String(note).slice(0, 2000) : undefined);
		return { ok: true };
	});
	// Feedback on the running app, and approval of what the team drafts from it.
	r.post("/api/w/:ws/missions/:p/feedback", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { text, files } = await req.body();
		await ws.missions.meta(req.params.p!);
		return { feedback: await ws.missions.addFeedback(req.params.p!, user, String(text ?? "").slice(0, 8000), Array.isArray(files) ? files.map(String) : []) };
	});
	r.post("/api/w/:ws/missions/:p/feedback/:id/pbi", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { title, description, acceptance, parent } = await req.body();
		await ws.missions.meta(req.params.p!);
		return { item: await ws.missions.pbiFromFeedback(req.params.p!, req.params.id!, user, { title: String(title ?? ""), description: description ? String(description) : undefined, acceptance: Array.isArray(acceptance) ? acceptance.map(String) : undefined, parent: parent ? String(parent) : undefined }) };
	});
	r.post("/api/w/:ws/missions/:p/feedback/:id/decline", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { reason } = await req.body();
		await ws.missions.meta(req.params.p!);
		return { removed: await ws.missions.declineFeedback(req.params.p!, req.params.id!, { name: user.displayName, user }, String(reason ?? "")) };
	});
	r.post("/api/w/:ws/missions/:p/feedback/:id/reopen", async (req) => {
		const { user, ws } = await member(req, "editor");
		await ws.missions.meta(req.params.p!);
		await ws.missions.reopenFeedback(req.params.p!, req.params.id!, user);
		return { ok: true };
	});
	r.post("/api/w/:ws/missions/:p/backlog/approve-pending", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { feedback } = await req.body();
		await ws.missions.meta(req.params.p!);
		return { approved: await ws.missions.approvePending(req.params.p!, user, feedback ? String(feedback) : undefined) };
	});
	r.post("/api/w/:ws/missions/:p/backlog/pending-changes", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { comment, feedback } = await req.body();
		await ws.missions.meta(req.params.p!);
		await ws.missions.pendingChanges(req.params.p!, user, String(comment ?? ""), feedback ? String(feedback) : undefined);
		return { ok: true };
	});
	// Build (milestone 4): pause/resume assignments.
	r.post("/api/w/:ws/missions/:p/build", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { paused } = await req.body();
		await ws.missions.meta(req.params.p!);
		await ws.missions.build.setPaused(req.params.p!, !!paused, user.displayName);
		return { ok: true };
	});
	// Live preview (milestone 5).
	r.get("/api/w/:ws/missions/:p/preview", async (req) => {
		const { ws } = await member(req, "viewer");
		await ws.missions.meta(req.params.p!);
		return { preview: ws.missions.previews.info(req.params.p!) };
	});
	r.post("/api/w/:ws/missions/:p/preview/start", async (req) => {
		const { user, ws } = await member(req, "editor");
		await ws.missions.meta(req.params.p!);
		void ws.missions.previews.start(req.params.p!, `started by ${user.displayName}`).catch(() => {});
		return { ok: true };
	});
	r.post("/api/w/:ws/missions/:p/preview/stop", async (req) => {
		const { ws } = await member(req, "editor");
		await ws.missions.meta(req.params.p!);
		await ws.missions.previews.stop(req.params.p!, true);
		return { ok: true };
	});
	r.get("/api/w/:ws/missions/:p/preview/logs", async (req) => {
		const { ws } = await member(req, "viewer");
		await ws.missions.meta(req.params.p!);
		return ws.missions.previews.logs(req.params.p!, Number(req.query.get("since") ?? 0) || 0);
	});
	// Backlog: the user's side of the approval gate, and edits from the board.
	r.post("/api/w/:ws/missions/:p/backlog/approve", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { comment } = await req.body();
		await ws.missions.meta(req.params.p!);
		await ws.missions.approveBacklog(req.params.p!, user, comment ? String(comment) : undefined);
		return { ok: true };
	});
	r.post("/api/w/:ws/missions/:p/backlog/changes", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { comment } = await req.body();
		await ws.missions.meta(req.params.p!);
		// No comment is fine when the user flagged items: the request is built from those.
		await ws.missions.requestBacklogChanges(req.params.p!, user, String(comment ?? ""));
		return { ok: true };
	});
	// A review in pieces: one verdict per item, stored on the request as it is clicked.
	r.post("/api/w/:ws/missions/:p/backlog/review", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { item, verdict, note } = await reviewVerdict(req);
		await ws.missions.meta(req.params.p!);
		await ws.missions.reviewBacklogItem(req.params.p!, user, item, verdict, note);
		return { ok: true };
	});
	r.post("/api/w/:ws/missions/:p/backlog/pending-review", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { item, verdict, note } = await reviewVerdict(req);
		await ws.missions.meta(req.params.p!);
		await ws.missions.reviewPendingItem(req.params.p!, user, item, verdict, note);
		return { ok: true };
	});
	r.patch("/api/w/:ws/missions/:p/backlog/:id", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { title, description, status, assignee, estimate, area, acceptance } = await req.body();
		await ws.missions.meta(req.params.p!);
		await ws.missions.updateItem(req.params.p!, req.params.id!, { title, description, status, assignee, estimate, area, acceptance: Array.isArray(acceptance) ? acceptance.map(String) : undefined }, user);
		return { ok: true };
	});
	r.delete("/api/w/:ws/missions/:p/backlog/:id", async (req) => {
		const { user, ws } = await member(req, "editor");
		await ws.missions.meta(req.params.p!);
		await ws.missions.removeItem(req.params.p!, req.params.id!, user);
		return { ok: true };
	});
	r.post("/api/w/:ws/missions/:p/agents/:key/messages", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { text, files, questionId } = await req.body();
		const fileIds = Array.isArray(files) ? files.map(String) : [];
		if (!String(text ?? "").trim() && !fileIds.length) throw new HttpError(400, "Empty message");
		await ws.missions.meta(req.params.p!);
		await ws.missions.userMessage(req.params.p!, req.params.key!, user, String(text ?? ""), fileIds, questionId ? String(questionId) : undefined);
		return { ok: true };
	});
	r.get("/api/w/:ws/missions/:p/files", async (req) => {
		const { ws } = await member(req);
		await ws.missions.meta(req.params.p!);
		const repo = ws.missions.repo(req.params.p!);
		return { files: await repo.files(), head: await repo.head() };
	});
	r.get("/api/w/:ws/missions/:p/file", async (req) => {
		const { ws } = await member(req);
		await ws.missions.meta(req.params.p!);
		const file = await ws.missions.repo(req.params.p!).read(String(req.query.get("path") ?? ""));
		if (!file) throw new HttpError(404, "Not on main yet");
		return file;
	});
	r.get("/api/w/:ws/missions/:p/log", async (req) => {
		const { ws } = await member(req);
		await ws.missions.meta(req.params.p!);
		return { log: await ws.missions.repo(req.params.p!).log() };
	});

	// ------------------------------------------------------------ modules
	r.get("/api/w/:ws/modules", async (req) => {
		const { role } = await member(req);
		return { modules: modules.inWorkspace(req.params.ws!).map((g) => moduleView(g, role)), archived: modules.archived(req.params.ws!).map((g) => moduleView(g, role)) };
	});
	r.post("/api/w/:ws/modules", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { name, blueprintId, icon } = await req.body();
		const g = await ws.createModule({ name: String(name || "Untitled").slice(0, 80), blueprintId, icon, ownerId: user.id });
		return { module: moduleView(g, "owner") };
	});
	r.get("/api/shared", (req) => ({ modules: modules.sharedWith(req.need().id).map((g) => moduleView(g, g.role)) }));
	/** Where this module came from, how far it has drifted, and whether there is a newer version. */
	r.get("/api/w/:ws/modules/:id/blueprint", async (req) => {
		const { ws } = await member(req);
		const module = modules.get(req.params.id!);
		if (!module || module.workspaceId !== ws.id) throw new HttpError(404, "No such module");
		return ws.moduleBlueprint(module.id);
	});
	/**
	 * Take the current blueprint version (local edits replaced) — the reverse of publish. With
	 * `blueprintId` it adopts that blueprint instead: the code is replaced, data and shares stay.
	 */
	r.post("/api/w/:ws/modules/:id/blueprint", async (req) => {
		const { ws } = await member(req, "editor");
		const module = modules.get(req.params.id!);
		if (!module || module.workspaceId !== ws.id) throw new HttpError(404, "No such module");
		const { blueprintId } = await req.body();
		return blueprintId ? ws.adoptModule(module.id, String(blueprintId)) : ws.updateModuleFromBlueprint(module.id);
	});
	/** Modules whose blueprint is gone: they run, but nothing can update them. */
	r.get("/api/w/:ws/modules/orphans", async (req) => {
		const { ws } = await member(req);
		return { orphans: ws.orphans(ws.id) };
	});
	r.get("/api/modules/:id", async (req) => {
		const user = req.need();
		const { module, role, ws } = await Workspace.moduleFor(req.params.id!, user);
		const isEditor = ROLE_RANK[role] >= 2;
		return {
			module: moduleView(module, role),
			files: isEditor ? await ws.moduleFiles(module.id) : undefined,
			server: await ws.host(module.id).describe(),
			shares: role === "owner" ? modules.shares(module.id) : undefined,
			links: role === "owner" ? modules.links(module.id) : undefined,
		};
	});
	r.delete("/api/modules/:id", async (req) => {
		const { module, ws } = await Workspace.moduleFor(req.params.id!, req.need(), "owner");
		await ws.deleteModule(module.id);
		return { ok: true };
	});
	r.patch("/api/modules/:id", async (req) => {
		const { module, ws } = await Workspace.moduleFor(req.params.id!, req.need(), "editor");
		const { name, icon, archived } = await req.body();
		if (name !== undefined || icon !== undefined) modules.touch(module.id, { ...(name !== undefined ? { name: String(name).slice(0, 120) } : {}), ...(icon ? { icon: String(icon).slice(0, 8) } : {}) });
		if (typeof archived === "boolean") modules.setArchived(module.id, archived);
		ws.publishModules();
		return { ok: true };
	});
	r.put("/api/modules/:id/files", async (req) => {
		const { module, ws } = await Workspace.moduleFor(req.params.id!, req.need(), "editor");
		const { path, content } = await req.body();
		await ws.writeModuleFiles(module.id, { [String(path)]: content === null ? null : String(content) });
		return { server: await ws.host(module.id).describe() };
	});
	r.delete("/api/modules/:id", async (req) => {
		const { module, ws } = await Workspace.moduleFor(req.params.id!, req.need(), "owner");
		await ws.deleteModule(module.id);
		return { ok: true };
	});
	r.get("/api/modules/:id/logs", async (req) => {
		const { module, ws } = await Workspace.moduleFor(req.params.id!, req.need(), "editor");
		return { lines: await ws.moduleLogs(module.id) };
	});
	r.get("/api/modules/:id/state", async (req) => {
		const { module, ws } = await Workspace.moduleFor(req.params.id!, req.need(), "editor");
		return { kv: await ws.moduleState(module.id) };
	});
	r.post("/api/modules/:id/frame-token", async (req) => {
		const user = req.need();
		const { module, role } = await Workspace.moduleFor(req.params.id!, user);
		return { token: sign({ g: module.id, u: user.id, n: user.displayName, r: role }, 10 * 60_000) };
	});
	r.post("/api/modules/:id/shares", async (req) => {
		const { module } = await Workspace.moduleFor(req.params.id!, req.need(), "owner");
		const { username, role } = await req.body();
		const target = users.byUsername(String(username));
		if (!target) throw new HttpError(404, `No user "${username}"`);
		modules.share(module.id, target.id, role === null ? null : asRole(role));
		hub.publish(`user:${target.id}`, { t: "shared.changed" });
		return { shares: modules.shares(module.id) };
	});
	r.post("/api/modules/:id/links", async (req) => {
		const user = req.need();
		const { module } = await Workspace.moduleFor(req.params.id!, user, "owner");
		const { role } = await req.body();
		modules.createLink(module.id, asRole(role ?? "viewer") === "owner" ? "editor" : asRole(role ?? "viewer"), user.id);
		return { links: modules.links(module.id) };
	});
	r.delete("/api/modules/:id/links/:token", async (req) => {
		const { module } = await Workspace.moduleFor(req.params.id!, req.need(), "owner");
		modules.deleteLink(req.params.token!);
		return { links: modules.links(module.id) };
	});
	r.post("/api/links/:token/accept", async (req) => {
		const user = req.need();
		const link = modules.link(req.params.token!);
		if (!link) throw new HttpError(404, "This link is no longer valid");
		const g = modules.get(link.moduleId)!;
		const current = modules.role(g, user.id);
		if (!current || ROLE_RANK[current] < ROLE_RANK[link.role]) modules.share(g.id, user.id, link.role);
		return { moduleId: g.id };
	});

	// ------------------------------------------------------------ blueprints
	/** The catalogue: one row per blueprint, at its current version, with what a chooser needs. */
	r.get("/api/blueprints", (req) => {
		const user = req.need();
		const live = modules.all();
		return {
			blueprints: blueprints.visibleLatest(user.id).map(({ files, intro: _intro, ...b }) => {
				const versions = blueprints.versions(b.rootId);
				const using = live.filter((m) => m.blueprintId && versions.some((v) => v.id === m.blueprintId));
				return {
					...b,
					author: b.authorId ? users.get(b.authorId)?.displayName : "outpost",
					fileCount: Object.keys(files).length,
					mine: b.authorId === user.id,
					versionCount: versions.length,
					modulesUsing: using.length,
				};
			}),
		};
	});
	/** One blueprint in full: files, code, declared API, versions, who uses it, compat. Read-only. */
	r.get("/api/blueprints/:id", (req) => {
		const user = req.need();
		const version = req.query.get("version");
		const bp = findBlueprint(req.params.id!, version === null ? undefined : Number(version));
		if (!bp || (bp.visibility !== "public" && bp.authorId !== user.id)) throw new HttpError(404, "No such blueprint");
		const info = blueprintInfo(bp);
		return {
			...info,
			blueprint: { ...info.blueprint, author: bp.authorId ? users.get(bp.authorId)?.displayName : "outpost", mine: bp.authorId === user.id },
		};
	});
	/** File-level comparison of two versions; never executes either of them. */
	r.get("/api/blueprints/:id/diff", (req) => {
		const user = req.need();
		// Exact rows: a diff is between two specific versions, so a root id here would be a mistake
		// (it would silently compare the current version with itself).
		const a = blueprints.get(req.params.id!);
		const b = blueprints.get(req.query.get("with") ?? "");
		for (const bp of [a, b]) if (!bp || (bp.visibility !== "public" && bp.authorId !== user.id)) throw new HttpError(404, "No such blueprint");
		const from = a!;
		const to = b!;
		return {
			from: { id: from.id, version: from.version, name: from.name },
			to: { id: to.id, version: to.version, name: to.name },
			changed: diffFiles(from.files, to.files),
			apiAdded: declaredApi(to.files).methods.filter((m) => !declaredApi(from.files).methods.includes(m)),
			apiRemoved: declaredApi(from.files).methods.filter((m) => !declaredApi(to.files).methods.includes(m)),
		};
	});
	/** A working copy that is not a module of the user's: used by "preview" and "edit a draft". */
	r.post("/api/w/:ws/blueprints/:id/draft", async (req) => {
		const { user, ws } = await member(req, "editor");
		const bp = blueprints.get(req.params.id!);
		if (!bp || (bp.visibility !== "public" && bp.authorId !== user.id)) throw new HttpError(404, "No such blueprint");
		const row = await ws.createDraft({ blueprintId: bp.id, ownerId: user.id });
		return { module: moduleView(row, "owner") };
	});
	/** Move every module on this blueprint (or the listed ones) onto its current version. */
	r.post("/api/w/:ws/blueprints/:id/update-modules", async (req) => {
		const { user, ws } = await member(req, "editor");
		const bp = blueprints.get(req.params.id!);
		if (!bp || (bp.visibility !== "public" && bp.authorId !== user.id)) throw new HttpError(404, "No such blueprint");
		const { modules: only, adopt, includeDrafts } = await req.body();
		const info = ws.blueprintInfo(bp.id);
		const here = (m: { workspaceId: string }) => m.workspaceId === ws.id;
		const listed: string[] | undefined = Array.isArray(only) && only.length ? only.map(String) : undefined;
		const wanted = listed ?? [...info.modulesUsing.filter(here).map((m) => m.id), ...(includeDrafts ? info.draftsUsing.filter(here).map((m) => m.id) : [])];
		const results = [];
		for (const id of wanted) {
			const m = modules.get(id);
			if (!m || m.workspaceId !== ws.id) {
				results.push({ module: id, status: "missing", reason: "no such module here" });
				continue;
			}
			const origin = m.blueprintId ? blueprints.get(m.blueprintId) : undefined;
			if (origin?.rootId !== info.blueprint.rootId) {
				if (adopt === true) {
					const r = await ws.adoptModule(id, info.current.id);
					results.push({ module: id, status: "adopted", to: r.version, changed: r.changed });
				} else {
					results.push({ module: id, status: "skipped", reason: origin ? `built from a different blueprint (${origin.name} v${origin.version})` : m.blueprintId ? "its blueprint no longer exists" : "not built from a blueprint" });
				}
				continue;
			}
			if (m.hidden && !includeDrafts) {
				results.push({ module: id, status: "skipped", reason: "draft" });
				continue;
			}
			const r = await ws.updateModuleFromBlueprint(id);
			results.push({ module: id, status: "updated", from: r.from, to: r.version, changed: r.changed });
		}
		if (listed && !results.some((r) => r.status === "updated" || r.status === "adopted"))
			throw new HttpError(400, `Nothing was moved. ${results.map((r) => `${r.module}: ${r.reason ?? r.status}`).join("; ")}`);
		return { blueprint: info.blueprint.rootId, version: info.current.version, results };
	});
	r.post("/api/blueprints", async (req) => {
		const user = req.need();
		const { moduleId, name, description, visibility, changelog, target, fork } = await req.body();
		const { module, ws } = await Workspace.moduleFor(String(moduleId), user, "editor");
		const { blueprint, compat } = await ws.publishBlueprint(module.id, {
			name: String(name || module.name),
			description: String(description ?? ""),
			visibility: visibility === "private" ? "private" : "public",
			authorId: user.id,
			changelog: changelog === undefined ? undefined : String(changelog),
			rootId: target === undefined ? undefined : String(target),
			fork: fork === true,
		});
		return { blueprint: { id: blueprint.id, rootId: blueprint.rootId, version: blueprint.version, changelog: blueprint.changelog, name: blueprint.name }, compat };
	});
	// ------------------------------------------------------------ export / import (move between instances)
	r.get("/api/blueprints/:id/export", (req) => {
		const user = req.need();
		const bp = blueprints.get(req.params.id!);
		if (!bp || (bp.visibility !== "public" && bp.authorId !== user.id)) throw new HttpError(404, "No such blueprint");
		const bundle = makeBundle({ blueprints: [bp] });
		return { fileName: bundleFileName(bundle), bundle };
	});
	r.get("/api/modules/:id/export", async (req) => {
		const { module, ws } = await Workspace.moduleFor(req.params.id!, req.need(), "editor");
		const withData = req.query.get("data") === "1";
		const bundle = makeBundle({ modules: [{ row: module, files: await ws.moduleFiles(module.id), data: withData ? await ws.moduleState(module.id) : undefined, grants: await ws.moduleGrants(module.id) }] });
		return { fileName: bundleFileName(bundle), bundle };
	});
	/** Bulk: ?blueprints=mine and/or ?modules=all (this workspace), &data=1 for module data. */
	r.get("/api/w/:ws/export", async (req) => {
		const { user, ws } = await member(req, "editor");
		const withData = req.query.get("data") === "1";
		const bps = req.query.get("blueprints") === "mine" ? blueprints.visibleTo(user.id).filter((b) => b.authorId === user.id) : [];
		const gs = req.query.get("modules") === "all" ? modules.inWorkspace(ws.id) : [];
		if (!bps.length && !gs.length) throw new HttpError(400, "Nothing to export");
		const bundle = makeBundle({ blueprints: bps, modules: await Promise.all(gs.map(async (g) => ({ row: g, files: await ws.moduleFiles(g.id), data: withData ? await ws.moduleState(g.id) : undefined, grants: await ws.moduleGrants(g.id) }))) });
		return { fileName: bundleFileName(bundle), bundle };
	});
	/** What this instance can run: its version, the module runtime, features and Airlocks. */
	r.get("/api/capabilities", (req) => (req.need(), capabilities()));
	const readBundle = async (req: Req) => {
		const raw = await readRaw(req, config.maxUploadBytes);
		try {
			return parseBundle(JSON.parse(raw.toString("utf8")));
		} catch (e) {
			if (e instanceof HttpError) throw e;
			throw new HttpError(400, "Not a outpost export file (it isn't JSON)");
		}
	};
	/** Body: a bundle. Reports, per item, whether it can run here (ok / warn / blocked) without importing. */
	r.post("/api/w/:ws/import/check", async (req) => {
		await member(req, "editor");
		return checkBundle(await readBundle(req));
	});
	/** Body: a bundle. Blueprints go to the user's library, modules into this workspace; items that can't run here are skipped. ?visibility=public shares imported blueprints. */
	r.post("/api/w/:ws/import", async (req) => {
		const { user, ws } = await member(req, "editor");
		const result = await importBundle(ws, user.id, await readBundle(req), { visibility: req.query.get("visibility") === "public" ? "public" : "private" });
		if (result.blueprints.length) hub.publish("blueprints", { t: "blueprints.changed" });
		return result;
	});
	r.delete("/api/blueprints/:id", (req) => {
		const user = req.need();
		const bp = blueprints.get(req.params.id!);
		if (!bp || bp.authorId !== user.id) throw new HttpError(403, "Only the author can delete a blueprint");
		blueprints.delete(bp.id);
		return { ok: true };
	});

	// ------------------------------------------------------------ airlocks
	r.get("/api/airlocks", (req) => {
		req.need();
		return { airlocks: Object.values(AIRLOCKS).map(describeAirlock), githubToken: !!config.githubToken() };
	});
	r.post("/api/w/:ws/grants", async (req) => {
		const { user, ws } = await member(req, "editor");
		const { airlock, connection, resource, label, holder, autoApprove, methods, policy, requestId } = await req.body();
		if (!holder || !["conversation", "module", "mission"].includes(holder.kind) || typeof holder.id !== "string") throw new HttpError(400, "holder must be {kind: conversation|module|mission, id, roles?}");
		if (holder.roles !== undefined && !(holder.kind === "mission" && Array.isArray(holder.roles) && holder.roles.every((r: unknown) => typeof r === "string"))) throw new HttpError(400, "roles: a list of role ids, for mission holders only");
		if (holder.kind === "mission" && !(await ws.missions.list()).some((p) => p.id === holder.id)) throw new HttpError(404, "No such mission");
		if (methods !== undefined && !(Array.isArray(methods) && methods.every((m: unknown) => typeof m === "string"))) throw new HttpError(400, "methods must be a list of names");
		return { grant: await ws.grant({ airlock, connection, resource: String(resource ?? ""), label, holder, autoApprove, methods, policy, by: user.displayName, requestId }) };
	});
	r.patch("/api/w/:ws/grants/:id", async (req) => {
		const { ws } = await member(req, "editor");
		const { autoApprove, methods, policy } = await req.body();
		await ws.updateGrant(req.params.id!, { autoApprove: autoApprove === undefined ? undefined : !!autoApprove, methods, policy });
		return { ok: true };
	});

	// ------------------------------------------------------------ connections (generic connectors)
	r.get("/api/connectors", (req) => {
		req.need();
		return { connectors: Object.entries(CONNECTOR_INFO).map(([id, c]) => ({ id, ...c })) };
	});
	r.get("/api/w/:ws/connections", async (req) => {
		const { ws } = await member(req);
		return { connections: await Promise.all((await ws.connections.list()).map((c) => ws.connections.describe(c))), proposals: await ws.connections.proposals() };
	});
	r.post("/api/w/:ws/connection-proposals/:id/accept", async (req) => {
		const { user, ws } = await member(req, "owner");
		return { connection: await ws.connections.describe(await ws.acceptProposal(req.params.id!, await req.body(), user.displayName)) };
	});
	r.post("/api/w/:ws/connection-proposals/:id/decline", async (req) => {
		const { user, ws } = await member(req, "owner");
		return { proposal: await ws.declineProposal(req.params.id!, user.displayName) };
	});
	r.get("/api/w/:ws/connections/:id", async (req) => {
		const { ws } = await member(req);
		return { connection: await ws.connections.describe(await ws.connections.require(req.params.id!)) };
	});
	r.post("/api/w/:ws/connections", async (req) => {
		const { user, ws } = await member(req, "owner");
		return { connection: await ws.connections.describe(await ws.connections.create(await req.body(), user.displayName)) };
	});
	r.patch("/api/w/:ws/connections/:id", async (req) => {
		const { ws } = await member(req, "owner");
		return { connection: await ws.connections.describe(await ws.connections.update(req.params.id!, await req.body())) };
	});
	r.post("/api/w/:ws/connections/:id/refresh", async (req) => {
		const { ws } = await member(req, "owner");
		return { connection: await ws.connections.describe(await ws.connections.refresh(req.params.id!)) };
	});
	/** Body: { method, mode: "ask" | "allow" | null }. Owners decide, per method, whether it asks first or runs without asking (null: the default). */
	r.put("/api/w/:ws/connections/:id/approval", async (req) => {
		const { user, ws } = await member(req, "owner");
		const { method, mode } = await req.body();
		if (typeof method !== "string" || !method) throw new HttpError(400, "method is required");
		await ws.setConnectionApproval(req.params.id!, method, mode === undefined ? null : mode, user.displayName);
		return { connection: await ws.connections.describe(await ws.connections.require(req.params.id!)) };
	});
	r.delete("/api/w/:ws/connections/:id", async (req) => {
		const { ws } = await member(req, "owner");
		await ws.removeConnection(req.params.id!);
		return { ok: true };
	});
	r.delete("/api/w/:ws/grants/:id", async (req) => {
		const { ws } = await member(req, "editor");
		await ws.revoke(req.params.id!);
		return { ok: true };
	});
	r.post("/api/w/:ws/requests/:id/deny", async (req) => {
		const { user, ws } = await member(req, "editor");
		await ws.denyRequest(req.params.id!, user.displayName);
		return { ok: true };
	});
	r.post("/api/w/:ws/approvals/:id/:decision", async (req) => {
		const { user, ws } = await member(req, "editor");
		const approve = req.params.decision === "approve";
		if (!approve && req.params.decision !== "reject") throw new HttpError(400, "approve or reject");
		return await ws.decide(req.params.id!, approve, user.displayName);
	});

	// ------------------------------------------------------------ module frame (sandboxed origin)
	r.get("/frame/:id", async (req) => {
		const claims = verify<{ g: string; u: string; n: string; r: Role }>(req.query.get("t") ?? undefined);
		if (!claims || claims.g !== req.params.id) throw new HttpError(403, "Frame token expired — reload the module");
		const g = modules.get(claims.g);
		if (!g) throw new HttpError(404, "No such module");
		const ws = await Workspace.get(g.workspaceId);
		const html = buildFrame(await ws.moduleFiles(g.id), { moduleId: g.id, user: { id: claims.u, name: claims.n, role: claims.r } });
		req.res.writeHead(200, {
			"content-type": "text/html; charset=utf-8",
			"content-security-policy": `${FRAME_CSP}; sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups`,
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"referrer-policy": "no-referrer",
			"cross-origin-resource-policy": "same-origin",
		});
		req.res.end(html);
	});

	return r;
}
