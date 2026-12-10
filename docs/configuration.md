# Configuration

One file, one data directory, and a short list of environment overrides.

Outpost reads one file: **`outpost.config.json`** in the directory you start it from, or the path in `OUTPOST_CONFIG`. It doesn't read any other tool's config. Without the file, defaults apply. Start from the example:

```bash
cp outpost.config.example.json outpost.config.json
```

```jsonc
{
  "server": { "host": "127.0.0.1", "port": 8787 },
  "dataDir": "./data",                       // relative to the config file
  "models": {
    "default": "anthropic/claude-sonnet-4-5",  // for new chats; workspaces can override
    "providers": {                             // keyed by pi provider id
      "anthropic": { "apiKey": "$ANTHROPIC_API_KEY" },        // "$VAR" reads the env; literals work too
      "azure": { "apiKey": "$AZURE_OPENAI_API_KEY", "env": { "AZURE_OPENAI_BASE_URL": "https://…" } },
      "groq": { "enabled": false }                          // hide a provider
    },
    "only": ["anthropic", "openai"],           // optional: the only providers this instance offers
    "ambientEnv": true,                        // also accept providers' standard env vars
    "demo": true                               // offer the offline demo model
  },
  "airlocks": { "github": { "token": "$GITHUB_TOKEN" } }
}
```

## Models and keys

Outpost can use every provider pi-ai supports: Anthropic, OpenAI, Google, Azure, Bedrock, OpenRouter, Groq, Mistral, DeepSeek, xAI, and more. Each provider's key comes from the first of these that is set:

1. **`models.providers.<id>.apiKey`** in the config file. Keys set here are read-only in the UI.
2. **Settings → Model providers → Add key.** These are stored in `<dataDir>/credentials.enc.json`, encrypted with AES-256-GCM using the instance secret (`<dataDir>/secret.key`, or `OUTPOST_SECRET`).
3. The provider's **standard env var** (`ANTHROPIC_API_KEY`, …). Set `models.ambientEnv: false` to turn this off.

**GitHub Copilot** uses a subscription sign-in instead of a key. Go to **Settings → Model providers → Sign in with GitHub**, copy the code, and approve it at github.com/login/device. Leave the domain prompt blank for github.com, or enter your GitHub Enterprise domain. The flow runs on the server (device code, so the browser doesn't need to be on the same machine). The token is stored in the encrypted credential store and refreshed automatically. The model picker shows only the models your Copilot plan allows. Other subscription logins aren't offered; those providers take API keys.

**Narrowing the list.** By default every provider pi-ai supports is offered, which is a lot of list for an instance that will only ever use one or two. `models.only` is an allowlist: the providers it names are the ones that exist here — they are what Settings lists, what can be given a key, and the only real models in the picker. Everything else is as if pi-ai didn't support it. `models.providers.<id>.enabled: false` still hides a single provider, and the two compose (allowed but switched off is off). An id in `only` that isn't a provider, and a key configured for a provider `only` leaves out, are both warnings at startup rather than silent no-ops.

**Custom providers.** For self-hosted servers (Ollama, vLLM, LM Studio, llama.cpp), gateways (LiteLLM), or private proxies, open **Settings → Model providers → + Custom provider**. Enter a name, choose the API format (`openai-completions`, `openai-responses`, `anthropic-messages`, or `google-generative-ai`), supply the base URL and API key (or check **No key required** for local servers), and click **Query models**. Outpost queries the endpoint's model list and advertised capabilities — including Ollama's `/api/show`, LiteLLM's `/model/info`, LM Studio's `/api/v0/models`, and OpenRouter/vLLM metadata — lets you review or adjust each model's reasoning, vision, context window, and max output tokens, and registers the provider immediately without a restart. Definitions live in `<dataDir>/custom-providers.json` (keys stay in `credentials.enc.json`) and are offered even when `models.only` narrows the built-in directory.

Unknown provider IDs and `$VAR`s that aren't set produce warnings at startup.

New chats use `models.default`, unless the workspace sets its own, falling back to the first available model. You can change the model per chat. With no keys at all, an offline **Demo** model follows a few scripts ("make a todo list", "make slides", …).

## Missions

| Setting | Effect |
|---|---|
| `missions.budgetUSD` | A cap on what one mission's team may spend. Past it, outpost stops briefing and waking agents, says so once in the mission's activity feed, and leaves the mission alone until you raise the cap. Unset means no cap. |

## Live previews

The App tab runs a mission's app from `main` and shows it. Where the browser reaches it is what `preview` decides:

| Setting | Effect |
|---|---|
| *(unset)* | Each preview is on the dev server's own loopback port. Fine for `pnpm dev` on the same machine. |
| `preview.ports` | Outpost listens on a port from the range and pipes to the app, so a published container port reaches an app on the container's loopback. |
| `preview.baseDomain` | `https://<slug>.<baseDomain>/` on Outpost's own port, dispatched by Host header. Nothing to publish, works behind HTTPS. |

`baseDomain` needs a wildcard certificate for `<baseDomain>` and a reverse proxy route for it; `<slug>` is the mission's name plus a short hash, fixed when the mission is created. Preview pages are not public: outpost only forwards when the viewer's session belongs to a member of the mission's workspace, and the session cookie is scoped to the base domain so it reaches the preview hostnames too. See [docker.md](docker.md) for the proxy setup.

## Environment overrides

| Variable | Overrides |
|---|---|
| `OUTPOST_CONFIG` | config file path |
| `PORT`, `HOST` | `server.port`, `server.host` |
| `OUTPOST_DATA` | `dataDir`, which holds the system DB, one `workspaces/<id>.sqlite` per workspace, the secret, and stored credentials |
| `OUTPOST_SECRET` | the generated `secret.key` (32 bytes, as hex or base64) |
| `OUTPOST_PREVIEW_BIND`, `OUTPOST_PREVIEW_PORTS` | `preview.bind`, `preview.ports` — where browsers reach live previews (`0.0.0.0`, `"3100-3199"` in a container) |
| `OUTPOST_PREVIEW_BASE_DOMAIN` | `preview.baseDomain` — serve previews on `<slug>.<baseDomain>` instead of a port range (see below) |
