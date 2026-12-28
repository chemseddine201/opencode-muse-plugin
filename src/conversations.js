// One Muse side chat per editor chat (instant loop, Phase 1 step 5).
//
// Before: one side chat per plugin process, and every send serialized on
// it, so two independent editor chats waited for each other and shared
// one Muse context. Now each editor chat gets its own side chat:
//   - a new editor chat (its first turn, or history that no known chat
//     is a prefix of) creates a new Muse side chat;
//   - continuing an editor chat continues the same side chat: its
//     messages extend a known chat's committed messages (same per-message
//     SHA-256 fingerprints as delta.js);
//   - several chats share a prefix (same opening message): the longest
//     match wins, then the one whose last reply matches the assistant
//     message that follows, then the most recently used.
// A client-supplied conversation id (conversationId option, or the
// proxy's x-muse-conversation-id header) wins over all of this.
// Limits, said plainly: an editor that rewrites earlier messages
// (compaction) looks like a new chat and gets a new side chat with the
// full snapshot (context kept, side chat not reused); a first turn
// always starts a new side chat, even if another chat opened with the
// same words.
// Only fingerprints, side-chat ids and times are stored, never text.
// Persisted (the proxy passes conversationsFile) so a restart continues
// the same side chats; at most 500 chats are remembered, oldest dropped.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appConfigDir } from "./local-config.js";

const MAX_CHATS = 500;
const hash = (text) => createHash("sha256").update(String(text)).digest("hex");

export function defaultConversationsFile(env = process.env) {
  if (env.OPENCODE_MUSE_PLUGIN_CONVERSATIONS_FILE === "off") return null;
  return env.OPENCODE_MUSE_PLUGIN_CONVERSATIONS_FILE
    || join(appConfigDir(env), "conversations.json");
}

/** Text of an assistant message as the editor sends it back. */
function assistantText(message) {
  if (!message || message.role !== "assistant") return null;
  if (typeof message.content === "string") return message.content.trim();
  if (Array.isArray(message.content)) {
    return message.content.filter((p) => p?.type === "text")
      .map((p) => p.text ?? "").join("").trim();
  }
  return null;
}

export function replyFingerprint(text) {
  return text ? hash(String(text).trim()) : null;
}

export function createConversationStore({ file = null } = {}) {
  let chats = new Map(); // key -> { threadId, hashes, toolsHash, replyHash, usedAt }
  let loaded = !file;
  let seq = 0;
  const load = () => {
    if (loaded) return;
    loaded = true;
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      for (const c of Array.isArray(data?.chats) ? data.chats : []) {
        if (c?.key && c?.threadId && Array.isArray(c.hashes)) chats.set(c.key, c);
      }
    } catch { /* missing or damaged file: start empty, never throw */ }
  };
  const save = () => {
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify({ v: 1, chats: [...chats.values()] }));
      renameSync(tmp, file);
    } catch { /* memory still works */ }
  };
  return {
    /**
     * Known chat this prompt continues, or null.
     * hashes: per-message fingerprints of the new prompt.
     * explicitId: client conversation id, when one was given.
     */
    match({ hashes, prompt = [], explicitId = null, userTurns = 0 }) {
      load();
      if (explicitId) return chats.get(`id:${explicitId}`) ?? null;
      let best = [];
      let bestLen = -1;
      for (const c of chats.values()) {
        if (c.key.startsWith("id:")) continue;
        const n = c.hashes.length;
        if (n > hashes.length || n < bestLen) continue;
        // An equal-length match is a retry of that chat's turn, except
        // on a first turn, which always means a new editor chat.
        if (n === hashes.length && userTurns <= 1) continue;
        if (!c.hashes.every((h, i) => h === hashes[i])) continue;
        if (n > bestLen) { best = [c]; bestLen = n; } else best.push(c);
      }
      if (!best.length) return null;
      if (best.length === 1) return best[0];
      const next = replyFingerprint(assistantText(prompt[bestLen]));
      const byReply = next ? best.filter((c) => c.replyHash === next) : [];
      const pool = byReply.length ? byReply : best;
      return pool.reduce((a, b) => ((b.usedAt ?? 0) > (a.usedAt ?? 0) ? b : a));
    },
    /** Remember a chat after a successful turn. Returns the entry. */
    commit({ entry = null, explicitId = null, threadId, hashes, toolsHash, replyText }) {
      load();
      const key = entry?.key ?? (explicitId ? `id:${explicitId}` : `c:${Date.now().toString(36)}-${++seq}`);
      const next = { key, threadId, hashes, toolsHash,
        replyHash: replyFingerprint(replyText), usedAt: Date.now() };
      chats.set(key, next);
      if (chats.size > MAX_CHATS) {
        const sorted = [...chats.values()].sort((a, b) => (a.usedAt ?? 0) - (b.usedAt ?? 0));
        chats = new Map(sorted.slice(-MAX_CHATS).map((c) => [c.key, c]));
      }
      save();
      return next;
    },
    size: () => { load(); return chats.size; },
  };
}

/** Number of user messages in a prompt snapshot. */
export function userTurnCount(prompt) {
  return (Array.isArray(prompt) ? prompt : []).filter((m) => m?.role === "user").length;
}
