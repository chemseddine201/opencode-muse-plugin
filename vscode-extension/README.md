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

## Install (local)

Copy this folder into your editor's extensions directory, e.g. on
Windows for VS Code:

```text
%USERPROFILE%\.vscode\extensions\chemseddine201.muse-panel-0.1.0
```

then restart the editor. The **Muse** icon appears in the activity
bar. For development: open this folder and press F5
(Extension Development Host), or package with `npx @vscode/vsce package`.

Works in VS Code and Antigravity IDE (VS Code fork). Inside
Antigravity's own chat the markdown checklist remains the fallback;
this panel is the native-grade surface beside it.
