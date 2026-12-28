// Active-turn registry: the panel's Cancel button reaches the
// running turn through here. Each turn registers its own abort
// controller under its turnId and its groupId (the whole chat /
// main task), so cancel by either id aborts the real turn --
// the muse-cli send/watch stop and the editor request ends as
// canceled -- instead of merely hiding the box. Honest limit:
// muse-cli exposes no remote stop for the agent inside the side
// chat, so work already started there may still finish in the
// background; nothing new is sent and no reply is collected.

const active = new Map(); // turnId -> { groupId, controller }

/** Abort controller linked to an external signal (editor close). */
export function linkAbort(external) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(external?.reason);
  if (external?.aborted) onAbort();
  else external?.addEventListener?.("abort", onAbort, { once: true });
  return { controller, signal: controller.signal,
    dispose() { external?.removeEventListener?.("abort", onAbort); } };
}

export function registerTurn({ turnId, groupId, controller }) {
  if (!turnId || !controller) return () => {};
  active.set(turnId, { groupId: groupId ?? null, controller });
  return () => { active.delete(turnId); };
}

/** Abort every active turn matching a turnId or a groupId. */
export function cancelTurn(id) {
  if (!id) return 0;
  let canceled = 0;
  for (const [turnId, entry] of active) {
    if (turnId === id || entry.groupId === id) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(
          Object.assign(new Error("Canceled from the Muse Panel"),
            { code: "canceled" }));
        canceled++;
      }
    }
  }
  return canceled;
}

export function activeTurnCount() { return active.size; }
