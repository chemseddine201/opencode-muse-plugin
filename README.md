# opencode-muse-plugin

**English** | [العربية](#النسخة-العربية)

**OpenCode Muse plugin: use your personal Muse agent in OpenCode, the editor
and Antigravity via muse-cli — no Muse Code subscription or API key.**

```bash
npx opencode-muse-plugin install
```

Then restart OpenCode and pick **Muse Desktop** via `/models`, or run:

```bash
opencode run --model opencode-muse-plugin/muse-desktop "Explain this repo"
```

It works through the community
[`muse-cli`](https://github.com/nikships/muse-cli), which talks to your own
muse.ai account; usage counts against your personal Muse quota.
Also works in **Continue, Cline**, and any editor that supports a custom
OpenAI-compatible endpoint.

### How is this different from Muse Code plugins?

| | This plugin | Muse Code subscription plugins |
|---|---|---|
| Account | Your personal muse.ai agent | Muse Code subscription |
| Transport | Community `muse-cli` text send | Official Muse CLI / Meta API |
| Streaming | Buffered reply with progress heartbeats (since 0.9.0) | Native token streaming |
| Tool calls | Strict-JSON text envelope, editor executes | Native structured tool calls |
| Model catalog | Muse Desktop only (no discovery source yet) | Account catalog with variants |
| Editors | OpenCode, the editor, Antigravity, Continue, Cline | Mostly OpenCode |

> [!CAUTION]
> **Do not use versions up to 0.6.0 — use 0.10.0.** Previous versions
> contain a serious Antigravity bug: installing could enable Antigravity
> gateway mode and replace its default model, making your existing
> Antigravity models disappear. Version 0.7.0 fixed this (a default
> install never writes to Antigravity's config; gateway mode is explicit
> opt-in only) and automatically cleans up damage left by older
> versions. If you already hit the bug, install/update to 0.10.0, or run
> `npx opencode-muse-plugin restore-antigravity`, or recover manually:
> open `~/.gemini/config/config.json` (Windows:
> `C:\Users\<you>\.gemini\config\config.json`), remove the `"gateway"`
> section and this plugin's model from `models.list`, restore
> `defaultModelId`, or restore the timestamped `.bak-*` backup next to
> that file.

> **Unofficial.** This is a community project by
> [chemseddine201](https://github.com/chemseddine201). It is not affiliated
> with or endorsed by Meta, OpenCode, Microsoft, or Google. It relies on
> muse.ai's internal gateway via `muse-cli`, which can change or break
> at any time.

## Unreleased (branch: turn-completion fix + optional PC-agent)

- **Turn-completion fix**: if your Muse writes an intermediate message
  while subagents keep working in the background, the editor turn no
  longer closes on that first message and orphans the final report in
  the side chat. The plugin now collects every assistant reply in the
  turn (including push-classified final reports), extends its quiet
  deadline on watch activity events, and only closes after
  `subagents.status` reads empty plus a short final quiet — event-driven,
  no polling loops. Normal turns with no subagents gain no latency.
  Opt out with `OPENCODE_MUSE_PLUGIN_TURN_COLLECT=off`.
- **Optional PC-agent server** (opt-in, see below): let your Muse run
  commands on your own computer over your private network.

## Quick install

One command installs and links everything (OpenCode, the editor, Continue,
editor snippets, local proxy token). Antigravity is **not** touched by
default (see the warning above):

```bash
npx opencode-muse-plugin install
```

Update to the newest version and re-link every editor (if already
current, it just refreshes the editor links):

```bash
npx opencode-muse-plugin update
```

`install` and `serve` also print a non-blocking notice when a newer
version exists on npm; nothing is ever downloaded without the explicit
`update` command.

| Editor | Auto-link on install/update |
|---|---|
| OpenCode | Yes — plugin entry merged into `opencode.jsonc` (backup kept) |
| The editor | Yes, when the editor user directory is detected |
| Continue | Yes, when `~/.continue` exists |
| Antigravity | **No — explicit opt-in only.** `--extend-antigravity`: Muse Desktop **alongside** native models (unofficial, ToS risk). `--with-antigravity`: gateway **replace** (takes over ALL inference, disables Google models). A default install writes nothing there and cleans up damage left by versions ≤ 0.6.0 |
| Cline / Roo / Zoo | No — manual snippet only (settings live in the extension UI / secret storage) |

Per-editor capability and naming convention: `--extend-<editor>` adds
Muse Desktop **alongside** the editor's existing models (touching
neither them nor the default); `--with-<editor>` is a replace-mode
integration, used only where extend is impossible, always explicit
opt-in with a warning. Editors that natively support adding a model
alongside already extend by default, so they need no flag.

| Editor | Mode | Flag |
|---|---|---|
| OpenCode | extend (default) | — |
| The editor | extend (default, when detected) | — |
| Continue | extend (default, when detected) | — |
| Antigravity | extend (opt-in, unofficial) | `--extend-antigravity` |
| Antigravity | replace / gateway (opt-in) | `--with-antigravity` |
| Cline / Roo / Zoo | snippet-only | — |


Alternative, OpenCode-native (registers the plugin with OpenCode only;
run the installer above as well if you want the editor links and proxy):

```bash
opencode plugin add opencode-muse-plugin
```

> No global install needed: every command in this README works via
> `npx`. If you prefer the bare `opencode-muse-plugin` command, install
> globally instead: `npm install -g github:chemseddine201/opencode-muse-plugin`.

The `npx opencode-muse-plugin install` command:

1. Checks for `muse-cli`. If it's missing, it prints the install command
   for your OS and **only runs it if you add `--yes`** (it is a remote
   script — review it first at https://github.com/nikships/muse-cli).
2. Checks `muse-cli status` and tells you how to log in if needed.
3. Copies the plugin into your OpenCode config directory and merges it
   into `~/.config/opencode/opencode.jsonc` (existing config and comments
   are preserved; a timestamped backup is written first).
4. Generates a local proxy token (stored in
   `~/.config/opencode-muse-plugin/token`, mode `0600`) and writes
   ready-to-paste editor snippets next to it.
5. Auto-links **the editor** (native Copilot Chat "Custom Endpoint") and
   **Continue** when they are detected on your machine (see the table
   above). **Antigravity is never written to by default** — only with
   the explicit `--with-antigravity` opt-in — and any gateway damage
   left by versions ≤ 0.6.0 is cleaned up automatically. Before
   modifying any existing config file, the installer writes a
   timestamped `.bak-*` backup next to it and prints the backup path.
6. Verifies with `opencode models` when OpenCode is on your PATH.

Preview everything without changing or running anything:

```bash
npx opencode-muse-plugin install --dry-run
```

### From git instead of npm

```bash
git clone https://github.com/chemseddine201/opencode-muse-plugin.git
cd opencode-muse-plugin
node bin/opencode-muse-plugin.js install
```

No dependencies and no build step — Node ≥ 18 is enough.

### Prerequisites

- **Node.js ≥ 18**
- **A muse.ai account** (your personal Muse), logged in in your browser.
- **muse-cli** (community tool). The installer can set it up with `--yes`,
  or install it yourself:
  - Windows (PowerShell): `irm https://raw.githubusercontent.com/nikships/muse-cli/main/install.ps1 | iex`
  - macOS/Linux: `curl -fsSL https://raw.githubusercontent.com/nikships/muse-cli/main/install.sh | bash`
  - Then log in: open https://muse.ai in your browser (Firefox works
    best for cookie export), then run:
    ```bash
    muse-cli auth export
    muse-cli status
    ```

> ⚠️ **Cookie warning.** `muse-cli` works by exporting your muse.ai
> browser cookies and storing them locally on your machine. Anyone with
> that cookie file can act as your Muse account. Never share it, never
> commit it, and only install `muse-cli` if you trust its source. This
> package itself never reads, prints, or transmits your cookies — auth
> stays entirely inside `muse-cli`.

## Using it in each editor

### OpenCode (auto-linked)

Restart OpenCode, then pick **Muse Desktop** via `/models`, or:

```bash
opencode run --model opencode-muse-plugin/muse-desktop "Explain this repo's structure"
```

Alternatives, if you prefer configuring by hand — OpenCode's `plugins`
array accepts npm package names and local directories
([docs](https://opencode.ai/docs/plugins)):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-muse-plugin"]        // npm package (once published)
  // or: "plugins": ["C:/Users/YOU/opencode-muse-plugin"]   // local folder
}
```

You can also run `opencode plugin add opencode-muse-plugin`.
OpenCode 1.x users: see `examples/opencode-v1.jsonc`.

### Model picker (discovery-based)

The picker shows exactly the models that can be **discovered from a real
source** — never an invented catalog. Today `muse-cli` exposes no
models/list command and no documented gateway metadata lists your personal
agent's available models, so the picker shows **only the default model**:

| Display name | Model id | Notes |
|---|---|---|
| **Muse Desktop** | `muse-desktop` | Default model |

This applies everywhere: `/models` in OpenCode
(`opencode-muse-plugin/muse-desktop`), the model lists written for the editor,
Continue and Antigravity, and the proxy's `GET /v1/models`.

When a real model list becomes available (a future `muse-cli` command or
gateway metadata), discovery in `src/models.js` (`discoverModels()`) will
return every discovered model and all pickers will show them automatically.

Until then, if you know model ids you want to pick from, add them manually:

```bash
OPENCODE_MUSE_PLUGIN_MODELS="muse-spark-1.3|Muse Spark 1.3,other-model" npx opencode-muse-plugin install
```

Each entry is `id` or `id|Display Name`, comma-separated. The default
**Muse Desktop** is always first.

> **Honest limitation:** `muse-cli` forwards only a text prompt to your
> personal muse.ai agent; there is no documented gateway parameter to
> force a specific underlying model. A selected model is sent as an
> explicit model-preference instruction inside that prompt. The gateway
> **may not honor the selection yet**, so routing to a named model is
> **not guaranteed**.

### The local proxy (for every other editor)

```bash
npx opencode-muse-plugin serve          # http://127.0.0.1:8787/v1
```

An OpenAI-compatible server on **127.0.0.1 only**, requiring
`Authorization: Bearer <token>` (the token generated at install). It
serves `GET /v1/models` and `POST /v1/chat/completions` (streaming SSE
included; replies are buffered because muse-cli returns complete turns).
Keep it running while you use the editors below, and never expose the
port publicly — anyone with the token can spend your Muse quota.

### The editor (auto-linked when detected)

The editor's native chat supports BYOK "Custom Endpoint" models configured
in `chatLanguageModels.json`
(the editor's model-provider docs).
The installer merges a **Muse Desktop** group into that file when your
editor user directory exists (Windows `%APPDATA%\Code\User`, macOS
`~/Library/Application Support/Code/User`, Linux `~/.config/Code/User`).
Restart the editor, start `serve`, and pick the model in the chat model
picker. Manual route: snippet in
`~/.config/opencode-muse-plugin/snippets/editor-chatLanguageModels.json`
or `examples/editor-chatLanguageModels.json`, or use
**Chat: Manage Language Models → Add Models → Custom Endpoint**
(Chat Completions) in the UI. Note: BYOK covers chat/agent, not inline
completions.

### Continue (auto-linked when detected)

If `~/.continue` exists, the installer appends the model to
`~/.continue/config.yaml` (`provider: openai`, `apiBase` pointing at the
proxy). Otherwise use the generated snippet
(`snippets/continue-config.yaml`).

### Antigravity (explicit opt-in only — never auto-linked)

Antigravity has a documented Enterprise Gateway mode
([Google docs](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/connect-enterprise-gateway)):
`~/.gemini/config/config.json` with `gateway.wireProtocol: "openai"`
routes inference to `POST /v1/chat/completions` on your gateway URL, and
plain `http://` is accepted for loopback addresses. **Gateway mode
takes over ALL Antigravity inference and disables Google
sign-in/models.** Because of that, a default install **never writes to
Antigravity's config, even when Antigravity is detected** — it only
generates a snippet and prints this warning. Writing there requires
your explicit opt-in:

```bash
npx opencode-muse-plugin install --with-antigravity
```

Even with the opt-in, your existing models are preserved exactly (same
entries, same order; this plugin's model is only appended), your
`models.defaultModelId` is never changed (and left unset if you had
none, so Antigravity keeps its own default), and a timestamped backup
is written next to `config.json` first, with its path printed. Then
start `serve`, fully restart Antigravity, and pick **Muse Desktop**.

#### Extend mode: Muse Desktop alongside native models (`--extend-antigravity`)

Since 0.8.0 there is a second, mutually exclusive opt-in that
**extends** instead of replacing: Muse Desktop appears in Antigravity's
model picker **next to your existing Google models**, which stay
untouched (same models, same order, same default, your Google sign-in
intact):

```bash
npx opencode-muse-plugin install --extend-antigravity
npx opencode-muse-plugin serve-extend   # keep running while Antigravity is open
```

How it works: the installer sets `jetski.cloudCodeUrl` in Antigravity
IDE's `settings.json` and hub env `CLOUD_CODE_URL` (timestamped backup
first, path printed; any previous values are remembered for restore)
to a local extend proxy
(`127.0.0.1:8788`). That proxy forwards Antigravity's Cloud Code
traffic to Google untouched — including your OAuth headers — except it
injects Muse Desktop into the model catalog response, and routes only
Muse Desktop generation requests to this plugin's local proxy
(`serve-extend` starts both). If the extend proxy is not running,
Antigravity cannot reach Cloud Code at all: start `serve-extend`, or
undo with `restore-antigravity` (below), which also removes/restores
the `jetski.cloudCodeUrl` setting and `CLOUD_CODE_URL` env.


`serve-extend` prints safe request logs only
(method/path/status/upstream/native count/injected yes-or-no/error class,
catalog-structure counts, and post-injection diagnostics; never tokens,
query strings, bodies, project IDs, or account identifiers). Since
0.8.8 the injection follows the live-verified antigravity-add-model
recipe: native models, `defaultAgentModelId`, `tieredModelIds` and role
lists stay **byte-identical**; only `agentModelSorts` gains
`muse-desktop-medium` (native per-level pattern), `groupedModels` gains
our own base-id group (no cloned `thinkingSuffix`), and our entries
(low/medium/high, distinct display names, one persisted placeholder slot
each, avoiding deprecated-model enums) carry explicit
`apiProvider`/`modelProvider`/`tokenizerType`/`supportedMimeTypes` with
`thinkingLevel` always written as the int32 value 1/2/3 (since 0.8.9,
whatever shape the cloned template used — Antigravity rejects the whole
catalog with `invalid value for int32 field thinkingLevel: "MEDIUM"`
if a string label is written; versions ≤ 0.8.6 wrote those strings). The installer also sets hub env `CLOUD_CODE_URL` beside
`jetski.cloudCodeUrl` (IDE ≥ 2.6), backing up any previous value;
`restore-antigravity` restores/removes both, only when they are still
ours. Catalog log lines carry the full `upstreamUrl` (detects a hub
bypassing the proxy via a hardcoded daily endpoint) plus
`thinkingLevelType` and `sortIdPattern`; generation lines carry
`requestedModel` and `route=ours|native`. Account setup
(`loadCodeAssist`) starts on production and can fail over to daily; the
catalog is daily-first unless a route was learned, and only that
read-only request fails over. Generation is sent exactly once, never
retried on another upstream, and Muse Desktop is injected only over a
non-empty native catalog with a safe placeholder — otherwise the
upstream response passes through and ours is **not** shown alone.
Troubleshooting: keep `serve-extend` open, fully restart Antigravity,
and read the `[antigravity-extend]` lines; if a catalog line says
`injected=yes` but Muse Desktop is missing from the picker, share that
whole line (counts only, no secrets). No catalog lines at all means the
hub bypassed the proxy — check `CLOUD_CODE_URL`/the setting and restart.

> **Warning — unofficial, account risk.** Extend mode intercepts
> Antigravity's internal Cloud Code API (`v1internal`) locally. It is
> not documented or supported by Google, Google's terms may not allow
> it, and **your Antigravity account could be suspended**. The protocol
> is reverse-engineered from public community documentation and can
> break with any Antigravity update; some builds may ignore
> `jetski.cloudCodeUrl`, in which case Muse Desktop simply will not
> appear. It has not been verified by us on a real Windows/Antigravity
> install. Use `--with-antigravity` (documented gateway, replace) or
> OpenCode/the editor if you do not accept this risk.


To undo a gateway write or extend mode — including damage left by versions ≤ 0.6.0,
which auto-linked Antigravity on detection (fixed in 0.7.0; a normal
install/update also cleans it up automatically):

```bash
npx opencode-muse-plugin restore-antigravity
```

This removes only this plugin's extend setting
(`jetski.cloudCodeUrl`, restoring any previous value) and its gateway
section and model entries from
`~/.gemini/config/config.json` (Windows:
`C:\Users\<you>\.gemini\config\config.json`), restores
`defaultModelId` from the timestamped backup next to it when available
(otherwise removes the forced default so Antigravity falls back to its
own), and leaves your other models and settings untouched. Manual
recovery is the same edits by hand, or restoring that `.bak-*` backup.

### Cline / Roo Code / ZooCode (manual — UI-only settings)

These extensions support an "OpenAI Compatible" provider, but their
settings (including the API key) live in the extension UI / the editor
secret storage, not in a mergeable config file. With `serve` running:
open the extension settings → API Provider **OpenAI Compatible** →
Base URL `http://127.0.0.1:8787/v1` → API Key = your local proxy token
→ Model ID `muse-desktop`. Step-by-step file:
`snippets/cline-roo-manual.md`.

### Anything else OpenAI-compatible

Base URL `http://127.0.0.1:8787/v1`, API key = local proxy token,
model `muse-desktop`.

## How it works

```text
OpenCode ──plugin──┐
                   ├─► serialize conversation + tool schemas into one prompt
The editor / Continue ├─► local proxy (127.0.0.1, bearer token)
Antigravity / Cline┘        │
                            ▼
                   muse-cli send "<prompt>" --thread <side-chat> --wait N
                            │
                            ▼
                   muse.ai gateway → YOUR personal Muse (remote)
                            │
                   reply text or strict-JSON tool calls
                            ▼
                   editor executes approved tool calls locally
```

- A dedicated muse.ai **side chat** is created per process, so editor
  prompts don't pollute your main chat.
- **Tool calls** use a strict JSON envelope, validated against the tool
  names the editor offered. Invalid/unknown calls degrade to plain text;
  nothing is executed locally without the editor's own permission flow.
  Your Muse runs remotely and cannot touch your local files directly.
- Long prompts are chunked (Windows command-line limits; `muse-cli send`
  is argument-only).
- **No token streaming**: replies are buffered — latency equals one full
  remote agent turn. Since 0.9.0 the connection is held open with
  progress heartbeats on every leg (OpenCode reasoning progress, proxy
  and Antigravity SSE keep-alives), so long subagent turns are not
  killed by idle/header timeouts before the reply lands. Attachments/images are rejected with a clear error
  before sending, never silently omitted.

### Performance (delta context)

The dedicated side-chat thread already retains every earlier turn, so
since v0.6.0 the plugin does **not** resend the full conversation each
turn. It fingerprints the previous prompt's messages (SHA-256 per
message); when they are an exact prefix of the new prompt, only the new
messages/tool results are sent, and tool schemas are resent only when
they change (otherwise just the tool names). Nothing is trimmed or
dropped — the old context stays in the thread. On any doubt (changed,
compacted, reordered, identical or shorter history, new session) it
falls back to the full snapshot exactly as before, and delta state is
committed only after a successful reply. This keeps prompt size — and
therefore latency and quota use — roughly flat as a session grows,
instead of growing with the whole history every turn. Replies are still
buffered (no token streaming). Disable with
`OPENCODE_MUSE_PLUGIN_DELTA=off` to restore full-history resend.

## Optional PC-agent server (opt-in)

**What it is for.** If you choose to run it, this small server lets
your Muse — or any tool you give its token to — execute commands on
your own computer over your private network: DevTools/browser work,
inspecting files and logs, running your project's tests, the same way
the authors use it on their own machine. **What you gain** is a Muse
that can act on your real machine and report back, instead of only
answering in chat. **It is never mandatory**: install never starts it, and
`serve`/`serve-extend` start it only with the explicit
`--computer-use` flag below. The plugin works fully without it.
Only run it if you want that access.

**One command for everything** — no second tool to run: add
`--computer-use` to the serve command you already keep open, and the
pc-agent runs in the same process (automatic host/port, same token,
same visible logging; one **Ctrl+C** stops everything):

```bash
npx opencode-muse-plugin serve-extend --computer-use
# or, without Antigravity extend:
npx opencode-muse-plugin serve --computer-use
```

(`--use-computer` is an alias. Override the automatic address only
if needed: `--computer-use-host <private-ip>` /
`--computer-use-port <n>`.) Without the flag, `serve` and
`serve-extend` behave exactly as before and start no command server.

It lives in the independent top-level **`server/` folder**: download
that folder on its own, put it anywhere on your machine, and run it
standalone with Node ≥ 18 (zero dependencies, nothing to install):

```bash
node index.js            # inside the downloaded server/ folder
# or, from a repository checkout:
node server/index.js
# or via the plugin (identical code, identical token file):
npx opencode-muse-plugin pc-agent
```

Full standalone guide: [`server/README.md`](server/README.md)
(Arabic: [`server/README.ar.md`](server/README.ar.md)).

**Host and port are automatic — specify nothing.** It binds your
Tailscale address when one exists, else `127.0.0.1`, on port `8790`
(or the next free one) and prints exactly where it listens; give
that address to your Muse. Only to force a specific address (e.g.
a LAN IP) override explicitly — an explicit `--port` is exact:

```bash
npx opencode-muse-plugin pc-agent --host <your-lan-ip> --port 8790
```

On first run a per-install token (32 random bytes) is generated and
stored mode `0600` in `~/.config/opencode-muse-plugin/pc-agent-token`;
only its fingerprint is printed. **You never hand the token to your
Muse**: pairing is automatic (below). Manual clients send it as
the `x-token` header:

```bash
curl -H "x-token: <token>" http://<host>:8790/ping
curl -H "x-token: <token>" -H "Content-Type: application/json" \
  -d '{"cmd":"echo hello"}' http://<host>:8790/exec
```

Endpoints: `GET /ping`, `POST /exec` (`{"cmd": "...", "timeoutMs": 120000}`;
PowerShell on Windows, `/bin/sh` elsewhere), `POST /read`
(`{"path": "/absolute/path"}` → UTF-8 content, 1 MiB cap), `POST /rotate` (returns a
new token over the authenticated channel; the old one dies instantly).
Stop it with **Ctrl+C**. Rotate any time with `--rotate-token` on
startup or `POST /rotate`.

**Automatic pairing — the assistant pulls it itself.** On startup
the server writes `~/.config/opencode-muse-plugin/pc-agent-pairing.json`
(mode `0600`): host, port, endpoint, and the token file's **path**
only — never the token value — and removes it on shutdown. The
model prompt is told the endpoint and helper automatically
(endpoint + paths only). The assistant calls the local helper,
which reads pairing + token files on this machine and makes the
authenticated request; the model never sees or handles the raw
token:

Token handling is automatic and self-healing — never copy it anywhere. The token/pairing paths are per-user config-dir paths, independent of the folder you start from; a legacy `.pc-agent-token` is reused, never silently rotated. If the token file changes while the server runs, the server adopts the file on the next request, and the helper re-reads pairing + token and retries once on a 403 — so a restart/rotation never needs you to hand over a token. A pairing pointing at a dead server is reported as stale. A legacy `.pc-agent-token` in an ancestor folder of the plugin is also found; an older client presenting that legacy token is adopted automatically instead of 403, and rotation keeps legacy files in sync.

```bash
npx opencode-muse-plugin computer-use status   # fixed token path + fingerprint only
npx opencode-muse-plugin computer-use ping
npx opencode-muse-plugin computer-use exec "<command>"
npx opencode-muse-plugin computer-use read "<path>"
```

Disable prompt injection with
`OPENCODE_MUSE_PLUGIN_COMPUTER_USE=off`.

**Security model and risks, honestly.** The token is full remote code
execution as your OS user: anyone who has it and can reach the port
owns your machine. Therefore the server refuses `0.0.0.0`, public
IPs, and arbitrary hostnames — loopback, private LAN, and Tailscale
(CGNAT) addresses only. Never port-forward it; private network/VPN
only. Token comparison is timing-safe, auth failures are
rate-limited, body/output/timeout/concurrency are capped, there are
no CORS headers, and **every command is logged visibly in the server
terminal** so you always see what ran. If the token may have leaked,
rotate it and restart. If you do not need machine access, do not run
it at all — that is the safest option.

## Muse Panel extension (0.6.1, unreleased)

Antigravity-style progress surface for Muse Desktop: a sidebar
webview (`panel-extension/`) renders each turn as an
Antigravity-style timeline: user message, "Worked for Xs"
collapses with expandable action rows and clickable files,
comments between segments, "Started <worker>" entries, final
report. The plugin's existing
event-driven progress stream (watch + history detail, no polling)
is tapped in `sendToMuse`, mapped to typed/statused rows
(`src/panel-events.js`) and appended to
`~/.config/opencode-muse-plugin/panel-events.ndjson`
(`src/panel-bus.js`); the extension watches that file and updates
rows in place. Disable with `OPENCODE_MUSE_PLUGIN_PANEL=off`.
Install automatically (no manual copy):

```bash
npx opencode-muse-plugin install-panel
```

then restart the editor (Antigravity IDE). The command installs
through each editor's own command-line tool and then checks that
the editor lists the panel; if the tool is missing or fails, it
prints the one command to run and copies nothing. The panel only
renders progress; the plugin server runs separately, outside
the extension, and the panel never starts or stops it. Inside
Antigravity's own chat the markdown checklist remains the fallback.

The panel shows every subagent as its own "Started <name>" entry
(who it is, its task, its message) with its steps nested under
it, and a subagent spawned by a subagent nested under its parent.
Each action lists its specifics (tool, every file, command,
query, URL, task) and its full message. Explicit limit: a
subagent's own tool calls, opened files and command logs do not
reach the plugin from Muse today, so they are not shown or
invented; the panel says so inside the worker's collapse.

## Doctor

Read-only health checks (Node, muse-cli presence/version/login, OpenCode,
discovered models, Antigravity mode) with timings and exact fix commands.
Changes nothing, prints no credentials:

```bash
npx opencode-muse-plugin doctor
```

`doctor --subagents-shape` prints only the redacted shape (keys,
types, lengths — no values) of the raw `subagents.list`/`status`
routes; run it while a subagent turn runs to help wire worker
names/status precisely:

```bash
npx opencode-muse-plugin doctor --subagents-shape
```

## Compatibility

- Node.js ≥ 18 (developed/tested on Node 24; zero dependencies).
- OpenCode V2 plugin registration (`LanguageModelV3` via the AI SDK hook);
  OpenCode 1.x via `examples/opencode-v1.jsonc`.
- Windows, macOS, Linux. Antigravity extend targets the Antigravity IDE (`jetski.cloudCodeUrl` + hub env `CLOUD_CODE_URL`).

## Limitations (honest)

- **Buffered streaming**: `muse-cli send` returns the complete reply;
  there is no token-by-token streaming. Real progress events (0.9.2: event-driven watch subscription + subagent status changes, no polling; visible text in Antigravity, reasoning deltas in OpenCode) plus heartbeats
  keep the editor connection open until the final reply, including
  while subagents run. On this branch the turn also stays open past an
  intermediate message until subagents finish and the final report
  is collected (quiet deadline + `subagents.status` guard); if the
  status shape is unrecognized, a longer quiet fallback applies and
  the absolute turn timeout still ends the turn with what was collected. Progress is layered with fallback: rich
  structured presentation detail (e.g. browser-task state/site) when
  present, else our own history-based standard progress lines, else
  heartbeat ticks — a changed structure degrades the detail, never
  the reply. There is no clickable subagent sidebar: the plugin is a
  model provider, and Antigravity/OpenCode only render clickable
  entries for tool calls they execute themselves, so progress is
  shown as thought/reasoning lines instead of fake tool calls.
- **Text-envelope tool calls**: tools are serialized into the prompt and
  the reply must be a strict-JSON envelope; invalid calls degrade to text.
- **No attachments**: images/files are rejected with a clear error before
  anything is sent — never silently omitted.
- **One discovered model**: muse-cli exposes no model catalog, so only
  Muse Desktop shows; context/output numbers are conservative local
  caps, not discovered limits, and no reasoning variants are advertised
  because no real effort control exists.
- **Model selection is a preference**: the selected id is sent as an
  explicit instruction; gateway routing to it is not guaranteed.

## Configuration (environment variables)

(Legacy `CHEMSEDDINE201_*` names from the previous package name still work as fallbacks.)

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_MUSE_PLUGIN_MUSE_CLI` | `muse-cli` | Path/name of the muse-cli binary |
| `OPENCODE_MUSE_PLUGIN_TIMEOUT_SECONDS` | `1800` | Per-turn timeout (long subagent turns included) |
| `OPENCODE_MUSE_PLUGIN_HEARTBEAT_SECONDS` | `15` | Streaming progress heartbeat interval; `0` disables |
| `OPENCODE_MUSE_PLUGIN_PROGRESS` | on | `off` = no event-driven progress (heartbeat only) |
| `OPENCODE_MUSE_PLUGIN_TURN_COLLECT` | on | `off` = old first-reply-only behavior (final report can be orphaned) |
| `OPENCODE_MUSE_PLUGIN_TURN_QUIET_SECONDS` | `10` | Quiet after last activity before turn-completion checks |
| `OPENCODE_MUSE_PLUGIN_TURN_UNKNOWN_QUIET_SECONDS` | `120` | Quiet required when subagents.status shape is unknown and background work was seen |
| `OPENCODE_MUSE_PLUGIN_CHUNK_CHARS` | `10000` | Max chars per `muse-cli send` chunk |
| `OPENCODE_MUSE_PLUGIN_THREAD_ID` | — | Reuse a specific muse.ai side-chat id |
| `OPENCODE_MUSE_PLUGIN_USE_MAIN_CHAT` | — | `1` = use main chat (pollutes it) |
| `OPENCODE_MUSE_PLUGIN_TOOL_CALLS` | on | `off` = text/unified-diff patch-only mode |
| `OPENCODE_MUSE_PLUGIN_DELTA` | on | `off` = resend full history + tool schemas every turn (see Performance) |
| `OPENCODE_MUSE_PLUGIN_PORT` | `8787` | Local proxy port |
| `OPENCODE_MUSE_PLUGIN_EXTEND_PORT` | `8788` | Antigravity extend proxy port |
| `OPENCODE_MUSE_PLUGIN_TOKEN` | token file | Override the proxy bearer token |
| `OPENCODE_MUSE_PLUGIN_DEBUG_LOG` | — | Append raw model replies + parse result to this file (diagnosis) |
| `OPENCODE_MUSE_PLUGIN_MODELS` | — | Extra picker models, comma-separated `id` or `id\|Display Name` (see Model picker) |

Legacy `ROMANOV_*` names from the pre-public prototype still work as a
fallback.

Installer/update flags: `--dry-run`, `--yes`, `--config <path>`,
`--plugin-entry <value>`, `--port <n>`,
`--editors opencode,editor,continue` (adding `antigravity` there is an
explicit opt-in to writing its gateway config), `--with-antigravity`
(Antigravity gateway replace opt-in), `--extend-antigravity`
(Antigravity extend opt-in, unofficial — see above; mutually exclusive
with `--with-antigravity`), `--extend-port <n>`, `--no-antigravity`
(the default; only overrides an explicit editors list). `update`
forwards these flags to
the fresh install. Run `npx opencode-muse-plugin --help` for details.

## Uninstall

Remove the plugin entry from `~/.config/opencode/opencode.jsonc`, delete
`~/.config/opencode/opencode-muse-plugin/` and
`~/.config/opencode-muse-plugin/` (token + snippets), remove the
**Muse Desktop** group from the editor's `chatLanguageModels.json` and the
model from `~/.continue/config.yaml`. If you ever opted in to
Antigravity gateway or extend mode, run
`npx opencode-muse-plugin restore-antigravity` to remove this plugin's
gateway/model entries from `~/.gemini/config/config.json` and its
`jetski.cloudCodeUrl` extend setting from Antigravity IDE
`settings.json`. Timestamped
`.bak-*` backups of every edited file are kept next to the originals,
and the installer prints each backup path before modifying a file.

## Development

```bash
npm test        # unit + installer + proxy tests (fake muse-cli, no network)
npm run check   # node --check on all sources
```

## License

MIT © chemseddine201

---

<div dir="rtl" lang="ar">

# النسخة العربية

> [!CAUTION]
> **لا تستخدم الإصدارات حتى 0.6.0 — استخدم الإصدار 0.10.0.** تحتوي
> الإصدارات السابقة على خطأ خطير خاص بـ Antigravity: فقد يؤدي التثبيت
> إلى تفعيل وضع البوابة (Gateway) في Antigravity واستبدال النموذج
> الافتراضي، فتختفي نماذج Antigravity الموجودة لديك. ويصلح الإصدار
> 0.7.0 هذا الخطأ (إذ لا يكتب التثبيت الافتراضي في إعدادات Antigravity
> أبدًا، ولا يُفعَّل وضع البوابة إلا باختيار صريح منك)، كما ينظّف
> تلقائيًا الضرر الذي تركته الإصدارات السابقة. وإذا كنت قد واجهت هذا
> الخطأ أصلًا، فثبّت الإصدار 0.10.0 أو حدّث إليه، أو نفّذ الأمر
> `npx opencode-muse-plugin restore-antigravity`، أو استرد يدويًا:
> افتح ملف `~/.gemini/config/config.json` (في Windows:
> `C:\Users\<you>\.gemini\config\config.json`)، واحذف قسم `"gateway"`
> ونموذج هذه الإضافة من `models.list`، واستعد قيمة `defaultModelId`،
> أو استعد النسخة الاحتياطية المؤرخة بصيغة `.bak-*` الموجودة إلى جوار
> ذلك الملف.

استخدم **وكيلك الشخصي على [muse.ai](https://muse.ai)** بوصفه نموذجًا
للبرمجة — **Muse Desktop** — داخل **OpenCode والمحرر وAntigravity
وContinue وCline**، وفي أي محرر يدعم نقطة نهاية مخصصة متوافقة مع واجهة
OpenAI.

يعمل هذا المشروع عبر أداة المجتمع
[`muse-cli`](https://github.com/nikships/muse-cli)، التي تتواصل مع حساب
Muse الخاص بك. لا يلزم اشتراك في Muse Code ولا مفتاح واجهة برمجة
(API)، ويُحتسب الاستخدام من حصة Muse الشخصية الخاصة بك.

> **مشروع غير رسمي.** هذا مشروع مجتمعي من إعداد
> [chemseddine201](https://github.com/chemseddine201)، وهو غير تابع لشركات
> Meta أو OpenCode أو Microsoft أو Google وغير معتمد منها. يعتمد المشروع
> على البوابة الداخلية لموقع muse.ai عبر أداة `muse-cli`، وقد تتغير هذه
> البوابة أو تتوقف عن العمل في أي وقت.

## التثبيت السريع

أمر واحد يثبّت كل شيء ويربطه (OpenCode والمحرر وContinue ومقتطفات
المحررات ورمز الوكيل المحلي)، دون تثبيت عام. ولا يُمسّ Antigravity
افتراضيًا (انظر التحذير أعلاه):

<div dir="ltr">

```bash
npx opencode-muse-plugin install
```

</div>

وللتحديث إلى أحدث إصدار وإعادة ربط جميع المحررات (وإن كان الإصدار
الحالي هو الأحدث، يكتفي بتجديد روابط المحررات):

<div dir="ltr">

```bash
npx opencode-muse-plugin update
```

</div>

لفحص الصحة دون تغيير أي شيء (Node وmuse-cli وتسجيل الدخول وOpenCode
ووضع Antigravity) مع أوامر إصلاح دقيقة:

<div dir="ltr">

```bash
npx opencode-muse-plugin doctor
```

</div>

كما يطبع أمرا `install` و`serve` إشعارًا غير مُعطِّل عند توفر إصدار
أحدث على npm، ولا يُنزَّل أي شيء أبدًا دون أمر `update` الصريح.

<div dir="ltr">

| Editor | Auto-link on install/update |
|---|---|
| OpenCode | Yes — plugin entry merged into `opencode.jsonc` (backup kept) |
| The editor | Yes, when the editor user directory is detected |
| Continue | Yes, when `~/.continue` exists |
| Antigravity | **No — explicit opt-in only.** `--extend-antigravity`: Muse Desktop **alongside** native models (unofficial, ToS risk). `--with-antigravity`: gateway **replace** (takes over ALL inference, disables Google models). A default install writes nothing there and cleans up damage left by versions ≤ 0.6.0 |
| Cline / Roo / Zoo | No — manual snippet only (settings live in the extension UI / secret storage) |

</div>

قدرات كل محرر واصطلاح التسمية: الخيار `--extend-<editor>` يضيف نموذج
Muse Desktop **إلى جوار** نماذج المحرر الموجودة دون مساس بها أو
بالنموذج الافتراضي، أما الخيار `--with-<editor>` فهو تكامل بوضع
الاستبدال، ولا يُستخدم إلا حيث يستحيل التمديد، ودائمًا باختيار صريح
مع تحذير واضح. والمحررات التي تدعم أصلًا إضافة نموذج إلى جوار نماذجها
تُمدَّد افتراضيًا، فلا تحتاج إلى أي خيار.

<div dir="ltr">

| Editor | Mode | Flag |
|---|---|---|
| OpenCode | extend (default) | — |
| The editor | extend (default, when detected) | — |
| Continue | extend (default, when detected) | — |
| Antigravity | extend (opt-in, unofficial) | `--extend-antigravity` |
| Antigravity | replace / gateway (opt-in) | `--with-antigravity` |
| Cline / Roo / Zoo | snippet-only | — |

</div>


وبديلًا من ذلك، بالطريقة الأصلية في OpenCode (يسجّل الإضافة في OpenCode
فقط؛ وشغّل المثبّت أعلاه أيضًا إن أردت روابط المحررات والوكيل المحلي):

<div dir="ltr">

```bash
opencode plugin add opencode-muse-plugin
```

</div>

> لا حاجة إلى تثبيت عام؛ فجميع الأوامر تعمل عبر `npx`. وإذا أردت استعمال
> الأمر وحده دون `npx`، ثبّت الحزمة تثبيتًا عامًا أولًا:
> `npm install -g github:chemseddine201/opencode-muse-plugin`.

يقوم أمر `npx opencode-muse-plugin install` بما يأتي:

1. يتحقق من وجود أداة `muse-cli`. فإذا لم تكن مثبتة، يعرض أمر التثبيت
   المناسب لنظام التشغيل لديك، و**لا ينفّذه إلا إذا أضفت الخيار `--yes`**
   (لأنه برنامج نصي يُنزَّل من الإنترنت، فراجعه أولًا على
   https://github.com/nikships/muse-cli).
2. يتحقق من حالة تسجيل الدخول عبر الأمر `muse-cli status`، ويرشدك إلى
   طريقة تسجيل الدخول عند الحاجة.
3. ينسخ الإضافة إلى مجلد إعدادات OpenCode ويدمجها في ملف
   `~/.config/opencode/opencode.jsonc` (مع الحفاظ على الإعدادات والتعليقات
   الموجودة، وإنشاء نسخة احتياطية مؤرخة قبل التعديل).
4. يولّد رمزًا (token) للوكيل المحلي ويحفظه في
   `~/.config/opencode-muse-plugin/token` بصلاحيات `0600`، ويكتب إلى
   جواره مقتطفات إعداد جاهزة للنسخ خاصة بالمحررات.
5. يربط تلقائيًا المحرر (عبر ميزة «Custom Endpoint» الأصلية في
   Copilot Chat) وأداة **Continue** عند اكتشافهما على جهازك (انظر
   الجدول أعلاه). **ولا يُكتب في إعدادات Antigravity افتراضيًا أبدًا**،
   بل باختيارك الصريح عبر الخيار `--with-antigravity` فقط، كما يُنظَّف
   تلقائيًا أي ضرر تركته الإصدارات حتى 0.6.0 في وضع البوابة. وقبل
   تعديل أي ملف إعدادات موجود، يكتب برنامج التثبيت نسخة احتياطية
   مؤرخة بصيغة `.bak-*` إلى جواره ويطبع مسارها.
6. يتحقق من نجاح التثبيت عبر الأمر `opencode models` إذا كان OpenCode
   متاحًا في مسار النظام (PATH).

لمعاينة جميع الخطوات دون تغيير أي شيء أو تنفيذ أي أمر:

<div dir="ltr">

```bash
npx opencode-muse-plugin install --dry-run
```

</div>

### التثبيت من Git بدلًا من npm

<div dir="ltr">

```bash
git clone https://github.com/chemseddine201/opencode-muse-plugin.git
cd opencode-muse-plugin
node bin/opencode-muse-plugin.js install
```

</div>

لا توجد تبعيات ولا خطوة بناء؛ يكفي وجود Node بالإصدار 18 أو أحدث.

### المتطلبات الأساسية

- **Node.js بالإصدار 18 أو أحدث**
- **حساب على muse.ai** (وكيل Muse الشخصي الخاص بك)، مسجَّل الدخول في
  متصفحك.
- **أداة muse-cli** (أداة مجتمعية). يمكن لبرنامج التثبيت إعدادها عند
  استخدام الخيار `--yes`، أو يمكنك تثبيتها بنفسك:
  - نظام Windows (PowerShell): `irm https://raw.githubusercontent.com/nikships/muse-cli/main/install.ps1 | iex`
  - نظاما macOS وLinux: `curl -fsSL https://raw.githubusercontent.com/nikships/muse-cli/main/install.sh | bash`
  - ثم سجّل الدخول: افتح https://muse.ai في متصفحك (يعمل متصفح
    Firefox على نحو أفضل لتصدير ملفات تعريف الارتباط)، ثم نفّذ:

<div dir="ltr">

```bash
muse-cli auth export
muse-cli status
```

</div>

> ⚠️ **تحذير بشأن ملفات تعريف الارتباط.** تعمل أداة `muse-cli` عن طريق
> تصدير ملفات تعريف الارتباط الخاصة بموقع muse.ai من متصفحك وتخزينها
> محليًا على جهازك. يستطيع أي شخص يمتلك ملف تعريف الارتباط هذا التصرف
> بوصفه حساب Muse الخاص بك. لا تشاركه أبدًا، ولا ترفعه أبدًا إلى أي
> مستودع، ولا تثبّت أداة `muse-cli` إلا إذا كنت تثق بمصدرها. أما هذه
> الحزمة نفسها فلا تقرأ ملفات تعريف الارتباط الخاصة بك ولا تعرضها ولا
> ترسلها أبدًا؛ إذ تبقى المصادقة بالكامل داخل أداة `muse-cli`.

## الاستخدام في كل محرر

### OpenCode (يُربط تلقائيًا)

أعد تشغيل OpenCode، ثم اختر **Muse Desktop** عبر الأمر `/models`، أو:

<div dir="ltr">

```bash
opencode run --model opencode-muse-plugin/muse-desktop "Explain this repo's structure"
```

</div>

وإذا فضّلت الإعداد اليدوي، فإن مصفوفة `plugins` في OpenCode تقبل أسماء
حزم npm والمجلدات المحلية
([الوثائق](https://opencode.ai/docs/plugins)):

<div dir="ltr">

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-muse-plugin"]        // npm package (once published)
  // or: "plugins": ["C:/Users/YOU/opencode-muse-plugin"]   // local folder
}
```

</div>

يمكنك أيضًا تنفيذ الأمر
`opencode plugin add opencode-muse-plugin`.
أما مستخدمو OpenCode بالإصدار 1.x، فليراجعوا ملف
`examples/opencode-v1.jsonc`.

### منتقي النماذج (قائم على الاكتشاف)

يعرض المنتقي النماذج التي يمكن **اكتشافها من مصدر حقيقي** فحسب، ولا
يخترع قائمة من عنده أبدًا. واليوم لا يوفّر `muse-cli` أي أمر لعرض
النماذج، ولا توجد بيانات وصفية موثّقة في البوابة تسرد النماذج المتاحة
لوكيلك الشخصي، لذلك يعرض المنتقي **النموذج الافتراضي فقط**:

<div dir="ltr">

| Display name | Model id | Notes |
|---|---|---|
| **Muse Desktop** | `muse-desktop` | Default model |

</div>

ويسري هذا في كل مكان: الأمر `/models` في OpenCode
(`opencode-muse-plugin/muse-desktop`)، وقوائم النماذج المكتوبة للمحرر
وContinue وAntigravity، ومسار `GET /v1/models` في الوكيل المحلي.

ومتى توفّرت قائمة نماذج حقيقية (أمر مستقبلي في `muse-cli` أو بيانات
وصفية من البوابة)، ستعيد دالة الاكتشاف في `src/models.js`
(`discoverModels()`) كل نموذج مكتشف، وستعرضه جميع المنتقيات تلقائيًا.

وإلى ذلك الحين، إن كنت تعرف معرّفات نماذج تريد الاختيار منها، أضفها
يدويًا:

<div dir="ltr">

```bash
OPENCODE_MUSE_PLUGIN_MODELS="muse-spark-1.3|Muse Spark 1.3,other-model" npx opencode-muse-plugin install
```

</div>

كل مدخل هو `id` أو `id|Display Name`، وتفصل بينها فواصل. ويبقى
**Muse Desktop** الافتراضي أولًا دائمًا.

> **قيد صريح:** لا يمرّر `muse-cli` سوى نصّ الموجّه إلى وكيلك الشخصي على
> muse.ai، ولا يوجد معامل موثّق في البوابة لفرض نموذج أساسي بعينه.
> لذلك يُرسَل النموذج المختار بوصفه تعليمة تفضيل صريحة داخل ذلك
> الموجّه. وقد **لا تحترم البوابة هذا الاختيار بعد**، فالتوجيه إلى
> نموذج مسمّى **غير مضمون**.

### الوكيل المحلي (لبقية المحررات)

<div dir="ltr">

```bash
npx opencode-muse-plugin serve          # http://127.0.0.1:8787/v1
```

</div>

هذا خادم متوافق مع واجهة OpenAI يعمل على العنوان **127.0.0.1 فقط**،
ويتطلب ترويسة `Authorization: Bearer <token>` (الرمز المولَّد عند
التثبيت). يقدّم الخادم المسارين `GET /v1/models` و
`POST /v1/chat/completions` (بما في ذلك البث عبر SSE؛ وتكون الردود
مجمَّعة لأن أداة muse-cli تعيد جولات كاملة). أبقِ الخادم قيد التشغيل
أثناء استخدام المحررات الآتية، ولا تعرّض المنفذ للعامة أبدًا؛ إذ يستطيع
أي شخص يمتلك الرمز استهلاك حصة Muse الخاصة بك.

### المحرر (يُربط تلقائيًا عند اكتشافه)

تدعم الدردشة الأصلية في المحرر نماذج «Custom Endpoint» بنظام «أحضر
مفتاحك الخاص» (BYOK)، وتُضبط في ملف `chatLanguageModels.json`
([الوثائق](https://the editor's model-provider docs)).
يدمج برنامج التثبيت مجموعة **Muse Desktop** في هذا الملف عند وجود مجلد
مستخدم المحرر (في Windows:
`%APPDATA%\Code\User`، وفي macOS:
`~/Library/Application Support/Code/User`، وفي Linux:
`~/.config/Code/User`).
أعد تشغيل the editor، وشغّل أمر `serve`، ثم اختر النموذج من قائمة اختيار
نماذج الدردشة. أما الطريقة اليدوية فتتم عبر المقتطف الموجود في
`~/.config/opencode-muse-plugin/snippets/editor-chatLanguageModels.json`
أو في `examples/editor-chatLanguageModels.json`، أو عبر واجهة المستخدم:
**Chat: Manage Language Models → Add Models → Custom Endpoint**
(Chat Completions). ملاحظة: يغطي نظام BYOK الدردشة والوكيل، ولا يغطي
الإكمال المضمّن (inline completions).

### Continue (يُربط تلقائيًا عند اكتشافه)

إذا وُجد المجلد `~/.continue`، يضيف برنامج التثبيت النموذج إلى ملف
`~/.continue/config.yaml` (باستخدام `provider: openai` وتوجيه `apiBase`
إلى الوكيل المحلي). وإلا فاستخدم المقتطف المولَّد
(`snippets/continue-config.yaml`).

### Antigravity (باختيار صريح فقط — لا يُربط تلقائيًا أبدًا)

يوفر Antigravity وضع «Enterprise Gateway» موثقًا رسميًا
([وثائق Google](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/connect-enterprise-gateway)):
إذ يؤدي ضبط ملف `~/.gemini/config/config.json` بقيمة
`gateway.wireProtocol: "openai"` إلى توجيه الاستدلال إلى المسار
`POST /v1/chat/completions` على عنوان البوابة لديك، ويُقبل بروتوكول
`http://` الصريح للعناوين المحلية (loopback). **يسيطر وضع البوابة على
جميع عمليات الاستدلال في Antigravity ويعطّل تسجيل الدخول بحساب Google
ونماذجه.** ولذلك **لا يكتب التثبيت الافتراضي في إعدادات Antigravity
أبدًا، حتى عند اكتشافه**، بل يولّد مقتطفًا فقط ويطبع هذا التحذير.
ولا تتم الكتابة هناك إلا باختيارك الصريح:

<div dir="ltr">

```bash
npx opencode-muse-plugin install --with-antigravity
```

</div>

وحتى مع هذا الاختيار الصريح، تُحفَظ نماذجك الموجودة كما هي تمامًا
(الإدخالات نفسها وبالترتيب نفسه؛ ولا يُضاف نموذج هذه الإضافة إلا في
النهاية)، ولا تُغيَّر قيمة `models.defaultModelId` أبدًا (وتُترَك دون
ضبط إن لم تكن موجودة، ليحتفظ Antigravity بقيمته الافتراضية)، وتُكتب
أولًا نسخة احتياطية مؤرخة إلى جوار ملف `config.json` ويُطبع مسارها.
بعد ذلك شغّل أمر `serve`، وأعد تشغيل Antigravity بالكامل، ثم اختر
**Muse Desktop**.

#### وضع التمديد: Muse Desktop إلى جوار النماذج الأصلية (`--extend-antigravity`)

منذ الإصدار 0.8.0 يوجد اختيار صريح ثانٍ لا يجتمع مع الأول، وهو
**التمديد** بدل الاستبدال: يظهر نموذج Muse Desktop في منتقي نماذج
Antigravity **إلى جوار نماذج Google الموجودة لديك**، وتبقى تلك
النماذج دون أي مساس (النماذج نفسها، وبالترتيب نفسه، وبالنموذج
الافتراضي نفسه، مع بقاء تسجيل دخولك بحساب Google كما هو):

<div dir="ltr">

```bash
npx opencode-muse-plugin install --extend-antigravity
npx opencode-muse-plugin serve-extend   # keep running while Antigravity is open
```

</div>

آلية العمل: يضبط برنامج التثبيت قيمة `jetski.cloudCodeUrl` في ملف
`settings.json` الخاص بـ Antigravity IDE (بعد كتابة نسخة احتياطية
مؤرخة وطباعة مسارها، مع حفظ أي قيمة سابقة لاستعادتها عند التراجع)
لتوجيهها إلى وكيل تمديد محلي (`127.0.0.1:8788`). ويمرّر هذا الوكيل
حركة Cloud Code الخاصة بـ Antigravity إلى Google دون أي تعديل — بما
في ذلك ترويسات OAuth الخاصة بك — إلا أنه يُدخل نموذج Muse Desktop
في استجابة كتالوج النماذج، ويوجّه طلبات توليد Muse Desktop وحدها
إلى الوكيل المحلي لهذه الإضافة (ويشغّل أمر `serve-extend` الوكيلين
معًا). وإذا لم يكن وكيل التمديد قيد التشغيل، فلن يستطيع Antigravity
الوصول إلى Cloud Code أصلًا: شغّل أمر `serve-extend`، أو تراجع بالأمر
`restore-antigravity` (أدناه)، الذي يزيل أيضًا إعداد
`jetski.cloudCodeUrl` أو يستعيد قيمته السابقة.


منذ الإصدار 0.8.2 يطبع أمر `serve-extend` سجلات طلبات آمنة فقط
(الطريقة والمسار والحالة واسم المسار العلوي وعدد النماذج الأصلية وهل
تم الإدخال أم لا ونوع الخطأ؛ ولا يطبع أبدًا الرموز أو سلاسل الاستعلام
أو الأجسام أو معرّفات المشاريع أو معرّفات الحسابات). ومنذ الإصدار
0.8.3 تحمل أسطر سجل الكتالوج أيضًا أعداد بنية الكتالوج فقط (`sorts`
و`sortGroups` و`groupedModels` و`tieredModelIds` و`webSearchModelIds`)،
ويُستنسخ إدخال Muse Desktop المُدخَل من شكل إدخال أصلي في الكتالوج
(دون معلومات حصته) ويُضاف إلى كل قوائم العرض — كل مجموعات
`agentModelSorts` ومجموعته الخاصة في `groupedModels` وكل قوائم
`tieredModelIds` — لأن اختبارًا حقيقيًا على الإصدار 0.8.2 أظهر
`injected=yes` مع بقاء النماذج الأصلية ظاهرة وغياب Muse Desktop عن
قائمة الاختيار. ومنذ الإصدار 0.8.4 يستعمل خانة عنصر نائب لكل صنف جهد
(منخفض/متوسط/عالٍ، وهو النمط المجتمعي المثبت)، ويُضاف أيضًا كصنف داخل كل مجموعة
أصلية موجودة في `groupedModels` (بنية العائلات التي يعرضها منتقي
النماذج)، ويحتفظ بقدرة التفكير وحقولها المستنسخة، وينضم إلى أي قائمة
أخرى في المستوى الأعلى تحمل معرّفات أصلية، وتضيف أسطر سجل الكتالوج
تشخيصات آمنة (`placeholder` و`inSorts`/`inGrouped`/`inTiered`/
`inOtherLists` و`groupSizes` و`entryFields`) — لأن اختبارًا حقيقيًا على
الإصدار 0.8.3 أظهر النماذج الأصلية فقط رغم `injected=yes`. ومنذ الإصدار
0.8.5 تُعاد أيضًا كتابة أصناف التجميع بهوية العنصر النائب الأصلية (لا
بمعرّف النموذج فقط)، وتُوجَد المصفوفات الحاملة للإشارات داخل
`groupedModels` تكراريًا تحت أي اسم حقل، وتضيف أسطر سجل الكتالوج ملخصًا
آمنًا باسم `groupedFields` (أسماء الحقول وأنواعها وأعدادها فقط) — لأن
اختبارًا حقيقيًا على الإصدار 0.8.4 أظهر `inGrouped=no`. ومنذ الإصدار
0.8.6 توجد مدخلة `muse-desktop-medium` (بخانة عنصر نائب خاصة بها)
مطابقة لصيغة المعرّفات الأصلية لكل مستوى، وتُسمّى مجموعتنا في
`groupedModels` باسم Muse Desktop — لأن سجل 0.8.5 الحقيقي أظهر أن
قيم التجميع لا تحمل إشارات إلى النماذج، بل الاسم ومستويات التفكير
فقط، بمفتاح هو معرّف النموذج الأساسي. يبدأ إعداد
الحساب
(`loadCodeAssist`) على نقطة Cloud Code الإنتاجية ويمكن أن ينتقل عند
الفشل إلى النقطة اليومية؛ ويبدأ كتالوج النماذج من النقطة اليومية ما لم
يُتعلَّم مسار من إعداد الحساب، ولا ينتقل عند الفشل إلا طلب الكتالوج
هذا لأنه للقراءة فقط. أما التوليد فيُرسَل مرة واحدة بالضبط ولا يُعاد
أبدًا على مسار علوي آخر. ولا يُدخَل نموذج Muse Desktop إلا إذا كان
الكتالوج الأصلي غير فارغ وأمكن تخصيص هوية عنصر نائب ثابتة دون تعارض
مع نموذج أصلي؛ فإذا فشل الكتالوج الأصلي أو كان فارغًا أو غير قابل
للتفسير أو لم توجد هوية آمنة، مرّت استجابة المسار العلوي كما هي ولم
يُعرَض Muse Desktop وحده. ولاستكشاف الأخطاء: أبقِ نافذة
`serve-extend` مفتوحة، وأعد تشغيل Antigravity بالكامل، واقرأ الأسطر
التي تبدأ بـ `[antigravity-extend]`؛ فمثلًا يعني ظهور
`upstream=daily nativeModels=0 injected=no` ثم
`upstream=production nativeModels=18 injected=yes` أن الكتالوج اليومي
كان فارغًا وأن الإنتاجي قدّم القائمة الأصلية. وإذا قال سطر كتالوج
`injected=yes` ولم يظهر Muse Desktop في قائمة الاختيار مع ذلك،
فأرسل سطر `[antigravity-extend]` الخاص بالكتالوج كاملًا (لا يحتوي إلا
على أعداد، دون أي أسرار) لفحص بنية الكتالوج. وإذا قالت كل أسطر
الكتالوج `injected=no` بقيت النماذج الأصلية كما أعادتها Google؛ ونفّذ
الأمر `npx opencode-muse-plugin restore-antigravity` للتراجع عن وضع
التمديد.

> **تحذير — وضع غير رسمي، وفيه خطر على الحساب.** يعترض وضع التمديد
> محليًا واجهة Cloud Code الداخلية الخاصة بـ Antigravity
> (`v1internal`). وهو غير موثّق وغير مدعوم من Google، وقد لا تسمح به
> شروط Google، و**قد يؤدي إلى إيقاف حساب Antigravity الخاص بك**.
> والبروتوكول مستنتج من وثائق مجتمعية عامة، وقد يتعطل مع أي تحديث
> لـ Antigravity؛ كما أن بعض الإصدارات قد تتجاهل إعداد
> `jetski.cloudCodeUrl`، وعندها لن يظهر نموذج Muse Desktop ببساطة.
> ولم نتحقق منه بأنفسنا على تثبيت حقيقي في Windows وAntigravity.
> فإن لم تقبل هذا الخطر، فاستخدم الخيار `--with-antigravity`
> (البوابة الموثقة، بوضع الاستبدال) أو محرري OpenCode والمحرر.


وللتراجع عن أي كتابة في وضع البوابة أو وضع التمديد — بما في ذلك الضرر الذي تركته
الإصدارات حتى 0.6.0، التي كانت تربط Antigravity تلقائيًا عند اكتشافه
(وقد أُصلح ذلك في الإصدار 0.7.0، كما ينظّفه التثبيت أو التحديث
العادي تلقائيًا):

<div dir="ltr">

```bash
npx opencode-muse-plugin restore-antigravity
```

</div>

يزيل هذا الأمر إعداد التمديد الخاص بهذه الإضافة (`jetski.cloudCodeUrl`، مع استعادة أي قيمة سابقة) وقسم البوابة وإدخالات النماذج الخاصة بها فقط
من ملف `~/.gemini/config/config.json` (في Windows:
`C:\Users\<you>\.gemini\config\config.json`)، ويستعيد قيمة
`defaultModelId` من النسخة الاحتياطية المؤرخة الموجودة إلى جواره عند
توفرها (وإلا حذف القيمة الافتراضية المفروضة ليعود Antigravity إلى
قيمته الافتراضية)، ويترك نماذجك وإعداداتك الأخرى دون مساس.
والاسترداد اليدوي هو إجراء التعديلات نفسها بنفسك، أو استعادة تلك
النسخة الاحتياطية بصيغة `.bak-*`.

### Cline وRoo Code وZooCode (يدويًا — إعدادات داخل الواجهة فقط)

تدعم هذه الإضافات مزود «OpenAI Compatible»، لكن إعداداتها (بما في ذلك
مفتاح الواجهة) محفوظة داخل واجهة الإضافة وتخزين المحرر السري، لا في ملف
إعداد قابل للدمج. أثناء تشغيل `serve`: افتح إعدادات الإضافة ← مزود
الواجهة (API Provider) **OpenAI Compatible** ← العنوان الأساسي
(Base URL): `http://127.0.0.1:8787/v1` ← مفتاح الواجهة: رمز الوكيل
المحلي الخاص بك ← معرّف النموذج (Model ID): `muse-desktop`.
وتوجد الخطوات مفصلة في ملف `snippets/cline-roo-manual.md`.

### أي أداة أخرى متوافقة مع واجهة OpenAI

العنوان الأساسي: `http://127.0.0.1:8787/v1`، ومفتاح الواجهة: رمز الوكيل
المحلي، والنموذج: `muse-desktop`.

## آلية العمل

<div dir="ltr">

```text
OpenCode ──plugin──┐
                   ├─► serialize conversation + tool schemas into one prompt
the editor / Continue ├─► local proxy (127.0.0.1, bearer token)
Antigravity / Cline┘        │
                            ▼
                   muse-cli send "<prompt>" --thread <side-chat> --wait N
                            │
                            ▼
                   muse.ai gateway → YOUR personal Muse (remote)
                            │
                   reply text or strict-JSON tool calls
                            ▼
                   editor executes approved tool calls locally
```

</div>

- تُنشأ **محادثة جانبية** مخصصة على muse.ai لكل عملية، حتى لا تلوث
  مطالبات المحرر محادثتك الرئيسة.
- تستخدم **استدعاءات الأدوات** مظروف JSON صارمًا، يُتحقق منه مقابل أسماء
  الأدوات التي عرضها المحرر. وتتحول الاستدعاءات غير الصالحة أو غير
  المعروفة إلى نص عادي؛ ولا يُنفَّذ أي شيء محليًا دون المرور بآلية
  الأذونات الخاصة بالمحرر نفسه. يعمل وكيل Muse الخاص بك عن بُعد، ولا
  يستطيع الوصول إلى ملفاتك المحلية مباشرة.
- تُقسَّم المطالبات الطويلة إلى أجزاء (بسبب حدود سطر الأوامر في Windows؛
  إذ يقبل أمر `muse-cli send` الوسائط فقط).
- **لا يوجد بث للرموز**: الردود مُجمَّعة، ويساوي زمن الانتظار جولة
  وكيل بعيدة كاملة. ولا تُمرَّر المرفقات أو الصور.

### الأداء (سياق الفرق)

تحتفظ المحادثة الجانبية المخصصة بجميع الجولات السابقة، ولذلك لا تعيد
الإضافة منذ الإصدار 0.6.0 إرسال المحادثة بالكامل في كل جولة. فهي تحسب
بصمة لرسائل المطالبة السابقة (SHA-256 لكل رسالة)؛ فإذا كانت بادئة
مطابقة تمامًا للمطالبة الجديدة، تُرسَل الرسائل ونتائج الأدوات الجديدة
فقط، ولا تُعاد مخططات الأدوات إلا عند تغيّرها (وإلا تُرسَل أسماؤها
فقط). ولا يُحذف أي سياق أو يُقتطع؛ إذ يبقى السياق القديم في المحادثة
نفسها. وعند أي شك (تغيّر السجل أو ضغطه أو إعادة ترتيبه، أو تطابقه أو
قصره، أو بدء جلسة جديدة) تعود الإضافة إلى إرسال اللقطة الكاملة كما
في السابق، ولا تُحفَظ حالة الفرق إلا بعد رد ناجح. وبذلك يبقى حجم
المطالبة — ومن ثم زمن الانتظار واستهلاك الحصة — ثابتًا تقريبًا مع نمو
الجلسة، بدل أن ينمو مع السجل بأكمله في كل جولة. وتبقى الردود
مُجمَّعة (لا يوجد بث للرموز). ويمكن التعطيل بتعيين
`OPENCODE_MUSE_PLUGIN_DELTA=off` لاستعادة إعادة إرسال السجل الكامل.

## خادم وكيل الحاسوب الاختياري (باختيار صريح)

**الهدف منه.** إذا اخترت تشغيله، يتيح هذا الخادم الصغير لمساعدك Muse —
أو لأي أداة تعطيها رمزه — تنفيذ الأوامر على حاسوبك عبر شبكتك الخاصة:
أعمال DevTools والمتصفح، وفحص الملفات والسجلات، وتشغيل اختبارات
مشروعك، بالطريقة نفسها التي يستعمله بها المؤلفون على أجهزتهم.
**ما تستفيده** هو مساعد يستطيع العمل على جهازك الحقيقي وإبلاغك
بالنتائج، بدل الاكتفاء بالرد في المحادثة. **وهو ليس إجباريًا أبدًا**:
لا يبدأه التثبيت أبدًا، ولا يبدأه `serve` أو `serve-extend` إلا
بعلم صريح `--computer-use`، وتعمل الإضافة كاملة من دونه. لا تشغّله
إلا إذا أردت هذا الوصول.

**أمر واحد لكل شيء** — بلا أداة ثانية: أضف `--computer-use` إلى أمر
التشغيل الذي تبقيه مفتوحًا أصلًا، فيعمل وكيل الحاسوب في العملية
نفسها (عنوان ومنفذ تلقائيان، الرمز نفسه، التسجيل الظاهر نفسه،
و**Ctrl+C** واحد يوقف كل شيء):

<div dir="ltr">

```bash
npx opencode-muse-plugin serve-extend --computer-use
npx opencode-muse-plugin serve --computer-use
```

</div>

(الاسم البديل `--use-computer`، والتجاوز عند الحاجة فقط بـ
`--computer-use-host` / `--computer-use-port`.) وبدون هذا العلم
يبقى سلوك `serve` و`serve-extend` كما كان تمامًا ولا يبدأ أي خادم
أوامر.

يعيش الخادم في مجلد مستقل في الأعلى اسمه **`server/`**: نزّل ذلك
المجلد وحده، وضعه في أي مكان على جهازك، وشغّله مستقلًا بـ Node 18
أو أحدث (بلا تبعيات وبلا تثبيت). الدليل الكامل للمجلد المستقل في
[`server/README.ar.md`](server/README.ar.md)
(والإنجليزية في [`server/README.md`](server/README.md)).

<div dir="ltr">

```bash
node index.js            # inside the downloaded server/ folder
node server/index.js     # from a repository checkout
npx opencode-muse-plugin pc-agent
npx opencode-muse-plugin pc-agent --host <your-lan-ip> --port 8790
```

</div>

**العنوان والمنفذ تلقائيان — لا تُحدِّد شيئًا:** يرتبط بعنوان
Tailscale إن وُجد وإلا بـ `127.0.0.1`، على المنفذ `8790` أو التالي
الخالي، ويطبع بالضبط أين يستمع؛ أعطِ ذلك العنوان لمساعدك. والتحديد
الصريح فقط لفرض عنوان معيّن، والمنفذ الصريح دقيق. وعند أول تشغيل
يُولَّد رمز خاص بتثبيتك (32 بايت عشوائيًا) ويُحفظ بصلاحيات `0600` في
`~/.config/opencode-muse-plugin/pc-agent-token`، ولا يُطبع إلا بصمته.
**لا تعطِ الرمز لمساعدك أبدًا**: الاقتران تلقائي (انظر أسفل).
والعملاء اليدويون يرسلونه في ترويسة `x-token`.
نقاط الوصول: `GET /ping` و`POST /exec` (PowerShell على Windows و
`/bin/sh` في غيره) و`POST /read` لقراءة ملف نصي حتى 1 MiB
و`POST /rotate` لتدوير الرمز وإبطال القديم فورًا.
أوقفه بـ **Ctrl+C**، ودوّر الرمز عند الحاجة بـ `--rotate-token`.

**الاقتران التلقائي — المساعد يسحبه بنفسه.** عند بدء الخادم يكتب
ملف اكتشاف `~/.config/opencode-muse-plugin/pc-agent-pairing.json`
بصلاحيات `0600` فيه المضيف والمنفذ والعنوان و**مسار** ملف الرمز
فقط — لا قيمة الرمز أبدًا — ويحذفه عند الإيقاف. ويُخبَر النموذج
بالعنوان والمساعد المحلي تلقائيًا (عنوان ومسارات فقط). يستدعي
المساعدُ الأداةَ المحلية فتقرأ ملفي الاقتران والرمز على هذا الجهاز
وتنفذ الطلب المصادق؛ فلا يرى النموذج الرمز الخام ولا يتعامل معه:

التعامل مع الـ token تلقائي ويصلح نفسه بنفسه — لا تنسخه أبدًا لأي مكان. مسارات الـ token والاقتران ثابتة في مجلد إعدادات المستخدم، مستقلة عن المجلد الذي تبدأ منه؛ وملف `.pc-agent-token` القديم يُعاد استعماله ولا يُبدَّل بصمت. إذا تغيّر ملف الـ token أثناء عمل الخادم، يعتمد الخادم الملف في الطلب التالي، والمساعد المحلي يعيد قراءة الاقتران والـ token ويحاول مرة ثانية عند 403 — فلا تحتاج أبدًا أن تعطي الـ token بنفسك بعد إعادة تشغيل أو تدوير. والاقتران الذي يشير لخادم متوقف يُبلَّغ عنه كاقتران قديم.

<div dir="ltr">

```bash
npx opencode-muse-plugin computer-use status   # fixed token path + fingerprint only
npx opencode-muse-plugin computer-use ping
npx opencode-muse-plugin computer-use exec "<command>"
npx opencode-muse-plugin computer-use read "<path>"
```

</div>

لتعطيل حقن التعليمات في الموجّه:
`OPENCODE_MUSE_PLUGIN_COMPUTER_USE=off`.

**نموذج الأمان والمخاطر بصراحة.** الرمز يعني تنفيذًا كاملًا للأوامر
عن بُعد بصلاحيات مستخدمك: من يملكه ويستطيع الوصول إلى المنفذ يملك
جهازك. لذلك يرفض الخادم `0.0.0.0` والعناوين العامة وأسماء المضيفين
العشوائية، ولا يقبل إلا عناوين الجهاز نفسه والشبكة الخاصة وTailscale.
لا تعرّضه للإنترنت أبدًا (لا إعادة توجيه للمنفذ)؛ شبكة خاصة أو VPN
فقط. مقارنة الرمز آمنة زمنيًا، ومحاولات المصادقة الفاشلة محدودة
المعدل، وحجم الطلب والمخرجات والمهلة والتزامن كلها محدودة، ولا توجد
ترويسات CORS، و**كل أمر يُسجَّل ظاهرًا في نافذة الخادم** لترى دائمًا ما
نُفِّذ. إذا شككت في تسرب الرمز فدوّره وأعد التشغيل. وإذا لم تحتج
الوصول إلى الجهاز فلا تشغّله أصلًا، فذلك هو الخيار الأسلم.

وفي هذا الفرع أيضًا إصلاح إكمال الدور: إذا كتب مساعدك رسالة
وسيطة بينما تواصل الوكلاء الفرعيون العمل في الخلفية، لا يُغلَق دور
المحرر على تلك الرسالة الأولى ولا يضيع التقرير النهائي في المحادثة
الجانبية؛ بل تُجمَع كل ردود الدور حتى تفرغ حالة الوكلاء الفرعيين
ويمر هدوء أخير قصير، بلا حلقات استطلاع. يمكن إيقافه بـ
`OPENCODE_MUSE_PLUGIN_TURN_COLLECT=off`.

## الإعداد (متغيرات البيئة)

(ما تزال الأسماء القديمة `CHEMSEDDINE201_*` من اسم الحزمة السابق تعمل بوصفها بدائل احتياطية.)

| المتغير | القيمة الافتراضية | المعنى |
|---|---|---|
| `OPENCODE_MUSE_PLUGIN_MUSE_CLI` | `muse-cli` | مسار ملف muse-cli التنفيذي أو اسمه |
| `OPENCODE_MUSE_PLUGIN_TIMEOUT_SECONDS` | `1800` | مهلة كل جولة بالثواني (تشمل جولات الوكلاء الفرعيين الطويلة) |
| `OPENCODE_MUSE_PLUGIN_HEARTBEAT_SECONDS` | `15` | فاصل نبض التقدم أثناء البث؛ `0` يعطّله |
| `OPENCODE_MUSE_PLUGIN_CHUNK_CHARS` | `10000` | الحد الأقصى للأحرف في كل جزء من `muse-cli send` |
| `OPENCODE_MUSE_PLUGIN_THREAD_ID` | — | إعادة استخدام معرّف محادثة جانبية محددة على muse.ai |
| `OPENCODE_MUSE_PLUGIN_USE_MAIN_CHAT` | — | القيمة `1` تعني استخدام المحادثة الرئيسة (وتلويثها) |
| `OPENCODE_MUSE_PLUGIN_TOOL_CALLS` | مفعَّلة | القيمة `off` تعني وضع النص والتصحيحات بصيغة unified diff فقط |
| `OPENCODE_MUSE_PLUGIN_DELTA` | مفعَّلة | القيمة `off` تعني إعادة إرسال السجل الكامل ومخططات الأدوات في كل جولة (انظر الأداء) |
| `OPENCODE_MUSE_PLUGIN_PORT` | `8787` | منفذ الوكيل المحلي |
| `OPENCODE_MUSE_PLUGIN_EXTEND_PORT` | `8788` | منفذ وكيل تمديد Antigravity |
| `OPENCODE_MUSE_PLUGIN_TOKEN` | ملف الرمز | تجاوز رمز الوكيل المحلي |
| `OPENCODE_MUSE_PLUGIN_DEBUG_LOG` | — | إلحاق ردود النموذج الخام ونتيجة التحليل بهذا الملف (لأغراض التشخيص) |
| `OPENCODE_MUSE_PLUGIN_MODELS` | — | نماذج إضافية للمنتقي، مفصولة بفواصل بصيغة `id` أو `id\|Display Name` (انظر منتقي النماذج) |

لا تزال أسماء `ROMANOV_*` القديمة من النموذج الأولي قبل النشر تعمل بوصفها
بديلًا احتياطيًا.

خيارات برنامجي التثبيت والتحديث: `--dry-run` و`--yes` و`--config <path>` و
`--plugin-entry <value>` و`--port <n>` و
`--editors opencode,editor,continue` (وإضافة `antigravity` إلى هذه
القائمة اختيار صريح للكتابة في إعدادات البوابة الخاصة به) و
`--with-antigravity` (اختيار صريح لوضع بوابة Antigravity بالاستبدال) و
`--extend-antigravity` (اختيار صريح لوضع تمديد Antigravity، وهو غير
رسمي — انظر أعلاه؛ ولا يجتمع مع `--with-antigravity`) و
`--extend-port <n>` و`--no-antigravity` (وهو الوضع الافتراضي؛ ولا يفيد إلا في إلغاء قائمة
محررات صريحة). ويمرّر أمر `update` هذه الخيارات إلى التثبيت الجديد.
نفّذ الأمر `npx opencode-muse-plugin --help` للاطلاع على التفاصيل.

## إلغاء التثبيت

احذف إدخال الإضافة من ملف `~/.config/opencode/opencode.jsonc`، واحذف
المجلدين `~/.config/opencode/opencode-muse-plugin/` و
`~/.config/opencode-muse-plugin/` (الرمز والمقتطفات)، واحذف مجموعة
**Muse Desktop** من ملف `chatLanguageModels.json` الخاص بالمحرر،
والنموذج من ملف `~/.continue/config.yaml`. وإذا كنت قد اخترت يومًا
تفعيل وضع البوابة أو وضع التمديد في Antigravity، فنفّذ الأمر
`npx opencode-muse-plugin restore-antigravity` لإزالة إدخالات البوابة
والنماذج الخاصة بهذه الإضافة من ملف `~/.gemini/config/config.json`،
وإعداد التمديد `jetski.cloudCodeUrl` من ملف `settings.json` الخاص
بـ Antigravity IDE.
وتُحفظ نسخ احتياطية مؤرخة بصيغة `.bak-*` من كل ملف عُدِّل إلى جوار
الملف الأصلي، ويطبع برنامج التثبيت مسار كل نسخة احتياطية قبل تعديل
الملف.

## التطوير

<div dir="ltr">

```bash
npm test        # unit + installer + proxy tests (fake muse-cli, no network)
npm run check   # node --check on all sources
```

</div>

## الترخيص

MIT © chemseddine201

</div>
