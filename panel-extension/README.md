# Muse Panel (0.5.0)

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

The command packages this extension as a .vsix and installs it
through each detected editor's own CLI, so it is registered
automatically - never a manual copy (an unregistered folder is
treated as removed by the editor and never loads). Detected
editors: Antigravity IDE, the stock editor and its Insiders,
Cursor, Windsurf, VSCodium, Trae, Kiro, Positron, Void and Qoder
- every editor built on the same base that is present gets the
panel. Use `--dry-run` to preview, or
`--extensions-dir <path>` for a non-default extensions directory.

Then restart the editor and press **Start server** in the
panel: the plugin runtime is bundled inside the extension, so
`serve-extend` runs as its child process with no command line.
Open the gear first to set your config (computer-use on/off,
log path, ports); it is saved and applied at start. Stop only
stops the server the panel started -- a server already running
from the command line is reported as external and left alone.
The command-line path stays for OpenCode, which has a plugin
but no extension; the button is additive.

In Antigravity IDE the panel lives in
the secondary side bar on the right, beside Antigravity's agent
panel -- the same placement pattern the Claude extension uses,
so the two coexist and switch instead of one replacing the
other. (Contributing into Antigravity's internal agent
container is not possible: the editor reports that container
does not exist for extensions.) On editors older than 1.106,
which lack a secondary side bar, the **Muse** icon falls back
to the activity bar. It is also in the bottom panel, the view
can be dragged between containers like any other, and all open
copies stay in sync. Inside Antigravity's own chat the markdown checklist
remains the fallback; this panel is the native-grade surface
beside it.
