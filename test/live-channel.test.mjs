// Live channel of the standalone server: SSE at /v1/muse/events, the
// full copy (eid, at, origin) and the file holding the same events.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { createProxyServer } from "../src/proxy.js";
import { createPanelTurn } from "../src/panel-bus.js";
import { _resetEventHub } from "../src/event-hub.js";

const tmp = () => mkdtempSync(join(tmpdir(), "live-"));

beforeEach(() => _resetEventHub());

function sseGet(port, token, lastId) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/v1/muse/events",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(lastId ? { "last-event-id": lastId } : {}) } }, (res) => resolve({ res, req }));
    req.on("error", reject);
    req.end();
  });
}

test("live channel: SSE needs the token, streams events as published, replays by id", async () => {
  const dir = tmp();
  const server = createProxyServer({ token: "tok" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const denied = await sseGet(port, null);
    assert.equal(denied.res.statusCode, 401);
    denied.res.resume();
    const { res, req } = await sseGet(port, "tok");
    assert.equal(res.statusCode, 200);
    const got = [];
    res.setEncoding("utf8");
    let buf = "";
    res.on("data", (d) => {
      buf += d;
      for (const m of buf.matchAll(/data: (.+)\n\n/g)) got.push(JSON.parse(m[1]));
      buf = buf.slice(buf.lastIndexOf("\n\n") + 2);
    });
    const turn = createPanelTurn({ env: { OPENCODE_MUSE_PLUGIN_PANEL_FILE: join(dir, "p.ndjson") } });
    const t0 = Date.now();
    turn.wrap(() => {})({ kind: "watch", src: "watch", event: "agent.status", seq: 7,
      at: t0, agent: "main", text: "Searching the web" });
    await new Promise((r) => setTimeout(r, 100));
    turn.finish("done");
    await new Promise((r) => setTimeout(r, 100));
    req.destroy();
    assert.ok(got.length >= 4, `got ${got.length} live events`);
    assert.ok(got.every((e) => e.eid && e.at), "every event has an id and a time");
    const row = got.find((e) => e.kind === "row" && e.title?.includes("Searching"));
    assert.deepEqual(row.origin, { src: "watch", event: "agent.status", seq: 7, at: t0, agent: "main" },
      "full copy: where the row came from, exactly");
    const fileLines = readFileSync(join(dir, "p.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(fileLines.map((e) => e.eid), got.map((e) => e.eid),
      "the file holds the same events, same ids (durable record)");
    const replay = await sseGet(port, "tok", got[1].eid);
    let text = "";
    replay.res.setEncoding("utf8");
    replay.res.on("data", (d) => { text += d; });
    await new Promise((r) => setTimeout(r, 100));
    replay.req.destroy();
    const ids = [...text.matchAll(/^id: (.+)$/gm)].map((m) => m[1]);
    assert.deepEqual(ids, got.slice(2).map((e) => e.eid), "catch-up starts after Last-Event-ID");
  } finally {
    server.close();
  }
});
