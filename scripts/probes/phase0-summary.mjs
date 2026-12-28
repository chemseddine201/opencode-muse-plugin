#!/usr/bin/env node
// Summary of a Phase 0 probe file (see phase0-probe.mjs). Read-only.
//   node scripts/probes/phase0-summary.mjs muse-phase0-<stamp>.ndjson
// Prints facts only: counts, exact error texts, the key paths that
// appeared in each source, and arrival times. It decides nothing.
import { readFileSync } from "node:fs";

const DETAIL_KEYS = /agent|subagent|worker|parent|tool|query|path|file|url|command|cmd|log|stdout|stderr|status|state|done|finish|complete/i;

/** Every key path in an object, depth-limited, arrays as []. */
export function keyPaths(value, prefix = "", depth = 0, out = new Set()) {
  if (depth > 5 || value == null || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const v of value.slice(0, 20)) keyPaths(v, `${prefix}[]`, depth + 1, out);
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    const p = prefix ? `${prefix}.${k}` : k;
    out.add(p);
    keyPaths(v, p, depth + 1, out);
  }
  return out;
}

function firstLine(text) {
  return String(text ?? "").trim().split(/\r?\n/).slice(0, 3).join(" | ").slice(0, 300);
}

export function summarize(records) {
  const s = { header: null, unary: {}, streams: {}, history: { firstSeen: {} } };
  for (const r of records) {
    if (r.src === "header") s.header = r;
    if (r.src === "unary") {
      const u = (s.unary[r.name] ??= { ok: 0, fail: 0, errors: {}, okKeys: new Set(), ms: [] });
      u.ms.push(r.ms ?? 0);
      const ok = r.exit === 0 && r.stdout && typeof r.stdout === "object";
      if (ok) {
        u.ok++;
        for (const p of keyPaths(r.stdout)) if (!p.includes("[].")) u.okKeys.add(p);
      } else {
        u.fail++;
        const why = r.spawnError ? `spawn: ${r.spawnError}`
          : `exit ${r.exit}${r.signal ? ` (${r.signal})` : ""}: ${firstLine(r.stderr) || firstLine(r.stdout) || "(no output)"}`;
        u.errors[why] = (u.errors[why] ?? 0) + 1;
      }
      if (r.name === "history" && ok) {
        for (const ev of r.stdout.chat_events ?? []) {
          const key = `${ev.seq}:${ev.event_name}`;
          if (!(key in s.history.firstSeen)) s.history.firstSeen[key] = r.t;
        }
      }
      continue;
    }
    if (["setup", "header", "unary"].includes(r.src)) continue;
    const st = (s.streams[r.src] ??= { rows: 0, first: null, last: null,
      events: {}, keys: new Set(), detailKeys: new Set(), errors: [], end: null,
      seqFirstSeen: {} });
    if (r.end) { st.end = r.end; continue; }
    if (r.error) { st.errors.push(r.error); continue; }
    if (r.note) continue;
    const payload = r.row ?? r.record ?? r.line;
    if (payload == null) continue;
    st.rows++;
    st.first ??= r.t;
    st.last = r.t;
    const obj = typeof payload === "object" ? payload : null;
    const ev = obj?.event ?? obj?.event_name ?? obj?.type ?? "(text)";
    st.events[ev] = (st.events[ev] ?? 0) + 1;
    if (obj) {
      for (const p of keyPaths(obj)) {
        st.keys.add(p);
        if (DETAIL_KEYS.test(p.split(".").pop() ?? "")) st.detailKeys.add(p);
      }
      const seq = obj.seq ?? obj.message_seq ?? obj.payload?.seq;
      if (seq != null && !(seq in st.seqFirstSeen)) st.seqFirstSeen[seq] = r.t;
    }
  }
  return s;
}

export function printSummary(s, file = "") {
  const t0 = s.header?.t ?? 0;
  const rel = (t) => (t == null ? "-" : `+${((t - t0) / 1000).toFixed(1)}s`);
  const lines = [];
  lines.push(`Phase 0 probe summary${file ? ` (${file})` : ""}`);
  lines.push(`muse-cli: ${s.header?.museCliVersion ?? "?"}  thread: ${s.header?.thread ?? "?"}`);
  lines.push("", "P1 subagents routes:");
  for (const [name, u] of Object.entries(s.unary)) {
    if (!/subagents/.test(name)) continue;
    lines.push(`  ${name}: ok=${u.ok} fail=${u.fail} median=${median(u.ms)}ms`);
    for (const [why, n] of Object.entries(u.errors)) lines.push(`    ${n}x ${why}`);
    if (u.okKeys.size) lines.push(`    keys: ${[...u.okKeys].slice(0, 40).join(", ")}`);
  }
  lines.push("", "P2/P3 live sources:");
  for (const [src, st] of Object.entries(s.streams)) {
    lines.push(`  ${src}: rows=${st.rows} first=${rel(st.first)} last=${rel(st.last)}`
      + `${st.end ? ` end=${JSON.stringify(st.end).slice(0, 200)}` : ""}`);
    for (const e of st.errors.slice(0, 3)) lines.push(`    error: ${String(e).slice(0, 300)}`);
    const evs = Object.entries(st.events).sort((a, b) => b[1] - a[1]).slice(0, 12);
    if (evs.length) lines.push(`    events: ${evs.map(([k, v]) => `${k}=${v}`).join(", ")}`);
    if (st.detailKeys.size) lines.push(`    detail-like keys: ${[...st.detailKeys].slice(0, 40).join(", ")}`);
    else if (st.rows) lines.push("    detail-like keys: none (no agent/tool/query/path/log field seen)");
  }
  lines.push("", "P3 live vs history (assistant/presentation events by seq):");
  const watch = s.streams["watch-thread"]?.seqFirstSeen ?? {};
  const rawc = s.streams["chat.subscribe-raw-thread"]?.seqFirstSeen ?? {};
  let shown = 0;
  for (const [key, t] of Object.entries(s.history.firstSeen)) {
    const [seq, name] = key.split(":");
    if (!/assistant|presentation/.test(name)) continue;
    if (shown++ >= 20) break;
    lines.push(`  seq ${seq} ${name}: history ${rel(t)}  watch ${rel(watch[seq])}  raw-subscribe ${rel(rawc[seq])}`);
  }
  if (!shown) lines.push("  (no assistant events seen in history during the probe)");
  lines.push("", "Note: history is read every --every seconds, so its times are upper bounds.");
  console.log(lines.join("\n"));
}

function median(xs) {
  if (!xs.length) return 0;
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}

if (process.argv[1]?.endsWith("phase0-summary.mjs")) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node scripts/probes/phase0-summary.mjs <probe.ndjson>");
    process.exit(2);
  }
  const records = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
  printSummary(summarize(records), file);
}
