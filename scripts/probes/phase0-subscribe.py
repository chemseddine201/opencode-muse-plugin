"""Phase 0 probe helper: print every raw record of one muse-cli subscription.

Read-only. Runs inside muse-cli's own Python environment and uses its own
gateway (the same one `muse-cli watch` uses), so cookies and tokens stay
inside muse-cli; nothing here reads or prints them.

`muse-cli watch` keeps only a few payload fields of each record and cuts
them to 300 characters; `muse-cli raw` cannot read subscription routes at
all. This helper prints the WHOLE record, so the probe can see whether
agent identity, tool, query, path or log fields exist.

Usage (normally started by phase0-probe.mjs):
  python phase0-subscribe.py <route> [--thread ID] [--seconds N]
route: chat.subscribe | activity.subscribe
Each output line: {"t": <unix ms>, "route": ..., "record": <raw text>}
or {"t": ..., "route": ..., "error": "..."}.
"""
import json
import sys
import time

# Windows consoles default to charmap; raw records carry Arabic/emoji.
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def main(argv):
    if not argv:
        print("usage: phase0-subscribe.py <route> [--thread ID] [--seconds N]", file=sys.stderr)
        return 2
    route = argv[0]
    thread = None
    seconds = 300
    i = 1
    while i < len(argv):
        if argv[i] == "--thread" and i + 1 < len(argv):
            thread = argv[i + 1]
            i += 2
        elif argv[i] == "--seconds" and i + 1 < len(argv):
            seconds = int(argv[i + 1])
            i += 2
        else:
            i += 1

    def emit(obj):
        obj = {"t": int(time.time() * 1000), "route": route, **obj}
        print(json.dumps(obj, ensure_ascii=False), flush=True)

    try:
        from muse_cli.cli import connect, load_config
    except Exception as e:  # noqa: BLE001
        emit({"error": f"cannot import muse_cli ({e}); run with muse-cli's own Python"})
        return 3
    body = None
    if route == "chat.subscribe":
        # Same body as `muse-cli watch`.
        body = {"capabilities": ["chat_cancel", "delta_stream"]}
        if thread:
            body["session_id"] = thread
    elif thread:
        body = {"session_id": thread}
    try:
        gw = connect(load_config())
    except Exception as e:  # noqa: BLE001
        emit({"error": f"connect failed: {type(e).__name__}: {e}"})
        return 4
    emit({"note": "subscribed", "body_keys": sorted((body or {}).keys())})
    try:
        gw.subscribe_raw(
            route, body=body, max_records=1_000_000,
            idle_timeout=seconds, overall_timeout=seconds,
            on_record=lambda line: emit({"record": line.decode("utf-8", "replace")}))
        emit({"note": "subscription ended"})
    except Exception as e:  # noqa: BLE001
        emit({"error": f"{type(e).__name__}: {e}"})
        return 5
    finally:
        try:
            gw.close()
        except Exception:  # noqa: BLE001
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
