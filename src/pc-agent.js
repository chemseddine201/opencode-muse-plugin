// Compatibility wrapper: the PC-agent server now lives in the
// standalone top-level `server/` folder (downloadable on its own,
// runnable with `node server/index.js`). The plugin CLI and the
// `opencode-muse-plugin/pc-agent` export keep working through here.
export * from "../server/pc-agent.js";
