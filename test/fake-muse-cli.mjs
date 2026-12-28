#!/usr/bin/env node
// Fake muse-cli for tests. Behavior via FAKE_MUSE_MODE env:
//  text | tool | badjson | authfail | noreply | slow | intermediate
//  dropfirst | dropall | sentfalse (dispatch-ack failure shapes)
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Phase state shared across fake invocations of one test process:
// a send in flight (slow/intermediate) means subagents are running
// until `until`; after that status reads empty and, in intermediate
// mode, the final report exists in history. This simulates agents
// finishing — the old always-{running:2} fake never finished.
const statePath = process.env.FAKE_MUSE_STATE
  || join(tmpdir(), `fake-muse-state-${process.ppid}.json`);
function readState() {
  try { return JSON.parse(readFileSync(statePath, "utf8")); } catch { return null; }
}
function writeState(until, sent = false, text = null) {
  // Monotonic: watch and send race to mark the turn in-flight;
  // neither may shorten the other's window. `sent` = a send happened
  // (only then does the side chat hold this turn's messages).
  const prev = readState();
  try {
    writeFileSync(statePath, JSON.stringify({
      until: Math.max(prev?.until ?? 0, until), sent: Boolean(prev?.sent || sent),
      text: text ?? prev?.text ?? null }));
  } catch {}
}

// Sends with --wait >= 1 land in the side chat at once and the
// agent's reply shows up in history, with status "completed" (real
// muse-cli, measured 2026-12-28). --wait 0 also claims sent:true
// there but never delivers; dropfirst/dropall reproduce that shape
// at any wait. One JSON line per delivered send.
const turnsPath = `${statePath}.turns.jsonl`;
const threadArg = () => {
  const a = process.argv.slice(2);
  return a.includes("--thread") ? a[a.indexOf("--thread") + 1] : null;
};
function recordSend(text) {
  try {
    appendFileSync(turnsPath, JSON.stringify({ sentAt: Date.now(), text, thread: threadArg() }) + "\n");
  } catch {}
}
function sentTurns() {
  try {
    return readFileSync(turnsPath, "utf8").split("\n").filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch { return []; }
}
function replyFor(turn, mode) {
  if (/^\[OpenCode request part \d+\/\d+ — do not act/.test(turn.text)) {
    return { at: turn.sentAt, text: "OK" };
  }
  const delay = Number(process.env.FAKE_MUSE_DELAY_MS) || 5000;
  const quick = Number(process.env.FAKE_MUSE_REPLY_MS) || 0;
  switch (mode) {
    case "noreply": return null;
    case "slow": return { at: turn.sentAt + delay, text: "slow reply" };
    case "tool": return { at: turn.sentAt + quick, text: JSON.stringify({ type: "tool_calls", calls: [{ name: "read", input: { filePath: "src/index.js" } }] }) };
    case "badtool": return { at: turn.sentAt + quick, text: JSON.stringify({ type: "tool_calls", calls: [{ name: "rm_rf", input: {} }] }) };
    default: return { at: turn.sentAt + quick, text: "Hello from Muse (fake)" };
  }
}
/** This test process's fire-and-forget turns as history events (seq >= 100). */
function turnEvents(mode) {
  const out = [];
  sentTurns().forEach((turn, i) => {
    // Each side chat has its own history (seq stays global and rising).
    if ((turn.thread ?? null) !== threadArg()) return;
    const seq = 100 + i * 10;
    out.push({ seq, event_name: "message.user", parent_agent_id: "fake-root", payload: { display_text: turn.text, parent_agent_id: "fake-root" } });
    const reply = replyFor(turn, mode);
    if (reply && Date.now() >= reply.at) {
      out.push({ seq: seq + 1, event_name: "message.assistant", parent_agent_id: "fake-root",
        payload: { display_text: reply.text, status: "completed", parent_agent_id: "fake-root" } });
    }
  });
  return out;
}

const args = process.argv.slice(2);
if (process.env.FAKE_MUSE_LOG) {
  appendFileSync(process.env.FAKE_MUSE_LOG, JSON.stringify(args) + "\n");
}
const mode = process.env.FAKE_MUSE_MODE || "text";

if (args[0] === "session-start") {
  const id = process.env.FAKE_MUSE_UNIQUE_THREADS === "1"
    ? `fake-thread-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    : "fake-thread-123";
  console.log(JSON.stringify({ session_id: id, title: args[2] ?? "" }));
  process.exit(0);
}
if (args[0] === "history" && mode === "intermediate") {
  const state = readState();
  const events = [
    { seq: 10, event_name: "message.user", parent_agent_id: "fake-root", payload: { display_text: "old", parent_agent_id: "fake-root" } },
  ];
  if (state?.sent) {
    events.push(
      { seq: 11, event_name: "message.user", parent_agent_id: "fake-root", payload: { parent_agent_id: "fake-root",
        display_text: state.text ?? "search both engines" } },
      { seq: 12, event_name: "message.assistant", parent_agent_id: "fake-root", payload: { parent_agent_id: "fake-root",
        display_text: "Started 2 subagents", metadata: { message_kind: "commentary" } } },
      { seq: 13, event_name: "message.assistant", parent_agent_id: "fake-root", payload: { parent_agent_id: "fake-root",
        display_text: "Two agents are running in parallel now.", status: "completed" } },
    );
    if (Date.now() >= state.until) {
      // Final report, push-classified (self-referential reply_to):
      // muse-cli is_reply rejects this shape; collection must not.
      events.push({ seq: 14, event_name: "message.assistant", parent_agent_id: "fake-root", payload: { parent_agent_id: "fake-root",
        display_text: "Final report: both searches done.", status: "completed",
        reply_to_message_id: 14, metadata: { message_kind: "push" } } });
    }
  }
  console.log(JSON.stringify({ chat_events: events }));
  process.exit(0);
}
if (args[0] === "history") {
  // Raw history: baseline seq 10, then commentary + presentation events.
  const limit = Number(args[args.indexOf("--limit") + 1]) || 10;
  const all = [
    { seq: 10, event_name: "message.user", parent_agent_id: "fake-root", payload: { display_text: "old", parent_agent_id: "fake-root" } },
    { seq: 11, event_name: "message.assistant", parent_agent_id: "fake-root", payload: { parent_agent_id: "fake-root",
      display_text: "Started 2 subagents", metadata: { message_kind: "commentary" } } },
    { seq: 12, event_name: "delta.presentation", parent_agent_id: "fake-root", payload: { parent_agent_id: "fake-root",
      display_text: "2 subagents running" } },
    { seq: 13, event_name: "message.assistant", parent_agent_id: "fake-root", payload: { parent_agent_id: "fake-root",
      display_text: "final answer", status: "completed" } },
  ];
  all.push(...turnEvents(mode));
  // Large histories exceed a pipe buffer: exit only once stdout drained.
  process.stdout.write(JSON.stringify({ chat_events: limit === 1 ? all.slice(0, 1) : all.slice(-limit) }) + "\n",
    () => process.exit(0));
  await new Promise(() => {});
}
if (args[0] === "watch") {
  // Watch subscribes just before the final send: mark the turn
  // in-flight so status reads running during it, empty after.
  if (mode === "slow" || mode === "intermediate") {
    writeState(Date.now() + (Number(process.env.FAKE_MUSE_DELAY_MS) || 5000));
  }
  // Live NDJSON rows, flushed per event like real muse-cli watch.
  console.log(JSON.stringify({ event: "agent.status", seq: 11,
    activity_text: "Started 2 subagents" }));
  console.log(JSON.stringify({ event: "delta.text_append", seq: 12,
    text: "partial reply must not leak" }));
  if (process.env.FAKE_MUSE_WATCH_LIVE === "1") {
    // Live side chat: a sessions.updated row the moment a reply lands,
    // like the snippet muse-cli documents for threads.
    const announced = new Set();
    const timer = setInterval(() => {
      sentTurns().forEach((turn, i) => {
        if ((turn.thread ?? null) !== threadArg()) return;
        const reply = replyFor(turn, mode);
        if (!reply || announced.has(i) || Date.now() < reply.at) return;
        announced.add(i);
        console.log(JSON.stringify({ event: "sessions.updated", seq: 100 + i * 10 + 1,
          display_text: reply.text.slice(0, 40) }));
      });
    }, 20);
    setTimeout(() => { clearInterval(timer); process.exit(0); },
      (Number(process.env.FAKE_MUSE_DELAY_MS) || 5000) + 3000);
  } else {
    setTimeout(() => process.exit(0), 300);
  }
} else if (args[0] === "raw" && args[1] === "subagents.list"
    && process.env.FAKE_MUSE_STATUS === "fail") {
  // What the owner's logs show: the route fails on every call.
  console.error("gateway error 404: route not found");
  process.exit(1);
} else if (args[0] === "raw" && args[1] === "subagents.list") {
  const state = readState();
  const running = state && Date.now() < state.until ? 2 : 0;
  const unrelated = process.env.FAKE_MUSE_UNRELATED_RUNNING === "1"
    ? [{ agent_id: "other1", parent_agent_id: "other-root", status: "running", prompt: "UNRELATED-SECRET-TASK" }] : [];
  console.log(JSON.stringify({ ok: true, result: { active_count: running + unrelated.length, recent_count: 0, active: [...(running ? [{ agent_id: "f1", parent_agent_id: "fake-root", status: "running", prompt: "fake worker" }, { agent_id: "f2", parent_agent_id: "fake-root", status: "running", prompt: "fake worker 2" }] : []), ...unrelated], recent: running ? [] : [{ agent_id: "f1", parent_agent_id: "fake-root", status: "completed", prompt: "fake worker" }, { agent_id: "f2", parent_agent_id: "fake-root", status: "completed", prompt: "fake worker 2" }] } }));
  process.exit(0);
} else if (args[0] === "send") {
  const waitIdx = args.indexOf("--wait");
  const wait = waitIdx !== -1 ? Number(args[waitIdx + 1]) : 0;
  if (mode === "authfail") {
    console.error("cookies expired; run muse-cli auth export");
    process.exit(1);
  }
  if (mode === "badjson") {
    console.log("this is not json");
    process.exit(0);
  }
  if (mode === "sentfalse") {
    console.log(JSON.stringify({ sent: false, error: "not accepted" }));
    process.exit(0);
  }
  // dropall: payload claims success, nothing ever lands (the real
  // --wait 0 shape). dropfirst: only the first dispatch is lost.
  const dropped = mode === "dropall"
    || (mode === "dropfirst" && sentTurns().length === 0
      && !readState()?.sent);
  if (dropped) {
    if (mode === "dropfirst") writeState(0, true, args[1] ?? "");
    console.log(JSON.stringify({ sent: true, stream: 2,
      note: "fire-and-forget; check `muse-cli history` for the reply" }));
    process.exit(0);
  }
  if (mode === "intermediate") {
    // Agents start with the message; the final report lands later.
    const delay = Number(process.env.FAKE_MUSE_DELAY_MS) || 800;
    writeState(Date.now() + delay, true, args[1] ?? "");
    console.log(JSON.stringify({ sent: true, stream: 2,
      ...(wait > 0 ? { reply: { text: "Two agents are running in parallel now." } } : {}) }));
    process.exit(0);
  }
  recordSend(args[1] ?? "");
  if (wait === 0) {
    console.log(JSON.stringify({ sent: true, stream: 2,
      note: "fire-and-forget; check `muse-cli history` for the reply" }));
    process.exit(0);
  }
  if (mode === "slow") {
    const delay = Number(process.env.FAKE_MUSE_DELAY_MS) || 5000;
    writeState(Date.now() + delay);
    setTimeout(() => console.log(JSON.stringify({ sent: true, reply: { text: "slow reply" } })), delay);
  } else if (mode === "noreply") {
    writeState(0);
    console.log(JSON.stringify({ sent: true, stream: 2,
      note: `no assistant reply within ${wait}s; check \`muse-cli history\`` }));
  } else if (mode === "tool") {
    console.log(JSON.stringify({
      sent: true,
      reply: { text: JSON.stringify({ type: "tool_calls", calls: [{ name: "read", input: { filePath: "src/index.js" } }] }) },
    }));
  } else if (mode === "badtool") {
    console.log(JSON.stringify({
      sent: true,
      reply: { text: JSON.stringify({ type: "tool_calls", calls: [{ name: "rm_rf", input: {} }] }) },
    }));
  } else {
    console.log(JSON.stringify({ sent: true, reply: { text: "Hello from Muse (fake)" } }));
  }
  process.exitCode = 0;
} else {
  console.error("unknown command");
  process.exit(2);
}
