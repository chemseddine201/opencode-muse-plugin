# PC-agent server (optional, opt-in)

A small standalone server you run **on your own computer** so your
Muse — or any tool you deliberately give its token to — can execute
commands on that computer over your private network: DevTools/browser
work, inspecting files and logs, running your project's tests. What
you gain is an assistant that can act on your real machine and report
back, instead of only answering in chat.

**It is never mandatory.** Nothing starts it except you, explicitly.
The `opencode-muse-plugin` works fully without it; `install` never
starts it, and `serve`/`serve-extend` start it only with the
explicit `--computer-use` flag. If you do not need machine access,
do not run it at all — that is the safest option.

## Download and run (standalone)

You only need this `server/` folder and Node.js ≥ 18. There are zero
dependencies and nothing to install.

1. Download the folder. Either clone the repository and use its
   `server/` folder, or download just that folder from GitHub
   (open the repository, open `server/`, or use any
   "download a single folder" tool you trust) and put it anywhere on
   your machine, for example `D:\Muse\server` on Windows or
   `~/server` on macOS/Linux.
2. Open a terminal in that folder and run:

   ```bash
   node index.js
   ```

   **Host and port are automatic — you specify nothing.** If the
   machine has a Tailscale address, it binds that; otherwise it
   binds `127.0.0.1` (same machine only). The port is `8790`, or
   the next free one (`8791`, …) if that is busy. It prints exactly
   where it listens, e.g. `pc-agent listening on
   http://100.x.y.z:8790 [host/port automatic]` — give that address
   to your Muse. (`npm start` in the folder does the same thing,
   and `node server/index.js` works from the repository root.)
3. Only if you want a specific address (for example a LAN IP
   instead of Tailscale), override explicitly:

   ```bash
   node index.js --host <your-lan-ip> --port 8790
   ```

   An explicit `--port` is exact (no fallback if busy). `--host`
   accepts only loopback, private LAN (RFC1918/link-local), and
   Tailscale (CGNAT `100.64.0.0/10`) addresses. `0.0.0.0`, public
   IPs, and hostnames are refused on purpose; automatic mode never
   selects a public or LAN address.
4. Stop it any time with **Ctrl+C** in its terminal. Closing the
   terminal also stops it. It does not install a service, does not
   start at boot, and leaves nothing running behind.

If you use the plugin, you do not need a second tool: add
`--computer-use` to the serve command you already keep open and
this server runs in the same process — automatic host/port,
identical code and token file, one **Ctrl+C** stops everything:

```bash
npx opencode-muse-plugin serve-extend --computer-use
npx opencode-muse-plugin serve --computer-use
```

(`--use-computer` alias; `--computer-use-host` /
`--computer-use-port` override the automatic address only if
needed.) It is also available alone as
`npx opencode-muse-plugin pc-agent`.

## Token

On first run a per-install token (32 random bytes, hex) is generated
and stored with mode `0600` in
`~/.config/opencode-muse-plugin/pc-agent-token`
(on Windows: `%USERPROFILE%\.config\opencode-muse-plugin\pc-agent-token`).
Only a short fingerprint is printed at startup — never the token
itself. **You never hand the token to your Muse** (see automatic
pairing below); only give it manually to a tool of your own through
a private channel if you deliberately choose to.

Options:

- `--token-file <path>` — store/read the token at a path you choose
  (for example next to the downloaded folder). The
  `PC_AGENT_TOKEN_FILE` environment variable does the same.
- `--rotate-token` — generate a fresh token at startup; the old one
  stops working immediately.
- `POST /rotate` (authenticated) — rotate while running; the new
  token is returned only over that authenticated request and the old
  one dies instantly.

Rotate immediately if the token may have leaked, and restart the
server if you are unsure who has it.

## Automatic pairing — the assistant pulls it itself

You do not copy or share the token. When the server starts (any
mode: `node index.js`, `pc-agent`, or `serve --computer-use`) it
writes a discovery/pairing file, mode `0600`, next to the token:
`~/.config/opencode-muse-plugin/pc-agent-pairing.json`. It contains
only host, port, endpoint, and the token file's **path** — never
the token value — and it is removed when the server stops.

The model prompt is told the endpoint and the helper automatically
(endpoint + paths only, never the token). The assistant then calls
the local helper, which reads pairing + token files on this
machine and makes the authenticated request; the assistant only
sees the result and never handles the raw token:

```bash
npx opencode-muse-plugin computer-use status   # fixed token path + fingerprint only
npx opencode-muse-plugin computer-use ping
npx opencode-muse-plugin computer-use exec "<command>"
npx opencode-muse-plugin computer-use read "<path>"
# standalone folder, same helper:
node client.js ping
```

The helper must run where the pairing/token files exist (this
machine, or a private-network host sharing that config dir) and
refuses non-private endpoints. Disable prompt injection with
`OPENCODE_MUSE_PLUGIN_COMPUTER_USE=off`. If the server was killed
hard, a stale pairing file may remain; the helper then honestly
fails to connect, and the next start overwrites it.

The token is cached at ONE fixed canonical path (`~/.config/opencode-muse-plugin/pc-agent-token`, pairing next to it) — generated there on first start, reused forever after, independent of the startup folder. `computer-use status` / `computer-use token-path` print that path and the fingerprint (never the value) anytime, even while the server is stopped, so nobody ever searches for it. Everything is Node/JS only; no Python is needed or used. Token handling is automatic and self-healing — never copy it anywhere. The token/pairing paths are per-user config-dir paths, independent of the folder you start from; a legacy `.pc-agent-token` is reused, never silently rotated. If the token file changes while the server runs, the server adopts the file on the next request, and the helper re-reads pairing + token and retries once on a 403 — so a restart/rotation never needs you to hand over a token. A pairing pointing at a dead server is reported as stale. A legacy `.pc-agent-token` in an ancestor folder of the plugin (e.g. your workspace root) is also found; if an older client still presents that legacy token, the server adopts it automatically instead of returning 403, and rotation keeps legacy files in sync.

## Endpoints

All requests need the header `x-token: <your-token>`. POST bodies are
JSON (`Content-Type: application/json`). Wrong or missing token →
`403`; repeated auth failures from one address → `429`.

| Endpoint | Body | Response |
|---|---|---|
| `GET /ping` | — | `{"ok":true,"service":"pc-agent"}` |
| `POST /exec` | `{"cmd":"...","timeoutMs":120000}` | `{"code":0,"stdout":"...","stderr":"..."}` |
| `POST /read` | `{"path":"/absolute/path/to/file"}` | `{"path":"...","size":123,"content":"..."}` |
| `POST /rotate` | — | `{"ok":true,"token":"<new-token>"}` |

`/exec` runs through PowerShell on Windows and `/bin/sh` elsewhere.
`timeoutMs` defaults to 120000 and is capped at 600000; a timed-out
command returns code `124` and its process tree is killed. `/read`
returns UTF-8 text files up to 1 MiB; larger files return `413`.

Examples (replace `<host>` and `<your-token>`):

```bash
curl -H "x-token: <your-token>" http://<host>:8790/ping

curl -H "x-token: <your-token>" -H "Content-Type: application/json" \
  -d '{"cmd":"echo hello"}' http://<host>:8790/exec

curl -H "x-token: <your-token>" -H "Content-Type: application/json" \
  -d '{"path":"/path/to/file.txt"}' http://<host>:8790/read

curl -X POST -H "x-token: <your-token>" http://<host>:8790/rotate
```

On Windows PowerShell, quote the JSON carefully or use
`curl.exe` with a body file; the server itself does not care which
client you use.

## Security model — read this before running it

**The token is full remote code execution as your OS user.** Anyone
who has the token *and* can reach the port owns your machine: they
can run any command, read any file you can read, and change anything
you can change. There is no sandbox and no per-command approval.
Treat the token like the password to your computer.

What the server does to limit the blast radius:

- Binds loopback by default; `--host` refuses `0.0.0.0`, public IPs,
  and hostnames, so it cannot be exposed to the internet by a typo.
  **Never port-forward it.** Private network / Tailscale / VPN only.
- Token comparison is timing-safe (SHA-256 digests); the token is
  never printed, only its fingerprint.
- Auth failures are rate-limited per remote address (10 per minute).
- Request body (64 KiB), output/file size (1 MiB), command timeout,
  and concurrency (4 commands) are capped. No CORS headers; JSON
  only.
- **Every command and every file read is logged visibly in the
  server terminal** with timestamp and remote address, so you always
  see what ran. If you see something you did not ask for, press
  Ctrl+C first and rotate the token before starting it again.

What it does **not** do: TLS (traffic is plain HTTP — another reason
to stay on a private network/VPN such as Tailscale, which encrypts
the tunnel), user accounts, command allowlists, or auditing beyond
the terminal log. If that trade-off is not acceptable for your
machine, do not run it.

## Files in this folder

- `index.js` — standalone entry point (`node index.js [--help]`).
- `pc-agent.js` — the server itself; no imports outside this folder.
- `pairing.js` — automatic pairing/discovery file + model instruction.
- `client.js` — local helper (`node client.js ping|exec|read`); reads
  pairing + token files locally, never prints the token.
- `package.json` — marks the folder as an ES module so it runs when
  downloaded on its own; `npm start` works, nothing to install.
- `README.md` / `README.ar.md` — this guide, English and Arabic.
