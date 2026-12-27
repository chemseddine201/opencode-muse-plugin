#!/usr/bin/env node
// Standalone entry point for the optional PC-agent server.
// Download this `server/` folder on its own and run:
//   node index.js
// Host/port are automatic (Tailscale if present, else loopback;
// port 8790 or next free) and printed at startup. Optional flags:
//   [--host <ip>] [--port <n>] [--rotate-token] [--token-file <path>]
// Node >= 18, zero dependencies. See README.md in this folder.
// WARNING: the token is full remote code execution as your user.
// Opt-in only: nothing starts this server except you, explicitly.
import {
  PC_AGENT_HELP, parsePcAgentArgs, startPcAgent,
} from "./pc-agent.js";

let opts;
try {
  opts = parsePcAgentArgs(process.argv.slice(2));
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
if (opts.help) {
  console.log(PC_AGENT_HELP);
  process.exit(0);
}
try {
  const agent = await startPcAgent({
    host: opts.host,
    port: opts.port,
    rotateToken: opts.rotateToken,
    tokenPath: opts.tokenPath,
  });
  console.log(`pc-agent listening on http://${agent.host}:${agent.port} (optional, opt-in)`
    + `${agent.hostAuto || agent.portAuto ? " [host/port automatic]" : ""}`);
  console.log(`Token file: ${agent.tokenPath} (fingerprint ${agent.fingerprint}; keep the token private)`);
  console.log(`Pairing file: ${agent.pairingPath} (automatic; endpoint + token-file path only, no token)`);
  console.log("Assistant pairs automatically via: node client.js ping");
  console.log("WARNING: the token is full remote code execution as your user.");
  console.log("Private network only (loopback/LAN/Tailscale); never port-forward. Ctrl+C to stop.");
  console.log("Every command and file read will be logged visibly below.");
  // Ctrl+C / SIGTERM: close cleanly so the pairing file is removed.
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, async () => {
      console.log("\nStopping pc-agent...");
      await agent.close();
      process.exit(0);
    });
  }
} catch (e) {
  // Always a clear fatal on stderr (never a silent exit 1).
  console.error(`Failed to start pc-agent: ${e?.message ?? e}`);
  if (e?.code) console.error(`Error code: ${e.code}`);
  process.exit(1);
}
