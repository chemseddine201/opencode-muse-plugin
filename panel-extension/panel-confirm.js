// Confirmable destructive actions for the Muse Panel:
// clear / delete / cancel are never auto-executed. A stray click
// must not delete data or cancel a task, so the native modal is
// the gate; dismissing it (or no dialog API) fails closed and
// nothing happens. Only an explicit confirmation runs the action.
"use strict";

function createConfirm(host, actions) {
  async function confirmAction(message, detail, actionLabel) {
    const show = host.window?.showWarningMessage;
    if (typeof show !== "function") return false;
    const choice = await show.call(host.window, message,
      { modal: true, detail }, actionLabel);
    return choice === actionLabel;
  }

  async function clearConfirmed() {
    if (!actions.turns.size) return false;
    const ok = await confirmAction(
      `Clear all ${actions.turns.size} task(s) from the panel?`,
      "Every main task and everything under it leaves the panel "
        + "and stays gone after a reload. New messages still show.",
      "Clear all");
    if (!ok) return false;
    actions.clear();
    return true;
  }

  async function deleteConfirmed(groupId) {
    if (!actions.turns.has(groupId)) return false;
    const ok = await confirmAction(
      `Delete "${actions.titleOf(groupId)}"?`,
      "The whole message and everything under it leaves the panel "
        + "and stays gone after a reload.",
      "Delete");
    if (!ok) return false;
    actions.deleteGroup(groupId);
    return true;
  }

  async function cancelConfirmed(groupId) {
    if (actions.statusOf(groupId) !== "running") return false;
    const ok = await confirmAction(
      `Cancel "${actions.titleOf(groupId)}"?`,
      "The running turn stops in the editor. Work already started "
        + "inside Muse may still finish in the background.",
      "Cancel task");
    if (!ok) return false;
    return actions.cancelGroup(groupId);
  }

  return { clearConfirmed, deleteConfirmed, cancelConfirmed };
}

module.exports = { createConfirm };
