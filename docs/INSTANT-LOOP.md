# Instant event loop (unreleased, branch `feat/panel-0.6.0-no-server`)

Plugin version stays 0.9.2. Muse Panel moves to 0.7.0.

## What changed

| Before (0.9.2) | Now (default) |
|---|---|
| Final message sent with `muse-cli send --wait N`; the turn waited inside it for the first reply | Dispatched with a short `send --wait 1` (dispatch ack), delivery proven by the turn's own user message in history, one retry at `--wait 5`, else fail fast; replies are read from history as events arrive. `--wait 0` is never used: measured 2026-12-28 it exits 0 with `sent:true` but the message never lands (new or existing side chat) |
| First visible line only when a `watch` row with text arrived | A line goes out at once ("Sending your request to Muse"), another only once delivery is confirmed in history ("Muse received the request") |
| History read at most every 5 s, only on some rows | One read on every non-token `watch` row (one in flight, one queued); while `watch` is silent, a read every 2 s, then 5 s after 30 s of silence, then 10 s after 2 min |
| After the first reply: 10 s of quiet, or 120 s when subagent state was unknown | Agents known idle: close at once. Known running: stay open. Unknown: close after 1.5 s of quiet (setting capped at 2 s). No 120 s wait |
| `subagents.status` called on many events, failing each time | Called through one swappable layer with a circuit breaker: after 3 failures in a row it is not called again in that process |
| One side chat per plugin process; all editor chats queued on it | One side chat per editor chat; independent chats run at once |
| Panel fed only through the events file | Also live over SSE from the standalone server; the file stays the durable record |
| A reply still being written could be taken as the reply | A reply counts only once muse-cli history gives it a status (as `muse-cli send` does) |

## What depends on the Phase 0 probes

Only `src/agent-activity.js`. Today it cannot know whether agents are
still working (the status route fails, `watch` drops agent fields), so
the loop uses the quiet fallback. When the probes show a working
source, it is wired in there; nothing else changes. Settings that
need no code change:

- `OPENCODE_MUSE_PLUGIN_AGENT_STATUS=off` — skip the status route
- `OPENCODE_MUSE_PLUGIN_AGENT_STATUS_ROUTE=subagents.list` — another route
- `OPENCODE_MUSE_PLUGIN_AGENT_STATUS_QUERY=session_id={thread}` — query for it

Probes: `scripts/probes/README.md`.

## Late replies

With agent state unknown, a final report can come after the 1.5 s quiet
close (the 2026-12-27 incident had an 84 s gap). When background work
was seen, the same `watch` stays open for 10 minutes after the turn
closes (ended early by the next turn on that side chat). A later reply
goes to the panel at once ("Later report from Muse") and is shown at
the start of the next turn of that chat, said plainly as arriving after
the previous reply had closed. `OPENCODE_MUSE_PLUGIN_LATE_WINDOW_SECONDS=0`
turns this off.

## Side chats per editor chat

`src/conversations.js`. A first turn always opens a new side chat. A
later turn continues the side chat whose earlier messages it extends
(per-message SHA-256 fingerprints). A client id wins when sent
(`x-muse-conversation-id` header, `metadata.conversation_id`, or the
Antigravity envelope's `session_id` if it has one; that field is
unverified). The standalone server remembers the map in
`~/.config/opencode-muse-plugin/conversations.json` (fingerprints and
side-chat ids only, at most 500 chats). Limit: an editor that rewrites
earlier messages (compaction) looks like a new chat and gets a new side
chat with the full snapshot. Turn it off with
`OPENCODE_MUSE_PLUGIN_CHAT_PER_CONVERSATION=off`.

## Live channel

`GET /v1/muse/events` on the local proxy, same bearer token as `/v1`,
Server-Sent Events, `Last-Event-ID` catch-up from a 2 000-event buffer.
The proxy writes its port to `~/.config/opencode-muse-plugin/server.json`
(no token) so the panel can find it. Every panel event now has `eid`
and `at`; rows and stages carry `origin` (source, event name, seq,
time), only with fields the source really gave.

## Rollback

`OPENCODE_MUSE_PLUGIN_SEND_MODE=wait` restores the 0.9.2 blocking send
and collector unchanged (`src/send-wait-legacy.js`), including its 10 s
and 120 s waits. `TURN_COLLECT=off` still means first reply only.

## Dispatch acknowledgement (`src/send-ack.js`)

The send payload is validated (`sent:false`/`ok:false`/`error`
rejects at once; the real payload has no `ok`/`id`) and logged to
the debug log. Delivery is then proven in history: this turn's user
message must appear after the pre-send baseline (reads at once,
+1 s, +2 s; each read itself takes ~1.5-3 s on the owner's PC, and
the confirming reads feed the event loop so an already-landed reply
is collected). One retry at `--wait 5`; still unseen fails the turn
fast with `send_undelivered` instead of waiting for a reply to a
message that was never delivered. Chunk sends of a long prompt get
the same treatment. `OPENCODE_MUSE_PLUGIN_DISPATCH_WAIT_SECONDS`
raises the first wait (minimum 1; 0 is clamped, never honoured).
Panel close always carries the real error (abort / no-reply /
undelivered), never the generic safety-net text.

## Subagent status is scoped to the side chat

`subagents.list` is global (every chat's agents). The turn captures
its side chat's root agent id from history (`parent_agent_id`) and
only descendants of that root count for the idle close or reach the
panel; without a known root the status is unknown and the quiet
fallback applies. Measured 2026-12-28: unscoped, a finished ACK
turn stayed open and its panel filled with unrelated chats' agents
while other work was running.
