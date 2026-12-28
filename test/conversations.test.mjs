// One Muse side chat per editor chat: the map's rules, its persistence
// (fingerprints only), and two editor chats running at once.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createConversationStore, userTurnCount } from "../src/conversations.js";
import { fingerprintMessages, sendWithDelta, _resetDeltaState } from "../src/delta.js";
import { _resetThreadCache } from "../src/muse-cli.js";
import { _resetLateReplies } from "../src/late-replies.js";
import { conversationIdOf } from "../src/proxy.js";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fake-muse-cli.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "conv-"));

beforeEach(() => {
  _resetThreadCache();
  _resetDeltaState();
  _resetLateReplies();
});

const sys = { role: "system", content: "sys" };
const u = (t) => ({ role: "user", content: t });
const a = (t) => ({ role: "assistant", content: t });

test("store: new chat, continued chat, same opening words, explicit id", () => {
  const s = createConversationStore();
  const p1 = [sys, u("hi")];
  assert.equal(s.match({ hashes: fingerprintMessages(p1), prompt: p1,
    userTurns: userTurnCount(p1) }), null);
  const chatA = s.commit({ threadId: "A", hashes: fingerprintMessages(p1),
    toolsHash: "t", replyText: "answer A" });
  // Same first words in a NEW editor chat: a first turn is always new.
  assert.equal(s.match({ hashes: fingerprintMessages(p1), prompt: p1, userTurns: 1 }), null);
  const chatB = s.commit({ threadId: "B", hashes: fingerprintMessages(p1),
    toolsHash: "t", replyText: "answer B" });
  // Second turns: each continues its own side chat (reply decides).
  const contA = [sys, u("hi"), a("answer A"), u("more")];
  const contB = [sys, u("hi"), a("answer B"), u("more")];
  assert.equal(s.match({ hashes: fingerprintMessages(contA), prompt: contA, userTurns: 2 }).threadId, "A");
  assert.equal(s.match({ hashes: fingerprintMessages(contB), prompt: contB, userTurns: 2 }).threadId, "B");
  assert.ok(chatA.key !== chatB.key);
  // A retry of a later turn (same prompt again) stays in its chat.
  s.commit({ entry: chatA, threadId: "A", hashes: fingerprintMessages(contA), toolsHash: "t", replyText: "x" });
  assert.equal(s.match({ hashes: fingerprintMessages(contA), prompt: contA, userTurns: 2 }).threadId, "A");
  // A client id wins over fingerprints.
  s.commit({ explicitId: "conv-9", threadId: "C", hashes: [], toolsHash: "t" });
  assert.equal(s.match({ hashes: fingerprintMessages(contB), explicitId: "conv-9" }).threadId, "C");
});

test("store persists fingerprints and side-chat ids only, across restarts", () => {
  const file = join(tmp(), "conversations.json");
  const s1 = createConversationStore({ file });
  const p = [sys, u("secret words")];
  s1.commit({ threadId: "T1", hashes: fingerprintMessages(p), toolsHash: "t", replyText: "r" });
  const stored = readFileSync(file, "utf8");
  assert.doesNotMatch(stored, /secret words/);
  const s2 = createConversationStore({ file });
  const next = [...p, a("r"), u("again")];
  assert.equal(s2.match({ hashes: fingerprintMessages(next), prompt: next, userTurns: 2 }).threadId, "T1");
});

test("two editor chats run at once in their own side chats", async () => {
  const dir = tmp();
  const env = { FAKE_MUSE_MODE: "slow", FAKE_MUSE_DELAY_MS: "1500",
    FAKE_MUSE_UNIQUE_THREADS: "1", FAKE_MUSE_STATE: join(dir, "s.json"),
    OPENCODE_MUSE_PLUGIN_PANEL_FILE: join(dir, "p.ndjson") };
  const received = {};
  const done = {};
  const one = (name) => sendWithDelta({
    providerOptions: { command: fake, timeoutSeconds: 30, env, lateWindowMs: 0,
      chunkChars: 100000 },
    prompt: [sys, u(`chat ${name}`)], tools: [],
    onProgress: (ev) => { if (ev.text === "Muse received the request") received[name] = Date.now(); },
  }).then((r) => { done[name] = Date.now(); return r; });
  const t0 = Date.now();
  const [r1, r2] = await Promise.all([one("one"), one("two")]);
  assert.equal(r1.text, "slow reply");
  assert.equal(r2.text, "slow reply");
  assert.notEqual(r1.threadId, r2.threadId, "each editor chat has its own side chat");
  assert.ok(received.two < done.one && received.one < done.two,
    "each chat's message was sent before the other chat finished");
  const total = Date.now() - t0;
  assert.ok(total < 2 * 1500 + 2500, `both finished in ${total} ms (serialized would be > ${2 * 1500 + 2 * 2000})`);
});

test("proxy takes a conversation id from header or metadata, never guesses", () => {
  assert.equal(conversationIdOf({ headers: { "x-muse-conversation-id": " c1 " } }, {}), "c1");
  assert.equal(conversationIdOf({ headers: {} }, { metadata: { conversation_id: "c2" } }), "c2");
  assert.equal(conversationIdOf({ headers: {} }, {}), null);
});
