// In-process live channel for panel events (instant loop, Phase 1 step 6).
//
// Every panel event published by this process (panel-bus.js) is also
// handed here. The standalone server (proxy.js, outside the editor)
// streams it to the panel over SSE the moment it is published:
//   GET /v1/muse/events   (same bearer token as /v1)
// A short ring buffer lets a panel that (re)connects catch up from its
// Last-Event-ID. The NDJSON file stays the durable record (reload,
// other processes such as OpenCode); SSE is only the fast path.
// No timers here, no polling: subscribers are called synchronously.

const RING = 2_000;
const ring = [];
const subscribers = new Set();

export function _resetEventHub() {
  ring.length = 0;
  subscribers.clear();
}

/** Publish already-stamped panel events (each has a unique eid). */
export function hubPublish(events) {
  for (const ev of events) {
    ring.push(ev);
    if (ring.length > RING) ring.shift();
    for (const fn of subscribers) {
      try { fn(ev); } catch { /* a slow or broken client never breaks a turn */ }
    }
  }
}

/** Events after lastEid (all buffered when lastEid is unknown/null). */
export function hubSince(lastEid) {
  if (!lastEid) return [...ring];
  const i = ring.findIndex((e) => e.eid === lastEid);
  return i === -1 ? [...ring] : ring.slice(i + 1);
}

export function hubSubscribe(fn) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

/** Serve one SSE client: replay since Last-Event-ID, then live events. */
export function serveEventStream(req, res, { keepAliveMs = 15_000 } = {}) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();
  const send = (ev) => {
    if (res.writableEnded) return;
    res.write(`id: ${ev.eid}\ndata: ${JSON.stringify(ev)}\n\n`);
  };
  res.write(": muse events\n\n");
  for (const ev of hubSince(req.headers["last-event-id"] ?? null)) send(ev);
  const unsubscribe = hubSubscribe(send);
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(": keep-alive\n\n");
  }, keepAliveMs);
  keepAlive.unref?.();
  const end = () => { unsubscribe(); clearInterval(keepAlive); };
  req.on("close", end);
  res.on("close", end);
}
