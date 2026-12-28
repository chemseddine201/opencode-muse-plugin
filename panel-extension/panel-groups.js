// Muse Panel grouping: ONE main task per editor chat.
//
// The plugin stamps every panel event with groupId (the chat).
// The first message, its tool-result continuations (each one a
// separate plugin turn) and later "continue" messages are all
// sub-messages of that one main task -- never twenty independent
// task boxes for one request. This module merges the sub-turns:
// row/stage ids are namespaced by turnId (they repeat per turn),
// `order` becomes the host's global arrival sequence so the
// merged timeline stays chronological, and the merged turn
// carries every prompt in order.
"use strict";

// Generic heartbeat titles never name a task box.
const GENERIC_TITLE = /^(muse is working|working|muse is thinking|muse|done|not working|started \d+ subagents?|muse is writing the reply|sending your request to muse|muse received the request|final report|later report from muse|turn failed)[.!]?$/i;

function createGroup(groupId) {
  return { groupId, turnIds: new Set(), turns: new Map(),
    prompts: [], stages: new Map(), rows: new Map() };
}

const ns = (turnId, id) => (id ? `${turnId}:${id}` : id);

/**
 * Apply one bus event to its group. Returns the changed item key
 * ("turn", "stage:<ns-id>", "row:<ns-id>") or false.
 */
function applyGroupEvent(state, ev, seq) {
  if (!ev || ev.v !== 1 || !ev.turnId) return false;
  state.turnIds.add(ev.turnId);
  if (ev.kind === "turn") {
    state.turns.set(ev.turnId, ev);
    if (ev.prompt && !state.prompts.some((p) => p.turnId === ev.turnId)) {
      state.prompts.push({ turnId: ev.turnId, prompt: ev.prompt,
        startedAt: ev.startedAt ?? ev.at ?? null, order: seq });
    }
    return "turn";
  }
  if (ev.kind === "stage" || ev.kind === "row") {
    const item = { ...ev, id: ns(ev.turnId, ev.id), order: seq };
    if (ev.parentId) item.parentId = ns(ev.turnId, ev.parentId);
    if (ev.stageId) item.stageId = ns(ev.turnId, ev.stageId);
    const map = ev.kind === "stage" ? state.stages : state.rows;
    // An update keeps its first-arrival place in the timeline.
    const prior = map.get(item.id);
    if (prior) item.order = prior.order;
    map.set(item.id, item);
    return `${ev.kind}:${item.id}`;
  }
  return false;
}

/** The group as one turn: running while any sub-turn runs. */
function mergedTurn(state) {
  const turns = [...state.turns.values()];
  if (!turns.length) return null;
  const running = turns.some((t) => t.status === "running");
  const last = turns[turns.length - 1];
  const startedAt = Math.min(...turns
    .map((t) => t.startedAt ?? Infinity));
  return {
    status: running ? "running" : (last.status ?? "done"),
    prompt: state.prompts[0]?.prompt ?? "",
    prompts: state.prompts,
    startedAt: Number.isFinite(startedAt) ? startedAt : null,
    endedAt: running ? undefined
      : Math.max(...turns.map((t) => t.endedAt ?? 0)) || undefined,
    turnCount: state.turnIds.size,
  };
}

// A subagent chat's first prompt is a system wrapper, not a user
// message: "The following is a <SYSTEM_MESSAGE> not actually sent
// by the user... <SYSTEM_MESSAGE> [Message] ... content=<task>".
function isSystemPrompt(prompt) {
  const s = String(prompt ?? "");
  return /not actually sent by the user/i.test(s)
    && /<SYSTEM_MESSAGE/i.test(s);
}

function cleanPromptText(prompt) {
  const s = String(prompt ?? "");
  const req = s.match(/<USER_REQUEST[^>]*>([\s\S]*?)<\/USER_REQUEST>/i);
  if (req) return req[1].trim();
  if (isSystemPrompt(s)) {
    return (s.match(/content=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i)
      ?.[1] ?? "").trim();
  }
  return s.replace(
    /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<\/?USER_REQUEST[^>]*>/gi, "").trim();
}

/**
 * A subagent chat arrives as its own group; it belongs under the
 * main task running when it started (latest such group), never as
 * an independent main task. Returns the parent groupId or null
 * when no main task exists yet (orphan: own box, clean title).
 */
function systemParentGroup(groups, ev) {
  if (!ev?.groupId || ev.kind !== "turn"
      || !isSystemPrompt(ev.prompt)) return null;
  if (groups.has(ev.groupId)) return null;
  let best = null;
  for (const [id, state] of groups) {
    if (id === ev.groupId) continue;
    const turn = mergedTurn(state);
    if (!turn) continue;
    const started = turn.startedAt ?? 0;
    if (ev.startedAt && started > ev.startedAt) continue;
    const score = (turn.status === "running" ? 1e15 : 0) + started;
    if (!best || score > best.score) best = { id, score };
  }
  return best?.id ?? null;
}

function taskTitle(state) {
  const first = cleanPromptText(state.prompts[0]?.prompt ?? "")
    .split("\n").map((s) => s.trim()).find(Boolean);
  if (first && !GENERIC_TITLE.test(first)) {
    return first.length > 64 ? first.slice(0, 63) + "\u2026" : first;
  }
  const stages = [...state.stages.values()].reverse();
  for (const s of stages) {
    if (s.title && !GENERIC_TITLE.test(s.title.trim())) return s.title;
  }
  const rows = [...state.rows.values()].reverse();
  for (const r of rows) {
    const name = r.task || r.title;
    if (name && !GENERIC_TITLE.test(String(name).trim())) {
      return String(name);
    }
  }
  const at = mergedTurn(state)?.startedAt;
  if (at) {
    const d = new Date(at);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `Muse \u00b7 ${hh}:${mm}`;
  }
  return "Muse";
}

function snapshot(state) {
  return { turnId: state.groupId, groupId: state.groupId,
    title: taskTitle(state), turn: mergedTurn(state),
    stages: [...state.stages.values()],
    rows: [...state.rows.values()] };
}

module.exports = { createGroup, applyGroupEvent, mergedTurn,
  taskTitle, snapshot, GENERIC_TITLE, isSystemPrompt,
  cleanPromptText, systemParentGroup };
