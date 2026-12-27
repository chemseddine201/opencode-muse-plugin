// CLI dispatch for opencode-muse-plugin: install / update / serve /
// serve-extend / restore-antigravity. Thin routing over installer.js and
// antigravity-install.js; no install logic of its own.
import { HELP, parseArgs } from "./installer-cli.js";
import { restoreAntigravity } from "./antigravity-install.js";
import { install } from "./installer.js";

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  if (opts.help || opts.command === "help") {
    console.log(HELP);
    return 0;
  }
  if (opts.command === "doctor") {
    const { runDoctor, formatDoctorReport, runSubagentsShape } =
      await import("./doctor.js");
    if (opts.subagentsShape) {
      const shape = runSubagentsShape({});
      console.log(shape.text);
      return shape.ok ? 0 : 1;
    }
    const report = runDoctor({});
    console.log(formatDoctorReport(report));
    return report.ok ? 0 : 1;
  }
  if (opts.command === "pc-agent") {
    return pcAgentMain(opts);
  }
  if (opts.command === "serve") {
    return serveMain(opts);
  }
  if (opts.command === "serve-extend") {
    return serveExtendMain(opts);
  }
  if (opts.command === "restore-antigravity") {
    try {
      restoreAntigravity({ port: opts.port ?? undefined, extendPort: opts.extendPort ?? undefined, dryRun: opts.dryRun });
      return 0;
    } catch (e) {
      console.error(`Restore failed: ${e.message}`);
      return 1;
    }
  }
  if (opts.command === "update") {
    try {
      const { runUpdate } = await import("./update.js");
      const result = await runUpdate(opts, {
        installFn: (o) => install({ ...o, checkUpdates: false }),
      });
      return result.error ? 1 : 0;
    } catch (e) {
      console.error(`Update failed: ${e.message}`);
      return 1;
    }
  }
  if (opts.command !== "install") {
    console.error(`Unknown command: ${opts.command} (supported: install, update, doctor, serve, serve-extend, pc-agent, restore-antigravity; try --help)`);
    return 2;
  }
  try {
    install({ ...opts, checkUpdates: true });
    return 0;
  } catch (e) {
    console.error(`Install failed: ${e.message}`);
    return 1;
  }
}

async function serveMain(opts) {
  const { startProxy } = await import("./proxy.js");
  const { MODEL_ID } = await import("./core.js");
  try {
    const { port, tokenPath } = await startProxy({ port: opts.port ?? undefined });
    console.log(`opencode-muse-plugin proxy listening on http://127.0.0.1:${port}/v1`);
    console.log(`Model: ${MODEL_ID}  |  Auth: Bearer token from ${tokenPath ?? "OPENCODE_MUSE_PLUGIN_TOKEN"}`);
    console.log("Localhost only. Keep the token private; Ctrl+C to stop.");
    import("./update.js")
      .then(({ checkForUpdateNotice }) => checkForUpdateNotice({}))
      .catch(() => {});
    return 0; // server keeps the process alive
  } catch (e) {
    console.error(`Failed to start proxy: ${e.message}`);
    return 1;
  }
}

async function serveExtendMain(opts) {
  const { startProxy } = await import("./proxy.js");
  const { startExtendProxy } = await import("./antigravity-extend.js");
  const { MODEL_ID } = await import("./core.js");
  try {
    const proxy = await startProxy({ port: opts.port ?? undefined });
    const extend = await startExtendProxy({
      token: proxy.token, proxyPort: proxy.port, port: opts.extendPort ?? undefined,
    });
    console.log(`opencode-muse-plugin proxy listening on http://127.0.0.1:${proxy.port}/v1`);
    console.log(`Antigravity extend proxy listening on http://127.0.0.1:${extend.port} (model: ${MODEL_ID})`);
    console.log("Native Antigravity models are forwarded to Google untouched;");
    console.log("only Muse Desktop requests go to your personal Muse via muse-cli.");
    console.log("Localhost only. Keep this running while Antigravity is open; Ctrl+C to stop.");
    console.log("Safe request logs below: method/path/status/upstream/native count/catalog counts only; no tokens or bodies.");
    console.log("Undo extend mode with: npx opencode-muse-plugin restore-antigravity");
    import("./update.js")
      .then(({ checkForUpdateNotice }) => checkForUpdateNotice({}))
      .catch(() => {});
    return 0; // servers keep the process alive
  } catch (e) {
    console.error(`Failed to start extend proxies: ${e.message}`);
    return 1;
  }
}

async function pcAgentMain(opts) {
  const { startPcAgent } = await import("./pc-agent.js");
  try {
    const agent = await startPcAgent({
      host: opts.host ?? undefined,
      port: opts.port ?? undefined,
      rotateToken: opts.rotateToken,
    });
    console.log(`pc-agent listening on http://${agent.host}:${agent.port} (optional, opt-in)`
      + `${agent.hostAuto || agent.portAuto ? " [host/port automatic]" : ""}`);
    console.log(`Token file: ${agent.tokenPath} (fingerprint ${agent.fingerprint}; keep the token private)`);
    console.log("WARNING: the token is full remote code execution as your user.");
    console.log("Private network only (loopback/LAN/Tailscale); never port-forward. Ctrl+C to stop.");
    console.log("Every command will be logged visibly below.");
    return 0; // server keeps the process alive
  } catch (e) {
    console.error(`Failed to start pc-agent: ${e.message}`);
    return 1;
  }
}
