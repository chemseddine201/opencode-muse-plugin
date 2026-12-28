// muse-cli child processes: safe spawn, timeouts, JSON output parsing.
// Split out of muse-cli.js (no behaviour change). No shell string
// interpolation on POSIX or for .exe binaries; Windows .cmd/.bat shims go
// through cmd.exe with per-argument quoting. Never reads, prints, or
// handles cookies/tokens; auth is muse-cli's job.
import { spawn } from "node:child_process";

export class MuseCliError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "MuseCliError";
    this.code = code;
  }
}

export function quoteWindowsArg(arg) {
  const s = String(arg);
  if (s.length && !/[\s"%^&|<>]/.test(s)) return s;
  return '"' + s.replace(/"/g, '""').replace(/%/g, "%%") + '"';
}

export function spawnSpec(command, args, platform = process.platform) {
  // A JS entry point is not directly executable on Windows (spawn
  // EFTYPE for .mjs/.js/.cjs) and may lack the exec bit elsewhere;
  // always run it through the current Node binary. This is what the
  // test fake (test/fake-muse-cli.mjs) needs on Windows, and it also
  // lets users point MUSE_CLI at a JS script.
  if (/\.(mjs|cjs|js)$/i.test(command)) {
    return { file: process.execPath, args: [command, ...args] };
  }
  if (platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const line = [command, ...args].map(quoteWindowsArg).join(" ");
    return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", line] };
  }
  return { file: command, args };
}

export function runOnce({ command, args, timeoutMs, abortSignal, env, spawnImpl = spawn }) {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      return reject(new MuseCliError("Request aborted before muse-cli started.", "aborted"));
    }
    const spec = spawnSpec(command, args);
    let child;
    try {
      child = spawnImpl(spec.file, spec.args, {
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        env: { ...process.env, ...(env ?? {}) },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      return reject(mapSpawnError(e, command));
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const kill = () => {
      try {
        if (process.platform === "win32" && child.pid) {
          const tk = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
          tk.on("error", () => { try { child.kill(); } catch {} });
        } else if (child.pid) {
          // Kill the whole process group (child was spawned detached).
          try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
          setTimeout(() => {
            try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
          }, 2000).unref?.();
        }
      } catch {}
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      kill();
      reject(new MuseCliError(
        `muse-cli did not finish within ${Math.round(timeoutMs / 1000)}s. The message may still have landed in the side chat; check muse.ai before retrying (retrying can duplicate the request). Raise OPENCODE_MUSE_PLUGIN_TIMEOUT_SECONDS if your Muse needs longer.`,
        "timeout",
      ));
    }, timeoutMs);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      kill();
      reject(new MuseCliError("Request aborted; muse-cli was stopped. Your Muse may still finish the turn in the side chat.", "aborted"));
    };
    abortSignal?.addEventListener?.("abort", onAbort, { once: true });
    child.stdout?.on("data", (d) => { stdout += d; });
    child.stderr?.on("data", (d) => { stderr += d; });
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener?.("abort", onAbort);
      reject(mapSpawnError(e, command));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener?.("abort", onAbort);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function mapSpawnError(e, command) {
  if (e?.code === "ENOENT") {
    return new MuseCliError(
      `muse-cli was not found ("${command}"). Install it first (Windows PowerShell: irm https://raw.githubusercontent.com/nikships/muse-cli/main/install.ps1 | iex), make sure it is on PATH, or set OPENCODE_MUSE_PLUGIN_MUSE_CLI to its full path (e.g. C:\\Users\\you\\.local\\bin\\muse-cli.exe).`,
      "not_found",
    );
  }
  return new MuseCliError(`Failed to start muse-cli: ${e?.message ?? e}`, "spawn_failed");
}

export function parseJsonOutput({ code, stdout, stderr }, what) {
  const text = stdout.trim();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch {
      // Some versions may print a banner line before JSON; take the last JSON-looking block.
      const start = text.indexOf("{");
      if (start !== -1) { try { json = JSON.parse(text.slice(start)); } catch {} }
    }
  }
  if (code !== 0 || !json) {
    const detail = (stderr || text || "").slice(0, 600).trim();
    const authLike = /cookie|auth|login|log in|sign in|401|403|expired|hatch_sess/i.test(detail);
    throw new MuseCliError(
      authLike
        ? `muse-cli ${what} failed, likely an expired muse.ai login. Re-run: muse-cli auth export  then  muse-cli status. Detail: ${detail}`
        : `muse-cli ${what} failed (exit ${code})${detail ? `: ${detail}` : " with no output"}`,
      authLike ? "auth" : "cli_failed",
    );
  }
  return json;
}
