// Optional PC-agent server (unreleased branch): opt-in, private-bind only,
// token auth (timing-safe), visible logging, rotation, caps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectPcAgentHost, isPrivateBindHost, parsePcAgentArgs,
  pcAgentTokenPath, startPcAgent, tokenFingerprint,
} from "../server/pc-agent.js";
import * as wrapper from "../src/pc-agent.js";
import { parseArgs } from "../src/installer-cli.js";

function tempHome() {
  return mkdtempSync(join(tmpdir(), "pc-agent-test-"));
}

async function call(agent, path, { token, method = "GET", body } = {}) {
  const res = await fetch(`http://127.0.0.1:${agent.port}${path}`, {
    method,
    headers: {
      ...(token ? { "x-token": token } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

test("isPrivateBindHost: loopback/private/Tailscale only", () => {
  for (const ok of ["127.0.0.1", "localhost", "::1", "10.0.0.5",
    "172.16.1.2", "172.31.255.1", "192.168.1.10", "100.79.240.78",
    "169.254.1.1", "fe80::1", "fd00::1"]) {
    assert.equal(isPrivateBindHost(ok), true, ok);
  }
  for (const bad of ["0.0.0.0", "::", "8.8.8.8", "172.32.0.1",
    "100.128.0.1", "example.com", "", "1.2.3.4"]) {
    assert.equal(isPrivateBindHost(bad), false, bad);
  }
});

test("pc-agent: auth, ping, exec, logging, token file", async () => {
  const home = tempHome();
  const logs = [];
  const agent = await startPcAgent({
    host: "127.0.0.1", port: 0, home, env: {}, log: (l) => logs.push(l),
  });
  try {
    const token = readFileSync(pcAgentTokenPath({}, home), "utf8").trim();
    assert.ok(token.length >= 64);
    assert.equal(agent.fingerprint, tokenFingerprint(token));
    assert.ok(!logs.join("\n").includes(token));
    if (process.platform !== "win32") {
      assert.equal(statSync(pcAgentTokenPath({}, home)).mode & 0o777, 0o600);
    }
    assert.equal((await call(agent, "/ping")).status, 403);
    assert.equal((await call(agent, "/ping", { token: "wrong" })).status, 403);
    const ping = await call(agent, "/ping", { token });
    assert.equal(ping.status, 200);
    assert.equal(ping.json.ok, true);
    const exec = await call(agent, "/exec", {
      token, method: "POST", body: { cmd: "echo pc-agent-ok" },
    });
    assert.equal(exec.status, 200);
    assert.equal(exec.json.code, 0);
    assert.match(exec.json.stdout, /pc-agent-ok/);
    // Command visibly logged; token never logged.
    assert.ok(logs.some((l) => l.includes("exec: echo pc-agent-ok")));
    assert.ok(!logs.join("\n").includes(token));
    assert.equal((await call(agent, "/nope", { token })).status, 404);
    const noCmd = await call(agent, "/exec", {
      token, method: "POST", body: {},
    });
    assert.equal(noCmd.status, 400);
  } finally { await agent.close(); }
});

test("pc-agent: rotate invalidates old token immediately", async () => {
  const home = tempHome();
  const agent = await startPcAgent({
    host: "127.0.0.1", port: 0, home, env: {}, log: () => {},
  });
  try {
    const oldToken = readFileSync(pcAgentTokenPath({}, home), "utf8").trim();
    const rotated = await call(agent, "/rotate", { token: oldToken, method: "POST" });
    assert.equal(rotated.status, 200);
    assert.ok(rotated.json.token && rotated.json.token !== oldToken);
    assert.equal((await call(agent, "/ping", { token: oldToken })).status, 403);
    assert.equal(
      (await call(agent, "/ping", { token: rotated.json.token })).status, 200);
    assert.equal(
      readFileSync(pcAgentTokenPath({}, home), "utf8").trim(),
      rotated.json.token);
  } finally { await agent.close(); }
});

test("pc-agent: refuses public bind; CLI parses pc-agent options", async () => {
  await assert.rejects(
    startPcAgent({ host: "0.0.0.0", port: 0, home: tempHome(), env: {} }),
    /Refusing to bind/);
  await assert.rejects(
    startPcAgent({ host: "8.8.8.8", port: 0, home: tempHome(), env: {} }),
    /Refusing to bind/);
  const opts = parseArgs(["pc-agent", "--host", "100.79.240.78",
    "--port", "8790", "--rotate-token"]);
  assert.equal(opts.command, "pc-agent");
  assert.equal(opts.host, "100.79.240.78");
  assert.equal(opts.port, 8790);
  assert.equal(opts.rotateToken, true);
});

test("pc-agent: auth failures rate-limited", async () => {
  const agent = await startPcAgent({
    host: "127.0.0.1", port: 0, home: tempHome(), env: {}, log: () => {},
  });
  try {
    let last;
    for (let i = 0; i < 11; i++) {
      last = await call(agent, "/ping", { token: "wrong" });
    }
    assert.equal(last.status, 429);
  } finally { await agent.close(); }
});

test("pc-agent: /read returns file content, caps and errors honestly", async () => {
  const home = tempHome();
  const logs = [];
  const agent = await startPcAgent({
    host: "127.0.0.1", port: 0, home, env: {}, log: (l) => logs.push(l),
  });
  try {
    const token = readFileSync(pcAgentTokenPath({}, home), "utf8").trim();
    const file = join(home, "note.txt");
    writeFileSync(file, "hello-read");
    assert.equal((await call(agent, "/read", {
      method: "POST", body: { path: file },
    })).status, 403);
    const read = await call(agent, "/read", {
      token, method: "POST", body: { path: file },
    });
    assert.equal(read.status, 200);
    assert.equal(read.json.content, "hello-read");
    assert.equal(read.json.size, 10);
    assert.ok(logs.some((l) => l.includes(`read: ${file}`)));
    assert.equal((await call(agent, "/read", {
      token, method: "POST", body: {},
    })).status, 400);
    assert.equal((await call(agent, "/read", {
      token, method: "POST", body: { path: join(home, "missing.txt") },
    })).status, 404);
    assert.equal((await call(agent, "/read", {
      token, method: "POST", body: { path: home },
    })).status, 400);
  } finally { await agent.close(); }
});

test("pc-agent: src wrapper re-exports server module; standalone args parse", () => {
  assert.equal(wrapper.startPcAgent, startPcAgent);
  assert.equal(wrapper.isPrivateBindHost, isPrivateBindHost);
  const opts = parsePcAgentArgs(["--host", "192.168.1.10", "--port", "8791",
    "--rotate-token", "--token-file", "/tmp/tok"]);
  assert.deepEqual(opts, { host: "192.168.1.10", port: 8791,
    rotateToken: true, tokenPath: "/tmp/tok", help: false });
  assert.equal(parsePcAgentArgs(["--help"]).help, true);
  assert.throws(() => parsePcAgentArgs(["--nope"]), /Unknown option/);
  assert.throws(() => parsePcAgentArgs(["--port", "99999"]), /--port/);
});

test("pc-agent: standalone server/index.js runs on its own", async () => {
  const home = tempHome();
  // fileURLToPath, not URL.pathname: on Windows pathname is
  // "/D:/..." which node cannot open (child exited 1, no output).
  const entry = fileURLToPath(new URL("../server/index.js", import.meta.url));
  const child = spawn(process.execPath,
    [entry, "--host", "127.0.0.1", "--port", "0"],
    { env: { ...process.env, HOME: home, USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, ".config"), PC_AGENT_TOKEN_FILE: "" },
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  try {
    const out = await new Promise((resolve, reject) => {
      let buf = "";
      let err = "";
      const timer = setTimeout(
        () => reject(new Error(`no startup line: ${buf} ${err}`)), 10000);
      child.stdout.on("data", (d) => {
        buf += d;
        if (buf.includes("pc-agent listening")) { clearTimeout(timer); resolve(buf); }
      });
      child.stderr.on("data", (d) => { err += d; });
      child.on("error", (e) => { clearTimeout(timer); reject(e); });
      // "close", not "exit": exit can fire before stdout/stderr pipes
      // flush on Windows, yielding an empty failure message.
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(
          `exited code=${code} signal=${signal}\nstdout: ${buf}\nstderr: ${err}`,
        ));
      });
    });
    const port = Number(out.match(/127\.0\.0\.1:(\d+)/)[1]);
    assert.ok(port > 0);
    const token = readFileSync(
      join(home, ".config", "opencode-muse-plugin", "pc-agent-token"),
      "utf8").trim();
    assert.ok(!out.includes(token));
    const res = await fetch(`http://127.0.0.1:${port}/ping`,
      { headers: { "x-token": token } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
  } finally { child.kill(); }
});

test("pc-agent: auto host prefers Tailscale, else loopback, public ignored", () => {
  const v4 = (address, internal = false) =>
    ({ address, family: "IPv4", internal });
  // Tailscale wins even when listed after LAN/public entries.
  assert.equal(detectPcAgentHost({
    eth0: [v4("192.168.1.10"), v4("8.8.8.8")],
    tailscale0: [v4("100.79.240.78")],
  }), "100.79.240.78");
  // No Tailscale: LAN/public are never auto-selected.
  assert.equal(detectPcAgentHost({
    eth0: [v4("192.168.1.10"), v4("203.0.113.5")],
  }), "127.0.0.1");
  // Internal / IPv6 / empty shapes fall back to loopback.
  assert.equal(detectPcAgentHost({
    lo: [v4("100.100.1.1", true)],
    eth0: [{ address: "fd00::1", family: "IPv6", internal: false }],
  }), "127.0.0.1");
  assert.equal(detectPcAgentHost({}), "127.0.0.1");
  assert.equal(detectPcAgentHost(null), "127.0.0.1");
  // CGNAT edges: 100.64..100.127 only.
  assert.equal(detectPcAgentHost({ t: [v4("100.128.0.1")] }), "127.0.0.1");
  assert.equal(detectPcAgentHost({ t: [v4("100.127.0.1")] }), "100.127.0.1");
});

test("pc-agent: automatic port falls forward when busy; explicit is exact", async () => {
  const home = tempHome();
  const logs = [];
  const first = await startPcAgent({
    host: "127.0.0.1", port: 0, home, env: {}, log: () => {},
  });
  try {
    // Automatic: starts at the busy port, lands on the next free one.
    const auto = await startPcAgent({
      host: "127.0.0.1", home, env: {}, log: (l) => logs.push(l),
      _autoPortStart: first.port,
    });
    try {
      assert.equal(auto.portAuto, true);
      assert.ok(auto.port > first.port, `${auto.port} > ${first.port}`);
      assert.ok(logs.some((l) => l.includes(`port ${first.port} busy`)));
      const token = readFileSync(pcAgentTokenPath({}, home), "utf8").trim();
      assert.equal((await call(auto, "/ping", { token })).status, 200);
    } finally { await auto.close(); }
    // Explicit busy port: exact, error surfaces, no silent fallback.
    await assert.rejects(
      startPcAgent({ host: "127.0.0.1", port: first.port, home, env: {} }),
      (e) => e?.code === "EADDRINUSE");
  } finally { await first.close(); }
});

test("pc-agent: omitted host auto-detects (loopback without Tailscale)", async () => {
  const agent = await startPcAgent({
    port: 0, home: tempHome(), env: {}, log: () => {}, _interfaces: {},
  });
  try {
    assert.equal(agent.host, "127.0.0.1");
    assert.equal(agent.hostAuto, true);
    assert.equal(agent.portAuto, false);
  } finally { await agent.close(); }
});

test("computer-use: serve/serve-extend flag parsing, off by default", () => {
  assert.equal(parseArgs(["serve"]).computerUse, false);
  assert.equal(parseArgs(["serve-extend"]).computerUse, false);
  assert.equal(parseArgs(["serve", "--computer-use"]).computerUse, true);
  assert.equal(parseArgs(["serve-extend", "--computer-use"]).computerUse, true);
  assert.equal(parseArgs(["serve-extend", "--use-computer"]).computerUse, true);
  const o = parseArgs(["serve", "--computer-use",
    "--computer-use-host", "127.0.0.1", "--computer-use-port=0"]);
  assert.equal(o.computerUseHost, "127.0.0.1");
  assert.equal(o.computerUsePort, 0);
  // Proxy --port stays the proxy's; it never doubles as pc-agent port.
  assert.equal(parseArgs(["serve", "--port", "8787"]).computerUsePort, null);
});

test("computer-use: combined start in serve process; no flag, no server", async () => {
  const { maybeStartComputerUse, closeServers } =
    await import("../src/installer-main.js");
  assert.equal(await maybeStartComputerUse({ computerUse: false }), null);
  const home = tempHome();
  const agent = await maybeStartComputerUse(
    { computerUse: true, computerUseHost: "127.0.0.1", computerUsePort: 0 },
    { home, env: {}, quiet: true, log: () => {} });
  try {
    assert.ok(agent.port > 0);
    const token = readFileSync(pcAgentTokenPath({}, home), "utf8").trim();
    assert.equal((await call(agent, "/ping", { token })).status, 200);
    assert.equal((await call(agent, "/ping", { token: "wrong" })).status, 403);
  } finally { await closeServers([agent]); }
});

test("pairing: written on start (0600, no token), removed on close", async () => {
  const { existsSync } = await import("node:fs");
  const { pcAgentPairingPath, readPairing } =
    await import("../server/pairing.js");
  const home = tempHome();
  const agent = await startPcAgent({
    host: "127.0.0.1", port: 0, home, env: {}, log: () => {},
  });
  const pairingPath = pcAgentPairingPath({}, home);
  assert.equal(agent.pairingPath, pairingPath);
  assert.ok(existsSync(pairingPath));
  if (process.platform !== "win32") {
    assert.equal(statSync(pairingPath).mode & 0o777, 0o600);
  }
  const raw = readFileSync(pairingPath, "utf8");
  const token = readFileSync(pcAgentTokenPath({}, home), "utf8").trim();
  assert.ok(!raw.includes(token), "pairing file must never contain token");
  const pairing = readPairing({}, home);
  assert.equal(pairing.host, "127.0.0.1");
  assert.equal(pairing.port, agent.port);
  assert.equal(pairing.endpoint, `http://127.0.0.1:${agent.port}`);
  assert.equal(pairing.tokenFile, pcAgentTokenPath({}, home));
  await agent.close();
  assert.ok(!existsSync(pairingPath), "pairing removed on shutdown");
  assert.equal(readPairing({}, home), null);
});

test("computer-use helper: reads pairing+token locally, never prints token", async () => {
  const { runComputerUse } = await import("../server/client.js");
  const home = tempHome();
  // No pairing yet: honest usage error, no crash.
  const errs = [];
  assert.equal(await runComputerUse(["ping"], {
    home, env: {}, stdout: () => {}, stderr: (l) => errs.push(l),
  }), 2);
  assert.match(errs.join("\n"), /No pc-agent pairing file/);
  const agent = await startPcAgent({
    host: "127.0.0.1", port: 0, home, env: {}, log: () => {},
  });
  try {
    const token = readFileSync(pcAgentTokenPath({}, home), "utf8").trim();
    const out = [];
    const err = [];
    const io = { home, env: {},
      stdout: (l) => out.push(l), stderr: (l) => err.push(l) };
    assert.equal(await runComputerUse(["ping"], io), 0);
    assert.match(out.join("\n"), /"ok":true/);
    assert.equal(await runComputerUse(["exec", "echo helper-ok"], io), 0);
    assert.match(out.join("\n"), /helper-ok/);
    const file = join(home, "note.txt");
    writeFileSync(file, "helper-read-ok");
    assert.equal(await runComputerUse(["read", file], io), 0);
    assert.match(out.join("\n"), /helper-read-ok/);
    assert.ok(!out.join("\n").includes(token));
    assert.ok(!err.join("\n").includes(token));
    // CLI surface: raw args pass through untouched.
    const opts = parseArgs(["computer-use", "exec", "echo", "--flag"]);
    assert.equal(opts.command, "computer-use");
    assert.deepEqual(opts.computerUseArgs, ["exec", "echo", "--flag"]);
  } finally { await agent.close(); }
});

test("prompt injection: endpoint + token-file path, never token value", async () => {
  const { computerUseInstruction, readPairing } =
    await import("../server/pairing.js");
  const { buildPrompt } = await import("../src/core.js");
  const { computerUseForPrompt } = await import("../src/delta.js");
  const home = tempHome();
  // No pairing: no injection.
  assert.equal(computerUseForPrompt({ env: {}, home }), null);
  const agent = await startPcAgent({
    host: "127.0.0.1", port: 0, home, env: {}, log: () => {},
  });
  try {
    const token = readFileSync(pcAgentTokenPath({}, home), "utf8").trim();
    const instruction = computerUseForPrompt({ env: {}, home });
    assert.ok(instruction.includes(`http://127.0.0.1:${agent.port}`));
    assert.ok(instruction.includes(pcAgentTokenPath({}, home)));
    assert.ok(instruction.includes("computer-use exec"));
    assert.ok(!instruction.includes(token));
    const prompt = buildPrompt({
      prompt: [{ role: "user", content: "hi" }], tools: [],
      computerUse: instruction,
    });
    assert.ok(prompt.includes("COMPUTER USE"));
    assert.ok(prompt.includes(`http://127.0.0.1:${agent.port}`));
    assert.ok(!prompt.includes(token));
    // Opt-out env disables injection even while paired.
    assert.equal(computerUseForPrompt({
      env: { OPENCODE_MUSE_PLUGIN_COMPUTER_USE: "off" }, home,
    }), null);
    assert.ok(readPairing({}, home));
    assert.equal(computerUseInstruction(null), null);
  } finally { await agent.close(); }
});

test("token paths are cwd-independent; relative overrides use config dir", async () => {
  const { appConfigDir, ensurePcAgentToken } =
    await import("../server/pc-agent.js");
  const { pcAgentPairingPath } = await import("../server/pairing.js");
  const home = tempHome();
  const before = process.cwd();
  try {
    process.chdir(tmpdir());
    assert.equal(pcAgentTokenPath({}, home),
      join(home, ".config", "opencode-muse-plugin", "pc-agent-token"));
    // Relative XDG ignored; relative token/pairing overrides anchored
    // to the config dir, so any startup folder finds the same files.
    assert.equal(appConfigDir({ XDG_CONFIG_HOME: "relative" }, home),
      join(home, ".config", "opencode-muse-plugin"));
    assert.equal(pcAgentTokenPath({ PC_AGENT_TOKEN_FILE: "tok" }, home),
      join(home, ".config", "opencode-muse-plugin", "tok"));
    assert.equal(pcAgentPairingPath({ PC_AGENT_PAIRING_FILE: "pair.json" }, home),
      join(home, ".config", "opencode-muse-plugin", "pair.json"));
    const a = ensurePcAgentToken({}, home);
    process.chdir(home);
    const b = ensurePcAgentToken({}, home);
    assert.equal(b.token, a.token);
    assert.equal(b.created, false);
  } finally { process.chdir(before); }
});

test("legacy .pc-agent-token is reused, never silently rotated", async () => {
  const { ensurePcAgentToken } = await import("../server/pc-agent.js");
  const { mkdirSync } = await import("node:fs");
  const home = tempHome();
  const legacy = "a".repeat(64);
  mkdirSync(join(home, ".config", "opencode-muse-plugin"), { recursive: true });
  writeFileSync(join(home, ".config", "opencode-muse-plugin",
    ".pc-agent-token"), legacy + "\n");
  const got = ensurePcAgentToken({}, home);
  assert.equal(got.token, legacy);
  assert.equal(got.created, false);
  assert.ok(got.migratedFrom.endsWith(".pc-agent-token"));
  assert.equal(readFileSync(pcAgentTokenPath({}, home), "utf8").trim(), legacy);
});

test("self-heal: server adopts token file; helper retries once on 403", async () => {
  const { runComputerUse } = await import("../server/client.js");
  const home = tempHome();
  const agent = await startPcAgent({
    host: "127.0.0.1", port: 0, home, env: {}, log: () => {},
  });
  try {
    // Token file changed after startup (the reported 403): a client
    // reading the file must succeed with no owner intervention.
    const rotated = "b".repeat(64);
    writeFileSync(pcAgentTokenPath({}, home), rotated + "\n");
    assert.equal((await call(agent, "/ping", { token: rotated })).status, 200);
    // Helper: first attempt 403 (stale token), re-reads files, retries.
    let calls = 0;
    const fetchImpl = async (url, opts) => {
      calls++;
      if (calls === 1) {
        writeFileSync(pcAgentTokenPath({}, home), "c".repeat(64) + "\n");
        return { status: 403, json: async () => ({ error: "forbidden" }) };
      }
      assert.equal(opts.headers["x-token"], "c".repeat(64));
      return { status: 200, json: async () => ({ ok: true }) };
    };
    const out = [];
    assert.equal(await runComputerUse(["ping"], {
      home, env: {}, fetchImpl,
      stdout: (l) => out.push(l), stderr: () => {},
    }), 0);
    assert.equal(calls, 2);
    // Dead server: precise stale-pairing error, not a bare failure.
    const errs = [];
    assert.equal(await runComputerUse(["ping"], {
      home, env: {},
      fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
      stdout: () => {}, stderr: (l) => errs.push(l),
    }), 1);
    assert.match(errs.join("\n"), /stale pairing \/ server stopped/);
  } finally { await agent.close(); }
});

// Exact owner scenario 2026-12-28: legacy token at <root>/.pc-agent-token,
// plugin clone at <root>/server/opencode-muse-plugin/server/, cloud
// client (pc.py) holding the legacy token, fresh config token already
// generated by an earlier start => was permanent 403.
function ownerLayout() {
  const root = tempHome(); // stands in for D:\Muse\Romanov
  const moduleDir = join(root, "server", "opencode-muse-plugin", "server");
  const home = join(root, "home");
  return { root, moduleDir, home };
}

test("legacy token 3 ancestors up is adopted on first start", async () => {
  const { ensurePcAgentToken } = await import("../server/pc-agent.js");
  const { mkdirSync } = await import("node:fs");
  const { root, moduleDir, home } = ownerLayout();
  mkdirSync(moduleDir, { recursive: true });
  const legacy = "d".repeat(64);
  writeFileSync(join(root, ".pc-agent-token"), legacy + "\n");
  const got = ensurePcAgentToken({}, home, undefined, moduleDir);
  assert.equal(got.token, legacy);
  assert.equal(got.created, false);
});

test("stale-client 403 heals: legacy token adopted, stable on restart", async () => {
  const { mkdirSync } = await import("node:fs");
  const { root, moduleDir, home } = ownerLayout();
  mkdirSync(moduleDir, { recursive: true });
  const legacy = "e".repeat(64); // what pc.py holds
  writeFileSync(join(root, ".pc-agent-token"), legacy + "\n");
  // Earlier start already generated a different config token.
  mkdirSync(join(home, ".config", "opencode-muse-plugin"), { recursive: true });
  writeFileSync(pcAgentTokenPath({}, home), "f".repeat(64) + "\n");
  const logs = [];
  let agent = await startPcAgent({
    host: "127.0.0.1", port: 0, home, env: {},
    log: (l) => logs.push(l), _moduleDir: moduleDir,
  });
  try {
    // pc.py-style POST /ping with the legacy token: heals, not 403.
    const res = await call(agent, "/ping",
      { token: legacy, method: "POST", body: {} });
    assert.equal(res.status, 200);
    assert.ok(logs.join("\n").includes("legacy token adopted"));
    assert.ok(!logs.join("\n").includes(legacy));
    assert.equal(readFileSync(pcAgentTokenPath({}, home), "utf8").trim(), legacy);
    // Wrong token still rejected.
    assert.equal((await call(agent, "/ping", { token: "0".repeat(64) })).status, 403);
  } finally { await agent.close(); }
  // Restart from a different cwd: same stable token, no re-alignment.
  const before = process.cwd();
  process.chdir(root);
  try {
    agent = await startPcAgent({
      host: "127.0.0.1", port: 0, home, env: {}, log: () => {},
      _moduleDir: moduleDir,
    });
    try {
      assert.equal(agent.fingerprint, tokenFingerprint(legacy));
      assert.equal((await call(agent, "/ping", { token: legacy })).status, 200);
    } finally { await agent.close(); }
  } finally { process.chdir(before); }
});

test("rotate syncs legacy files; old legacy token cannot resurrect", async () => {
  const { mkdirSync } = await import("node:fs");
  const { root, moduleDir, home } = ownerLayout();
  mkdirSync(moduleDir, { recursive: true });
  const legacy = "1".repeat(64);
  writeFileSync(join(root, ".pc-agent-token"), legacy + "\n");
  const agent = await startPcAgent({
    host: "127.0.0.1", port: 0, home, env: {}, log: () => {},
    _moduleDir: moduleDir,
  });
  try {
    const rotated = await call(agent, "/rotate",
      { token: legacy, method: "POST", body: {} });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.json.token, legacy);
    assert.equal(readFileSync(join(root, ".pc-agent-token"), "utf8").trim(),
      rotated.json.token);
    assert.equal((await call(agent, "/ping", { token: legacy })).status, 403);
    assert.equal((await call(agent, "/ping",
      { token: rotated.json.token })).status, 200);
  } finally { await agent.close(); }
});

test("computer-use status/token-path: canonical cached path, fingerprint only, works stopped", async () => {
  const { runComputerUse, computerUseStatus } =
    await import("../server/client.js");
  const home = tempHome();
  // Before first start: fixed path reported, token not yet generated.
  let out = [];
  const io = { home, env: {}, stdout: (l) => out.push(l), stderr: () => {} };
  assert.equal(await runComputerUse(["token-path"], io), 0);
  assert.equal(out[0], pcAgentTokenPath({}, home));
  assert.equal(computerUseStatus({}, home).tokenExists, false);
  const agent = await startPcAgent({
    host: "127.0.0.1", port: 0, home, env: {}, log: () => {},
  });
  const token = readFileSync(pcAgentTokenPath({}, home), "utf8").trim();
  try {
    out = [];
    assert.equal(await runComputerUse(["status"], io), 0);
    const status = JSON.parse(out.join("\n"));
    assert.equal(status.tokenPath, pcAgentTokenPath({}, home));
    assert.equal(status.tokenExists, true);
    assert.equal(status.tokenFingerprint, tokenFingerprint(token));
    assert.equal(status.pairing.endpoint, `http://127.0.0.1:${agent.port}`);
    assert.equal(status.pairing.fingerprintMatches, true);
    assert.ok(!out.join("\n").includes(token));
  } finally { await agent.close(); }
  // Stopped: pairing gone, token still cached at the same fixed path.
  const stopped = computerUseStatus({}, home);
  assert.equal(stopped.pairing, null);
  assert.equal(stopped.tokenExists, true);
  assert.equal(stopped.tokenFingerprint, tokenFingerprint(token));
});
