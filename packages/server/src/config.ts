import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * outpost reads exactly one configuration file: `outpost.config.json` in the directory you started it
 * from, or the file named by `OUTPOST_CONFIG`. Nothing is read from other tools' config (e.g. ~/.pi).
 *
 * Secret values may be literals or `$VAR` / `${VAR}` references to environment variables, so the
 * file itself can be committed without secrets. See outpost.config.example.json.
 */
export type ProviderConfig = {
	/** API key: a literal, or "$ENV_VAR". */
	apiKey?: string;
	/** Provider-scoped settings passed with the credential, e.g. AZURE_OPENAI_BASE_URL. Values may use $VAR too. */
	env?: Record<string, string>;
	/** false hides the provider entirely. */
	enabled?: boolean;
};
export type ConnectorConfig = {
	/** Stable id; also the default label agents use. */
	id: string;
	kind: "mcp" | "openapi" | "azure-devops" | "github-repo";
	label?: string;
	title?: string;
	icon?: string;
	/** mcp: endpoint URL (http/sse). */
	url?: string;
	transport?: "http" | "sse" | "stdio";
	/** mcp over stdio: the command to run, its args, and env (values may be $VAR). */
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	/** openapi: URL of the document, and optionally the API's base URL. */
	spec?: string;
	baseUrl?: string;
	/** openapi: fixed parameters. azure-devops: { organization, project? }. github-repo: { repository }. */
	params?: Record<string, string>;
	auth?: { kind: "none" } | { kind: "bearer"; token: string } | { kind: "header"; name: string; value: string } | { kind: "basic"; username: string; password: string } | { kind: "query"; name: string; value: string };
	/** Methods to treat as reads (no approval). */
	reads?: string[];
	/** Offer it only in these workspace ids. Default: every workspace. */
	workspaces?: string[];
};
export type OutpostConfigFile = {
	server?: { host?: string; port?: number };
	/** Relative paths resolve against the config file's directory. */
	dataDir?: string;
	models?: {
		/** "provider/modelId" for new chats, unless a workspace overrides it. */
		default?: string;
		/** Per-provider keys and settings, keyed by pi provider id (anthropic, openai, google, openrouter, …). */
		providers?: Record<string, ProviderConfig>;
		/**
		 * The only providers this instance offers. Listed in Settings, and the only real models in the picker;
		 * every other provider pi-ai supports is as if it didn't exist. Absent or empty means all of them.
		 */
		only?: string[];
		/** Let providers also pick up their standard env vars (ANTHROPIC_API_KEY, …). Default true. */
		ambientEnv?: boolean;
		/** Offer the offline scripted demo model. Default true. */
		demo?: boolean;
	};
	airlocks?: {
		github?: { token?: string };
	};
	missions?: {
		/** Stop a mission's team when it has spent this much (US dollars, as the model registry reports it). */
		budgetUSD?: number;
	};
	/**
	 * Third-party services an admin vets for every workspace (or the listed ones): MCP servers (HTTP,
	 * SSE, or a local command) and OpenAPI REST APIs. They may reach private hosts and their writes may
	 * be auto-approved; secrets may be "$ENV_VAR" references.
	 */
	connectors?: ConnectorConfig[];
	files?: {
		/** Largest single upload, in MB. Default 100. */
		maxUploadMB?: number;
	};
	/**
	 * Live previews (the App tab). The app itself always runs on loopback; these decide what browsers
	 * connect to. Set `ports` when outpost runs where loopback isn't reachable from the browser — a
	 * container, or behind a port mapping: outpost then listens on that range and forwards to the app.
	 */
	preview?: {
		/** Address the public preview ports listen on. Default 127.0.0.1; use 0.0.0.0 in a container. */
		bind?: string;
		/** "3100-3199" (or [3100, 3199]): the ports browsers use. Default: one ephemeral loopback port per preview. */
		ports?: string | [number, number];
		/**
		 * Public base domain, e.g. "os.example.net": previews are then served at `<slug>.<baseDomain>` on the
		 * same HTTPS port as outpost, dispatched by Host header. Unset keeps today's `host:port` URLs.
		 * Must be one label under the wildcard your certificate covers — a public CA cannot issue
		 * `*.os.example.net`, so `*.example.net` only reaches `<slug>.example.net`.
		 */
		baseDomain?: string;
	};
	/** Headless rendering of modules (agent visual feedback via module_screenshot). */
	render?: {
		/** false disables module_screenshot. Default true. */
		enabled?: boolean;
		/** Chrome / Chromium / Edge executable. Default: auto-detect (also OUTPOST_CHROME). */
		chromePath?: string;
	};
};

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
// pnpm runs package scripts inside the package; INIT_CWD is where you actually ran the command.
const startDir = process.env.INIT_CWD ?? process.cwd();
const configPath = resolve(startDir, process.env.OUTPOST_CONFIG || "outpost.config.json");

class ConfigError extends Error {}

function readConfigFile(): { file: OutpostConfigFile; found: boolean } {
	if (!existsSync(configPath)) {
		if (process.env.OUTPOST_CONFIG) throw new ConfigError(`OUTPOST_CONFIG points to ${configPath}, which does not exist`);
		return { file: {}, found: false };
	}
	try {
		return { file: JSON.parse(readFileSync(configPath, "utf8")), found: true };
	} catch (error) {
		throw new ConfigError(`Cannot parse ${configPath}: ${(error as Error).message}`);
	}
}

/** "$VAR" / "${VAR}" → process.env.VAR; anything else is a literal. Missing vars resolve to undefined. */
export function resolveSecret(value: string | undefined): { value?: string; from: string } {
	if (value === undefined || value === "") return { from: "unset" };
	const ref = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(value.trim());
	if (ref) return { value: process.env[ref[1]!] || undefined, from: `$${ref[1]}` };
	return { value, from: "literal" };
}

const { file, found } = (() => {
	try {
		return readConfigFile();
	} catch (error) {
		console.error(`outpost: ${(error as Error).message}`);
		process.exit(1);
	}
})();

const baseDir = found ? dirname(configPath) : startDir;
const dataDir = resolve(process.env.OUTPOST_DATA || (file.dataDir ? (isAbsolute(file.dataDir) ? file.dataDir : join(baseDir, file.dataDir)) : join(baseDir, "data")));
mkdirSync(join(dataDir, "workspaces"), { recursive: true });

const defaultModel = (() => {
	const raw = file.models?.default;
	if (!raw) return undefined;
	const [provider, ...rest] = raw.split("/");
	if (!provider || !rest.length) {
		console.warn(`outpost: models.default must be "provider/modelId", got "${raw}" — ignoring`);
		return undefined;
	}
	return { provider, modelId: rest.join("/") };
})();

/** "3100-3199" or [3100, 3199] → the inclusive range; anything else is a warning and no range. */
function parsePortRange(value: string | [number, number] | undefined): [number, number] | undefined {
	if (value === undefined) return undefined;
	const nums = Array.isArray(value) ? value.map(Number) : /^\s*(\d{2,5})\s*[-:]\s*(\d{2,5})\s*$/.exec(value)?.slice(1).map(Number);
	const [start, end] = nums ?? [];
	if (!start || !end || start > end || start < 1 || end > 65535) {
		console.warn(`outpost: preview.ports must be a range like "3100-3199", got ${JSON.stringify(value)} — ignoring`);
		return undefined;
	}
	return [start, end];
}

/** "os.example.net" → "os.example.net"; "*.OS.example.net." → "os.example.net"; anything else is a warning and no base domain. */
function parseBaseDomain(value: string | undefined): string | undefined {
	if (value === undefined || value === "") return undefined;
	const domain = value.trim().toLowerCase().replace(/^\*\.?/, "").replace(/\.$/, "");
	if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
		console.warn(`outpost: preview.baseDomain must look like "os.example.net", got ${JSON.stringify(value)} — ignoring`);
		return undefined;
	}
	return domain;
}

/** The secret that signs frame tokens and encrypts stored credentials. OUTPOST_SECRET (hex/base64, 32 bytes) wins over the generated file. */
const secretFile = join(dataDir, "secret.key");
const secret: Buffer = (() => {
	if (process.env.OUTPOST_SECRET) {
		const s = process.env.OUTPOST_SECRET;
		const buf = /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, "hex") : Buffer.from(s, "base64");
		if (buf.length !== 32) throw new Error("OUTPOST_SECRET must be 32 bytes (64 hex chars or base64)");
		return buf;
	}
	if (existsSync(secretFile)) return readFileSync(secretFile);
	const value = randomBytes(32);
	writeFileSync(secretFile, value, { mode: 0o600 });
	return value;
})();

export const config = {
	configPath,
	configFound: found,
	file,
	port: Number(process.env.PORT ?? file.server?.port ?? 8787),
	host: process.env.HOST ?? file.server?.host ?? "127.0.0.1",
	repoRoot,
	dataDir,
	systemDb: join(dataDir, "system.sqlite"),
	workspaceDir: join(dataDir, "workspaces"),
	/** Keys entered in Settings, AES-256-GCM encrypted with `secret`. */
	credentialsFile: join(dataDir, "credentials.enc.json"),
	/** Custom providers added from Settings (metadata + model capabilities; keys live in credentials.enc.json). */
	customProvidersFile: join(dataDir, "custom-providers.json"),
	webDist: join(repoRoot, "packages", "web", "dist"),
	defaultModel,
	providers: file.models?.providers ?? {},
	/** `models.only`, narrowed: trimmed, lowercased, deduplicated. Empty means "every provider is offered". */
	onlyProviders: (() => {
		const raw = file.models?.only;
		if (raw === undefined) return [];
		if (!Array.isArray(raw)) {
			console.warn(`outpost: models.only must be an array of provider ids, got ${JSON.stringify(raw)} — ignoring`);
			return [];
		}
		return [...new Set(raw.map((id) => String(id).trim().toLowerCase()).filter(Boolean))];
	})(),
	ambientEnv: file.models?.ambientEnv ?? true,
	demoModel: file.models?.demo ?? true,
	githubToken: () => resolveSecret(file.airlocks?.github?.token).value,
	/** Per-mission spend cap; 0 or absent means no cap. */
	missionBudget: (() => {
		const raw = Number(file.missions?.budgetUSD);
		if (!file.missions?.budgetUSD) return 0;
		if (!Number.isFinite(raw) || raw <= 0) {
			console.warn(`outpost: missions.budgetUSD must be a positive number, got ${JSON.stringify(file.missions.budgetUSD)} — ignoring`);
			return 0;
		}
		return raw;
	})(),
	render: { enabled: file.render?.enabled ?? true, chromePath: process.env.OUTPOST_CHROME ?? file.render?.chromePath },
	preview: {
		bind: process.env.OUTPOST_PREVIEW_BIND ?? file.preview?.bind ?? "127.0.0.1",
		ports: parsePortRange(process.env.OUTPOST_PREVIEW_PORTS ?? file.preview?.ports),
		// Where previews are served when they get a hostname of their own (see preview-proxy.ts).
		baseDomain: parseBaseDomain(process.env.OUTPOST_PREVIEW_BASE_DOMAIN ?? file.preview?.baseDomain),
	},
	maxUploadBytes: Math.round((file.files?.maxUploadMB ?? 100) * (1 << 20)),
	secret,
};
