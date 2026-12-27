#!/usr/bin/env node
// Fake muse-cli for tests. Behavior via FAKE_MUSE_MODE env:
//  text | tool | badjson | authfail | noreply | slow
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
function writeState(until) {
  // Monotonic: watch and send race to mark the turn in-flight;
  // neither may shorten the other's window.
  const prev = readState()?.until ?? 0;
  try {
    writeFileSync(statePath, JSON.stringify({ until: Math.max(prev, until) }));
  } catch {}
}

const args = process.argv.slice(2);
if (process.env.FAKE_MUSE_LOG) {
  appendFileSync(process.env.FAKE_MUSE_LOG, JSON.stringify(args) + "\n");
}
const mode = process.env.FAKE_MUSE_MODE || "text";

if (args[0] === "session-start") {
  console.log(JSON.stringify({ session_id: "fake-thread-123", title: args[2] ?? "" }));
  process.exit(0);
}
if (args[0] === "history" && mode === "intermediate") {
  const state = readState();
  const events = [
    { seq: 10, event_name: "message.user", payload: { display_text: "old" } },
  ];
  if (state) {
    events.push(
      { seq: 11, event_name: "message.assistant", payload: {
        display_text: "Started 2 subagents", metadata: { message_kind: "commentary" } } },
      { seq: 12, event_name: "message.assistant", payload: {
        display_text: "Two agents are running in parallel now.", status: "completed" } },
    );
    if (Date.now() >= state.until) {
      // Final report, push-classified (self-referential reply_to):
      // muse-cli is_reply rejects this shape; collection must not.
      events.push({ seq: 13, event_name: "message.assistant", payload: {
        display_text: "Final report: both searches done.", status: "completed",
        reply_to_message_id: 13, metadata: { message_kind: "push" } } });
    }
  }
  console.log(JSON.stringify({ chat_events: events }));
  process.exit(0);
}
if (args[0] === "history") {
  // Raw history: baseline seq 10, then commentary + presentation events.
  const limit = Number(args[args.indexOf("--limit") + 1]) || 10;
  const all = [
    { seq: 10, event_name: "message.user", payload: { display_text: "old" } },
    { seq: 11, event_name: "message.assistant", payload: {
      display_text: "Started 2 subagents", metadata: { message_kind: "commentary" } } },
    { seq: 12, event_name: "delta.presentation", payload: {
      display_text: "2 subagents running" } },
    { seq: 13, event_name: "message.assistant", payload: {
      display_text: "final answer", status: "completed" } },
  ];
  console.log(JSON.stringify({ chat_events: limit === 1 ? all.slice(0, 1) : all }));
  process.exit(0);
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
  setTimeout(() => process.exit(0), 300);
} else if (args[0] === "raw" && args[1] === "subagents.status") {
  const state = readState();
  const running = state && Date.now() < state.until ? 2 : 0;
  console.log(JSON.stringify({ running }));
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
  if (wait === 0) {
    console.log(JSON.stringify({ sent: true }));
    process.exit(0);
  }
  if (mode === "intermediate") {
    // First reply is intermediate; final report lands after the delay
    // while subagents run (see history/status phase state above).
    const delay = Number(process.env.FAKE_MUSE_DELAY_MS) || 800;
    writeState(Date.now() + delay);
    console.log(JSON.stringify({ sent: true,
      reply: { text: "Two agents are running in parallel now." } }));
  } else if (mode === "slow") {
    const delay = Number(process.env.FAKE_MUSE_DELAY_MS) || 5000;
    writeState(Date.now() + delay);
    setTimeout(() => console.log(JSON.stringify({ sent: true, reply: { text: "slow reply" } })), delay);
  } else if (mode === "noreply") {
    writeState(0);
    console.log(JSON.stringify({ sent: true }));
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
