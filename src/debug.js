// Optional diagnosis log: set OPENCODE_MUSE_PLUGIN_DEBUG_LOG=/path/to/file.log
// (legacy CHEMSEDDINE201_DEBUG_LOG / ROMANOV_DEBUG_LOG also work) and every raw model reply plus its
// parsed kind is appended there. Off by default; never throws.
import { appendFileSync } from "node:fs";

export function debugLogPath(env = process.env) {
  return env.OPENCODE_MUSE_PLUGIN_DEBUG_LOG || env.CHEMSEDDINE201_DEBUG_LOG || env.ROMANOV_DEBUG_LOG || null;
}

/** Append one safe diagnostic line (counters only) to the log file. */
export function logLine(line, env = process.env) {
  const path = debugLogPath(env);
  if (!path) return;
  try {
    appendFileSync(path, `${new Date().toISOString()} ${line}\n`);
  } catch { /* diagnosis must never break a turn */ }
}

export function logRawReply({ source, rawText, parsed, promptText }, env = process.env) {
  const path = debugLogPath(env);
  if (!path) return;
  try {
    appendFileSync(path, [
      `=== ${new Date().toISOString()} source=${source} parsed=${parsed?.kind ?? "?"}` +
        (parsed?.kind === "tool_calls" ? ` calls=${parsed.calls.map((c) => c.name).join(",")}` : ""),
      `--- prompt (${String(promptText ?? "").length} chars, tail) ---`,
      String(promptText ?? "").slice(-2000),
      "--- raw reply ---",
      String(rawText ?? ""),
      "",
    ].join("\n"));
  } catch { /* diagnosis must never break a turn */ }
}
