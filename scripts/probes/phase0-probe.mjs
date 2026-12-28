#!/usr/bin/env node
// Phase 0 probes (read-only). Run on the PC where muse-cli is logged in,
// WHILE a real task with at least one subagent runs in the side chat.
//
//   node scripts/probes/phase0-probe.mjs --thread <side-chat-id> --seconds 300
//
// It sends nothing to Muse, changes nothing, and never reads cookies or
// tokens (muse-cli does its own auth). It only records, with a local
// timestamp on every line:
//   P1  muse-cli raw subagents.status / subagents.list (and with the
//       side chat as session_id), exact exit code, stdout, stderr, time
//   P2  activity.subscribe raw records (whole records, via muse-cli's own
//       gateway in its own Python), plus activity.list at start and end
//   P3  muse-cli watch --thread (what the plugin uses today), the same
//       chat.subscribe as whole raw records, and history snapshots, so
//       live arrival can be compared with history by timestamp
// Output: one NDJSON file (raw evidence) + a printed summary. Strings
// longer than 400 characters are cut and marked unless --full is given.
// Re-print a summary later: node scripts/probes/phase0-summary.mjs <file>
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSpec } from "../../src/muse-cli.js";
import { summarize, printSummary } from "./phase0-summary.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const a = { seconds: 300, every: 10, full: false, thread: null,
    out: null, python: process.env.MUSE_CLI_PYTHON || null,
    command: process.env.OPENCODE_MUSE_PLUGIN_MUSE_CLI || "muse-cli" };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--thread") { a.thread = v; i++; }
    else if (k === "--seconds") { a.seconds = Number(v) || 300; i++; }
    else if (k === "--every") { a.every = Math.max(2, Number(v) || 10); i++; }
    else if (k === "--out") { a.out = v; i++; }
    else if (k === "--python") { a.python = v; i++; }
    else if (k === "--muse-cli") { a.command = v; i++; }
    else if (k === "--full") a.full = true;
    else if (k === "--help" || k === "-h") a.help = true;
  }
  return a;
}

export function cut(value, full) {
  if (full) return value;
  if (typeof value === "string") {
    return value.length > 400
      ? value.slice(0, 400) + `… (${value.length - 400} more characters cut)`
      : value;
  }
  if (Array.isArray(value)) return value.map((v) => cut(v, full));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = cut(v, full);
    return out;
  }
  return value;
}

function parseMaybeJson(text) {
  const t = String(text ?? "").trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}

/** muse-cli's own Python (installed by uv as a tool), or null. */
function findMusePython(explicit) {
  if (explicit) return existsSync(explicit) ? explicit : null;
  const res = spawnSync("uv", ["tool", "dir"], { encoding: "utf8", windowsHide: true });
  const dir = res.status === 0 ? String(res.stdout).trim() : "";
  if (!dir) return null;
  const candidates = process.platform === "win32"
    ? [join(dir, "muse-cli", "Scripts", "python.exe")]
    : [join(dir, "muse-cli", "bin", "python"), join(dir, "muse-cli", "bin", "python3")];
  return candidates.find((p) => existsSync(p)) ?? null;
}

function runUnary(command, args, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const spec = spawnSpec(command, args);
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(spec.file, spec.args, { shell: false, windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return resolve({ exit: null, ms: 0, spawnError: String(e?.message ?? e) });
    }
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ exit: null, ms: Date.now() - started, spawnError: String(e?.message ?? e) });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ exit: code, signal: signal ?? null, ms: Date.now() - started,
        stdout, stderr });
    });
  });
}

function startStream(spec, onLine, onEnd) {
  let child;
  try {
    child = spawn(spec.file, spec.args, { shell: false, windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    onEnd({ spawnError: String(e?.message ?? e) });
    return null;
  }
  let buf = "";
  let err = "";
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  });
  child.stderr.on("data", (d) => { err += d; });
  child.on("error", (e) => onEnd({ spawnError: String(e?.message ?? e) }));
  child.on("close", (code) => {
    if (buf.trim()) onLine(buf.trim());
    onEnd({ exit: code, stderr: err.slice(0, 2000) });
  });
  return child;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help) {
    console.log("node scripts/probes/phase0-probe.mjs --thread <side-chat-id> "
      + "[--seconds 300] [--every 10] [--out file.ndjson] [--full] "
      + "[--python <muse-cli python>] [--muse-cli <path>]");
    return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = a.out ?? `muse-phase0-${stamp}.ndjson`;
  const out = createWriteStream(outPath, { flags: "a" });
  const records = [];
  const write = (obj) => {
    const line = { t: Date.now(), ...obj };
    records.push(line);
    out.write(JSON.stringify(cut(line, a.full)) + "\n");
  };

  const version = await runUnary(a.command, ["--version"], 20_000);
  if (!a.thread) {
    const threads = await runUnary(a.command, ["threads"], 60_000);
    write({ src: "setup", cmd: "threads", ...threads });
    console.error("No --thread given. Pick the side chat the plugin uses from "
      + "the 'threads' output saved in the file, then run again with --thread <id>.");
    out.end();
    return;
  }
  write({ src: "header", probe: "phase0", version: 1, platform: process.platform,
    node: process.version, museCliVersion: String(version.stdout ?? "").trim()
      || String(version.stderr ?? "").trim(), thread: a.thread,
    seconds: a.seconds, every: a.every, full: a.full });
  console.error(`Recording for ${a.seconds}s into ${outPath}. Start or continue a `
    + "task with a subagent in Antigravity now. Ctrl+C stops early and still prints the summary.");

  const children = [];
  const streams = [
    { src: "watch-thread", args: ["watch", "--thread", a.thread, "--all",
      "--timeout", String(a.seconds), "--n", "1000000"] },
    { src: "watch-main", args: ["watch", "--all", "--timeout",
      String(a.seconds), "--n", "1000000"] },
  ];
  for (const s of streams) {
    const child = startStream(spawnSpec(a.command, s.args),
      (line) => write({ src: s.src, row: parseMaybeJson(line) ?? line }),
      (end) => write({ src: s.src, end }));
    if (child) children.push(child);
  }
  const python = findMusePython(a.python);
  write({ src: "setup", python: python ?? null,
    note: python ? "muse-cli python found" : "muse-cli python not found; raw subscriptions skipped (pass --python)" });
  if (python) {
    const helper = join(HERE, "phase0-subscribe.py");
    const subs = [
      { src: "activity.subscribe", args: ["activity.subscribe"] },
      { src: "activity.subscribe-thread", args: ["activity.subscribe", "--thread", a.thread] },
      { src: "chat.subscribe-raw-thread", args: ["chat.subscribe", "--thread", a.thread] },
    ];
    for (const s of subs) {
      const child = startStream(
        { file: python, args: ["-I", helper, ...s.args, "--seconds", String(a.seconds)] },
        (line) => {
          const parsed = parseMaybeJson(line);
          write({ src: s.src, ...(parsed
            ? { pyT: parsed.t, record: parseMaybeJson(parsed.record) ?? parsed.record,
              error: parsed.error, note: parsed.note, body_keys: parsed.body_keys }
            : { line }) });
        },
        (end) => write({ src: s.src, end }));
      if (child) children.push(child);
    }
  }

  const unaryOnce = async (name, args) => {
    const r = await runUnary(a.command, args);
    write({ src: "unary", name, args, exit: r.exit, ms: r.ms, signal: r.signal,
      spawnError: r.spawnError, stdout: parseMaybeJson(r.stdout) ?? r.stdout,
      stderr: r.stderr });
    return r;
  };
  await Promise.all([
    unaryOnce("sessions.list@start", ["raw", "sessions.list"]),
    unaryOnce("activity.list@start", ["raw", "activity.list"]),
  ]);
  let stopping = false;
  const tick = async () => {
    // Sequential on purpose: one probe round at a time, no pile-up.
    await unaryOnce("subagents.status", ["raw", "subagents.status"]);
    await unaryOnce("subagents.list", ["raw", "subagents.list"]);
    await unaryOnce("subagents.status?session_id",
      ["raw", "subagents.status", "--query", `session_id=${a.thread}`]);
    await unaryOnce("history", ["history", "--thread", a.thread, "--raw", "--limit", "20"]);
  };
  const endAt = Date.now() + a.seconds * 1000;
  const finish = async () => {
    if (stopping) return;
    stopping = true;
    for (const c of children) { try { c.kill(); } catch {} }
    await unaryOnce("sessions.list@end", ["raw", "sessions.list"]);
    await unaryOnce("activity.list@end", ["raw", "activity.list"]);
    const ids = activityIds(records).slice(0, 3);
    for (const id of ids) {
      await unaryOnce(`activity.get ${id}`, ["raw", "activity.get", "--param", `id=${id}`]);
    }
    out.end();
    printSummary(summarize(records), outPath);
    process.exit(0);
  };
  process.on("SIGINT", () => { void finish(); });
  while (!stopping && Date.now() < endAt) {
    const roundStart = Date.now();
    await tick();
    const wait = a.every * 1000 - (Date.now() - roundStart);
    if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, endAt - Date.now())));
  }
  await finish();
}

function activityIds(records) {
  const ids = [];
  for (const r of records) {
    if (r.src !== "unary" || !String(r.name).startsWith("activity.list")) continue;
    const days = r.stdout?.days ?? r.stdout?.result?.days ?? [];
    for (const d of Array.isArray(days) ? days : []) {
      for (const act of d?.activities ?? []) {
        if (act?.id && !ids.includes(act.id)) ids.push(act.id);
      }
    }
  }
  return ids;
}

if (import.meta.url === `file://${process.argv[1]}`
    || process.argv[1]?.endsWith("phase0-probe.mjs")) {
  main().catch((e) => { console.error(e?.stack ?? e); process.exit(1); });
}
