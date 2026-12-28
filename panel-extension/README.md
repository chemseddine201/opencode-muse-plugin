# Muse Panel (0.1.0)

Antigravity-style progress panel for **Muse Desktop**, shipped with
opencode-muse-plugin. A sidebar webview renders each Muse turn as
stages with expandable action rows and clickable files — the same
surface pattern Antigravity uses for its own progress card, with our
own code and design.

## How it works

1. `opencode-muse-plugin serve` / `serve-extend` (and the OpenCode
   leg) funnel every turn through `sendToMuse`, whose existing
   event-driven progress stream (one `muse-cli watch` subscription +
   `history` detail on meaningful events, no polling) is tapped by
   `src/panel-bus.js`.
2. Each progress event is mapped to a typed, statused row
   (`src/panel-events.js`) and appended as one JSON line to
   `~/.config/opencode-muse-plugin/panel-events.ndjson`.
3. This extension watches that file with `fs.watch` (event-driven,
   no polling) and forwards stage/row snapshots to the webview.
   Rows update in place by id; durations tick while running;
   file targets open at their line, URL targets open externally.

Disable the bus with `OPENCODE_MUSE_PLUGIN_PANEL=off`. Override the
file with `OPENCODE_MUSE_PLUGIN_PANEL_FILE` (plugin side) or the
`musePanel.eventsFile` setting (extension side).

## Install (automatic)

```bash
npx opencode-muse-plugin install-panel
```

The command copies this extension into the editor's extensions
directory for you (backing up any previous install first) - no
manual copy. Then restart the editor; the **Muse** icon appears
in the activity bar. Use `--dry-run` to preview, or
`--extensions-dir <path>` for a non-default extensions directory.

Works in the editor and Antigravity IDE. Inside
Antigravity's own chat the markdown checklist remains the fallback;
this panel is the native-grade surface beside it.
