#!/usr/bin/env node
// End-to-end: real OpenCode + fake muse-cli that returns a tool call using
// the WRONG argument name (filePath instead of OpenCode 2.x's `path`).
// Verifies OpenCode actually executes the read tool (after our alias
// repair), feeds the result back, and the loop completes with final text.
//
// Usage: OPENCODE_BIN=/path/to/opencode node test/e2e-opencode.mjs
// Not part of `npm test` (needs a real OpenCode binary).
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const opencode = process.env.OPENCODE_BIN;
if (!opencode) {
  console.error("Set OPENCODE_BIN to a real opencode binary (tested with 2.6.7).");
  process.exit(2);
}
const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = mkdtempSync(join(tmpdir(), "opencode-muse-plugin-e2e-"));
const proj = join(root, "proj");
const home = join(root, "home");
mkdirSync(join(proj, "src"), { recursive: true });
mkdirSync(join(home, ".config", "opencode"), { recursive: true });
writeFileSync(join(proj, "src", "index.js"), 'const marker = "SECRET_MARKER_42";\n');
writeFileSync(
  join(home, ".config", "opencode", "opencode.jsonc"),
  JSON.stringify({ $schema: "https://opencode.ai/config.json", plugins: [pluginDir] }),
);
const fake = join(root, "fake-muse-cli.mjs");
writeFileSync(fake, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const turnsFile = new URL("./turns.jsonl", import.meta.url);
const turns = () => { try {
  return readFileSync(turnsFile, "utf8").split("\\n").filter(Boolean)
    .map((l) => JSON.parse(l));
} catch { return []; } };
if (args[0] === "session-start") {
  console.log(JSON.stringify({ session_id: "fake-thread-1" }));
} else if (args[0] === "history") {
  const events = [{ seq: 10, event_name: "message.user",
    payload: { display_text: "old" } }];
  turns().forEach((t, i) => {
    events.push({ seq: 100 + i * 10, event_name: "message.user",
      payload: { display_text: t.prompt } });
    events.push({ seq: 101 + i * 10, event_name: "message.assistant",
      payload: { display_text: t.reply, status: "completed" } });
  });
  console.log(JSON.stringify({ chat_events: events }));
} else if (args[0] === "watch") {
  setTimeout(() => process.exit(0), 300);
} else if (args[0] === "send") {
  const prompt = args[1] ?? "";
  const replyText = prompt.includes("SECRET_MARKER_42")
    ? JSON.stringify({ type: "text", text: "DONE_MARKER_SEEN" })
    : JSON.stringify({ type: "tool_calls", calls: [{ name: "read", input: { filePath: "src/index.js" } }] });
  appendFileSync(turnsFile, JSON.stringify({ prompt, reply: replyText }) + "\\n");
  if (prompt.includes("SECRET_MARKER_42")) {
    console.log(JSON.stringify({ sent: true, reply: { text: JSON.stringify({ type: "text", text: "DONE_MARKER_SEEN" }) } }));
  } else {
    // Deliberately wrong arg name (filePath): repair must map it to path.
    console.log(JSON.stringify({ sent: true, reply: { text: JSON.stringify({ type: "tool_calls", calls: [{ name: "read", input: { filePath: "src/index.js" } }] }) } }));
  }
} else process.exit(2);
`);
chmodSync(fake, 0o755);

const out = execFileSync(opencode, [
  "run", "--standalone", "--auto", "--format", "json",
  "--model", "opencode-muse-plugin/muse-desktop",
  "Read src/index.js and tell me the marker",
], {
  cwd: proj,
  encoding: "utf8",
  timeout: 120_000,
  env: {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CHEMSEDDINE201_MUSE_CLI: fake,
    CHEMSEDDINE201_DEBUG_LOG: join(root, "debug.log"),
  },
});
const events = out.trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const toolEvents = events.filter((e) => e.type === "tool_use");
const completed = toolEvents.filter((e) => e.part?.state?.status === "completed");
const finalText = events.filter((e) => e.type === "text").map((e) => e.part?.text ?? "").join("");
console.log(`tool_use events: ${toolEvents.length}, completed: ${completed.length}`);
console.log(`final text: ${finalText}`);
if (completed.length >= 1 && finalText.includes("DONE_MARKER_SEEN")) {
  console.log("E2E PASS: OpenCode executed the tool and the loop completed.");
} else {
  console.error("E2E FAIL");
  console.error(out.slice(-3000));
  process.exit(1);
}
