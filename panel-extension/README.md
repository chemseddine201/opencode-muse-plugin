# Muse Panel (0.8.4)

Progress panel for **Muse Desktop**, shipped with
opencode-muse-plugin. A sidebar webview renders each Muse turn
like the Muse sidebar, in one column: every task is its own box
(Complete / In Progress badge + task title + clock in its head),
stacked in chronological order, and its content lives directly
under it inside the box -- vertical timeline (Started, Launched
subagent..., Completed / Working..., then one SUBAGENT NN section
per worker with its real steps), then the selected item's details
below the timeline: Summary with file cards for a finished turn,
the step's own title and text otherwise, clock time under every
element. Clicking a task head opens or collapses its box; running
tasks and the newest open by default. Our own code throughout.

## How it works

1. `opencode-muse-plugin serve` / `serve-extend` (and the OpenCode
   leg) funnel every turn through `sendToMuse`, whose existing
   event-driven progress stream (one `muse-cli watch` subscription +
   `history` detail on meaningful events, no polling) is tapped by
   `src/panel-bus.js`.
2. Each progress event is mapped to a typed, statused row
   (`src/panel-events.js`) and appended as one JSON line to
   `~/.config/opencode-muse-plugin/panel-events.ndjson`.
3. This extension reads each event the moment it is published from the
   plugin server's live channel (SSE at `/v1/muse/events`, same token,
   port from `server.json` in the config folder), and also watches that
   file with `fs.watch` (event-driven, no polling) as the durable
   record. Every event has an id and is applied once, whichever path
   brings it first. The panel never starts or stops the server; without
   it the file alone keeps the panel working.
   Rows update in place by id; durations tick while running;
   file targets open at their line, URL targets open externally.
4. Only the items an event changed are sent and re-drawn. Every
   subagent is one "Started <name>" timeline entry (name + task)
   with its message and steps nested in its collapse, and a
   subagent spawned by a subagent nests under its parent. Each
   action row lists its tool, files, command, query, URL and task,
   and opens its full message on demand. Terminal output appears
   only when the source event actually carries it.

Recent turns are kept as task boxes (see 0.8.2 below): several
editor chats at once each get their own box and never mix.
Expanding a row shows
where its latest event came from (source, event name, seq, time).
Expanding a subagent says plainly that its own queries, opened files
and command logs are not available from the source: Muse does not send
them to the plugin today.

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
treated as removed by the editor and never loads). It then checks
that the editor's own `--list-extensions` lists the panel. If an
editor's CLI is missing or fails, the exact one-line
`--install-extension` command is printed (the .vsix is kept under
`~/.config/opencode-muse-plugin/panel/`) and nothing is copied;
`--copy-fallback` restores the old copy + registration path. Detected
editors: Antigravity IDE, the stock editor and its Insiders,
Cursor, Windsurf, Codium, Trae, Kiro, Positron, Void and Qoder
- every editor built on the same base that is present gets the
panel. Use `--dry-run` to preview, or
`--extensions-dir <path>` for a non-default extensions directory.

Then restart the editor. The panel only renders progress: the
plugin server runs separately, outside the extension, started
from the command line (`serve` / `serve-extend`) or by OpenCode.
The extension does not bundle, start, stop or configure it.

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

0.7.1: clock time (HH:MM:SS) under every timeline element, like the Muse sidebar popup; clicking any agent/subagent row opens its progress details in place.

0.8.0: rebuilt on the Muse sidebar popup model -- same layout,
design and message rendering (badge + title + X header, left
timeline with SUBAGENT NN sections, selected item highlighted,
right Summary/detail pane with file cards), fed by the same live
events; only details the source actually sends are shown.

0.8.1: unlimited nested agents -- every subagent section nests
under its parent, first two open, the rest collapsed.

0.8.2: one column of task boxes. Each task has its own box in
chronological order with its timeline, subagents and
Summary/details directly under it inside the box (no side-by-side
pane, no tabs); clicking the task head opens/collapses it.

0.8.3: every timeline item collapses/uncollapses by itself --
Started, Working..., each step and each SUBAGENT section opens
its details directly under itself, inline (Markdown rendered,
JSON tool arguments highlighted), no separate detail pane.

0.8.4: the sent prompt ("Prompt sent") and the final response
("Completed · Final response") are framed and open by default in
every task box. File cards, file specs and Markdown file links /
code paths open the real file in the editor at its line; the host
only opens paths that resolve to an existing file (relative paths
inside the workspace), never other schemes.
