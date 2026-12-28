# Phase 0 probes (read-only)

These scripts answer three questions with raw evidence before anything
depends on the answers:

1. **P1** Why does `subagents.status` fail, and does a working call give
   agent identity and state? (`raw subagents.status`, `raw subagents.list`,
   and `subagents.status` with the side chat as `session_id`.)
2. **P2** Does `activity.subscribe` stream live events, and what is in
   them (agent, tool, query, path, log, completion)?
3. **P3** Does `watch --thread` stream the side chat live, event by event,
   or only snippets? Compared by timestamp with history and with the
   same subscription read as whole records.

They send nothing to Muse and change nothing. muse-cli does its own
login; the scripts never read cookies or tokens.

## Run it

On the PC where `muse-cli status` works, from the plugin folder:

```bash
# 1. Find the side chat the plugin uses (the newest "OpenCode Muse Desktop ..." chat)
muse-cli threads

# 2. Start recording, then send a task with at least one subagent from Antigravity
node scripts/probes/phase0-probe.mjs --thread <side-chat-id> --seconds 300
```

Options: `--every 10` (seconds between P1/history rounds), `--out file.ndjson`,
`--full` (keep long texts whole; by default any text over 400 characters is
cut and marked), `--python <path>` (muse-cli's own Python, if `uv tool dir`
cannot find it), `--muse-cli <path>`.

Ctrl+C stops early and still prints the summary. To print the summary
again later:

```bash
node scripts/probes/phase0-summary.mjs muse-phase0-<stamp>.ndjson
```

## What to send back

The printed summary, and the `.ndjson` file if you are fine sharing it.
The file holds chat text from the side chat (cut to 400 characters per
field unless `--full`), so look through it first.

## Why a Python helper

`muse-cli watch` keeps only five payload fields of each event and cuts
them to 300 characters, so it can never show agent identity. `muse-cli
raw` cannot read subscription routes. `phase0-subscribe.py` runs inside
muse-cli's own Python (found with `uv tool dir`) and prints each
subscription record whole, through muse-cli's own gateway code.
