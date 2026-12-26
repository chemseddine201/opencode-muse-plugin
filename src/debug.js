// Optional diagnosis log: set CHEMSEDDINE201_DEBUG_LOG=/path/to/file.log
// (legacy ROMANOV_DEBUG_LOG also works) and every raw model reply plus its
// parsed kind is appended there. Off by default; never throws.
import { appendFileSync } from "node:fs";

export function debugLogPath(env = process.env) {
  return env.CHEMSEDDINE201_DEBUG_LOG || env.ROMANOV_DEBUG_LOG || null;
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
