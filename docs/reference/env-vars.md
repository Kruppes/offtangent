# Environment Variables

Reference for every environment variable Offtangent reads. Set these in `.env`, your Compose file, or your container orchestrator. They are evaluated **once at startup** — restart the container to apply changes.

For credentials that are added at runtime via the web UI (provider API keys, Brave Search key, etc.), see [Configuration → Secrets](../guide/configuration#secrets-data-config-secrets-json) instead.

## Required

These three must be set for any non-development deployment.

| Variable | Default | Description |
|---|---|---|
| `ADMIN_PASSWORD` | _(none — required)_ | Login password for the web UI admin user. The Compose file enforces this with `${ADMIN_PASSWORD:?ADMIN_PASSWORD must be set}`. |
| `JWT_SECRET` | `axiom-dev-secret-change-me` (dev fallback) | HMAC secret used to sign JWT session tokens. **Change this in production.** Generate with `openssl rand -hex 32`. |
| `ENCRYPTION_KEY` | _(insecure dev key)_ | AES-256-GCM key used to encrypt `/data/config/secrets.json`. Accepts either a 64-char hex string (used as-is) or any other string (used to derive a key via `scrypt`). **If you change or lose it, all stored API keys become unrecoverable.** Generate with `openssl rand -hex 32`. |

## Networking

| Variable | Default | Description |
|---|---|---|
| `HOST` | `0.0.0.0` | Interface the backend binds to. Inside Docker, leave at `0.0.0.0`. |
| `PORT` | `3000` | Port the backend listens on inside the container. |
| `HOST_PORT` | `3000` | (Compose-only) Host-side port mapped to the container's `3000`. Set this if `3000` is already taken on the host. |
| `MEM_LIMIT` | `0` (no limit) | (Compose-only) Memory cap for the container, e.g. `8g`. The agent runs test suites and headless browsers in the same container as the server; with a cap, a runaway process is OOM-killed inside the container instead of starving the host. Leave room for the server (~400 MB) above what a task needs. |
| `DB_READ_WORKERS` | `2` | Number of reader processes that run searches (chat history, message and strand search, memory vectors, the tool call log) beside the server. A search no longer holds the server while it runs, and one that exceeds its time budget is killed. `0` runs searches inside the server process again. Maximum `8`; each reader uses up to ~100 MB. |
| `EVENT_LOOP_WATCHDOG` | _(on)_ | When the server stops responding for five seconds, a watchdog thread writes the call stack of the stuck code to the container log (`[event-loop] blocked for …`). Function names and file positions only. Set `0` to turn it off. |
| `PUBLIC_BASE_URL` | _(unset; falls back to the request host)_ | Public origin of this instance, e.g. `https://instance.example`. Connector OAuth redirect URIs are derived from it ([Connectors](../concepts/connectors)) and must be registered verbatim at the provider, so set it on any deployment behind a proxy. |

## Storage

| Variable | Default | Description |
|---|---|---|
| `DATA_DIR` | `/data` | Root directory for the database, config, memory, and skills. The Compose file maps the `axiom-data` volume here. |
| `WORKSPACE_DIR` | `/workspace` | Agent's home / working directory. The Compose file maps the `axiom-workspace` volume here. If unset, falls back to `<DATA_DIR>/workspace` then to `/workspace`. |

`OFFTANGENT_HANDOFF_PATH_ROOT` is optional. Set it to an absolute, nested mount
root (for example `/mnt/volume/workspace`) only if abort HANDOFF summaries must
show paths written there. Without it, paths outside the built-in roots are
withheld. A root containing traversal segments, control characters or fewer
than two path components is ignored. Treat this opt-in as a disclosure policy:
the root and short paths below it may be shown in task summaries.

Mail attachments (`email_send`) must be workspace paths. A path that leads out of
the workspace through a symlink is refused, unless it resolves into one of the
roots in `EMAIL_ATTACHMENT_EXTRA_ROOTS` (colon-separated absolute paths, e.g.
`/mnt/share/workspace` when projects live on a share and are symlinked into the
workspace). The path itself must still start in the workspace; the filesystem
root, relative entries and entries with `.`/`..` segments are ignored. Files must
be regular files; FIFOs, devices and directories are refused. Attachments of a
held mail are frozen when the mail is held and limited to
`EMAIL_APPROVAL_MAX_ATTACHMENT_MB` per file (default 25) and
`EMAIL_APPROVAL_MAX_TOTAL_ATTACHMENTS_MB` per mail (default 50).

## Uploads / attachments

Any file type may be attached — there is no MIME whitelist. What is capped is only what protects the host. Uploads stream to `<DATA_DIR>/uploads/.tmp` and are moved into `<DATA_DIR>/uploads/YYYY/MM/DD` under a generated name; nothing is buffered in memory.

| Variable | Default | Description |
|---|---|---|
| `UPLOAD_MAX_FILE_SIZE_MB` | `500` | Maximum size of a single attachment. Over the limit the request is answered with `413`. Hard ceiling: `4096`. |
| `UPLOAD_MAX_FILES` | `20` | Maximum number of attachments per message (uploaded + already-stored combined). Over the limit: `400`. Hard ceiling: `100`. |
| `UPLOAD_MIN_FREE_DISK_MB` | `2048` | Free space that must remain on the uploads volume after the request. Below it the upload is refused with `507` instead of half-writing a file onto a full disk. |
| `AGENT_MAX_INLINE_IMAGE_MB` | `8` | Largest image handed to the model as image content. Bigger images are referenced by path instead. |
| `AGENT_MAX_INLINE_TEXT_MB` | `0.0625` (64 KB) | Amount of a text attachment inlined into the turn. The rest is truncated; the full file stays on disk and is referenced by path. |

## Optional features

| Variable | Default | Description |
|---|---|---|
| `ADMIN_USERNAME` | `admin` | Login username for the admin user. Rarely changed. |
| `TZ` | _(unset; container UTC)_ | Linux timezone for cron evaluation, daily-memory file naming, and log timestamps. The default Compose file sets `Europe/Vienna` — override per deployment. |
| `NODE_ENV` | _(unset)_ | Set to `production` in the default Compose file. Controls Nuxt/Express behavior; rarely needs changing. |
| `FRONTEND_DIR` | _(auto-detected)_ | Override the path where the backend looks for the built Nuxt frontend. Only useful for custom builds where `web-frontend/dist` isn't where the backend expects it. |
| `FCM_SERVICE_ACCOUNT_FILE` | `/data/secrets/firebase/service-account.json` | Firebase service account JSON used to send push doorbells to the companion app ([Push API](./push-api)). The path is read inside the container; the file belongs on the data volume or in a bind mount, never in the image or the repository. Unreadable or missing means push is off, nothing else changes, and the sender says so once at startup. |
| `PUSH_PREVIEW_CHARS` | `0` | Characters of the answer a `turn_done` doorbell may carry ([Push API](./push-api)). `0` keeps the ADR default: no message content on the wire, the app fetches the line through the tunnel. A positive value (capped at 300) adds a `preview` field and replaces the persona label with the strand title, both of which then pass through Google's servers. Task results, questions and failed turns never carry an excerpt. |
| `CLOCK_WAKE_URL` | – | Base URL (`http://<ip>`) of the LED clock. When set, task done/failed, questions and board updates send `PATCH /api/v1/apps/<CLOCK_WAKE_APP>/data` so the clock fetches at once. Only private IPv4 / `*.local` / `*.lan` targets without credentials; otherwise the notifier stays off. Unset: the clock polls every 15 s. |
| `CLOCK_WAKE_ENABLED` | on | `false`/`0`/`off`/`no` switches the wake call off while keeping `CLOCK_WAKE_URL`. |
| `CLOCK_WAKE_APP` | `Offtangent` | Name of the Berry app on the clock that the wake call patches. |
| `DEVICE_ALLOWED_CIDRS` | `10.0.0.0/8,192.168.0.0/16,fc00::/7,fe80::/10` | Comma separated socket-peer CIDRs allowed to use a device token: `/api/status`, `/api/status/answer` and the clock's `/api/device/clock/state` and `/answer` ([Status API](./status-api)). Requests with `X-Forwarded-*`/`Forwarded`/`Via`/`CF-*` headers are refused regardless (`403 not_lan`). Invalid entries are ignored; the default applies only while the variable is unset, a set but empty or entirely invalid value refuses every device (fail closed). |
| `CLOCK_ALLOWED_CIDRS` | – | Old name of `DEVICE_ALLOWED_CIDRS`, still read as an alias; `DEVICE_ALLOWED_CIDRS` wins when both are set. |
| `STATUS_NOTE_DIR` | `${DATA_DIR}/status` | Directory of the per-user notes `note-<userId>.json` (`{ "text", "expires_at"? }`, at most 8 KB) the status API shows as `note` ("note from Main") to that user only; a shared `note.json` is not read. Missing file, empty text or past `expires_at` = no note ([Status API](./status-api)). |
| `CLOCK_VOICE_ENABLED` | off | Hard switch of the clock's push-to-talk route `POST /api/device/clock/voice` (`true`/`1`/`on`/`yes` = on). The route also needs `captureSources.clock.enabled` in the settings; until both are on it answers `404`. A spoken question becomes a capture with source `clock` that the router files like an app capture (see [Captures API](captures-api.md)). |
| `PUSH_SUPPRESS_WHEN_CLIENT_ONLINE` | `off` | Whether an open `/ws/chat` connection of the same user suppresses a doorbell. `off` always sends and leaves the decision to the app, which already stays silent while the strand is on screen. `turn` drops only `turn_done`, so an answer the user is watching in the web UI does not buzz the phone, while task results, questions and errors still ring. `all` drops every kind while a client is connected. An unrecognised value means `off`: a missing doorbell is invisible, a redundant one is only noisy. |
| `ARTIFACT_FRAME_ANCESTORS` | `'self'` | CSP `frame-ancestors` for canvas artifact content ([Artifacts API](./artifacts-api)). Space-separated origin list; set it when the web app runs on a different origin than the API. |
| `ARTIFACT_ORIGIN` | _(unset)_ | Absolute origin prefixed onto the artifact `contentUrl`. Set it when artifacts are served from a dedicated host, which adds a real cross-origin boundary on top of the opaque origin the CSP already enforces. |
| `ARTIFACT_TOKEN_SECRET` | _(falls back to `JWT_SECRET`)_ | Signing key for the short-lived artifact content capability tokens. Domain-separated from the JWT key, so an artifact token never verifies as an access token. |
| `GITHUB_TOKEN` | _(unset)_ | When set, used as `Authorization: token <value>` for skill downloads from GitHub (avoids unauthenticated rate limits when installing many skills from public repos). |
| `AXIOM_TURN_CONCURRENCY` | `3` | How many agent turns may run at the same time across all personas and strands. Queues are per strand (2026-11-22): one strand runs its turns one after another, separate strands run in parallel, so this is the only global cap left (a turn without an explicit strand id still waits for every strand of its persona); values below 1 or non-numeric fall back to the default. |
| `AXIOM_QUEUE_TURN_MAX_MS` | `1800000` (30 min) | Idle window of the queue watchdog: a turn that produces NO output for this long is abandoned and its queue slot (and concurrency slot) is released. Not a total-runtime cap. |
| `KIMI_CODING_CLI_HEADERS` | _(unset = off)_ | Only for `kimi-coding-oauth`. `1`/`true` adds a minimal client identity (`User-Agent: kimi-code-cli/<version>`, `X-Msh-Platform`, `X-Msh-Version`) to Kimi Code requests, in case the endpoint starts rejecting requests without it. Never sends device name, device model, OS version or device id. See [Kimi Code with OAuth](../guide/models#kimi-code-with-oauth-kimi-coding-oauth). |
| `AXIOM_PROJECT_DIR` | _(auto-detected)_ | Overrides the resolved repo root for `getDocsPath()`/`getReadmePath()`/`getAgentDocsPath()`. Only needed for unusual deployments where source files don't live next to the running code (e.g. read-only image overlays). |

## Compose-file convention

The default `docker-compose.yml` reads environment variables from `.env` in the **current working directory** (where you run `docker compose up`). The pattern looks like:

```yaml
environment:
  - ADMIN_PASSWORD=${ADMIN_PASSWORD:?ADMIN_PASSWORD must be set}
  - JWT_SECRET=${JWT_SECRET:?JWT_SECRET must be set}
  - ENCRYPTION_KEY=${ENCRYPTION_KEY:-}
```

- `${VAR:?message}` — required; Compose refuses to start if missing.
- `${VAR:-default}` — optional with a default (empty string in the example for `ENCRYPTION_KEY`, which means "fall back to the insecure dev key" — fine for trying things out, **not for production**).

## Example `.env`

```bash
# --- Required ---
ADMIN_PASSWORD=$(openssl rand -base64 24)
JWT_SECRET=$(openssl rand -hex 32)
ENCRYPTION_KEY=$(openssl rand -hex 32)

# --- Networking ---
HOST_PORT=3000

# --- Optional ---
TZ=Europe/Vienna
ADMIN_USERNAME=admin
GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxx
```

> The `$(openssl rand …)` syntax is shown for clarity — `.env` files are **not** evaluated by a shell. Run the commands first and paste the literal values into the file.
