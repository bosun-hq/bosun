// The state behind Settings → 机器's editable controls (#554): one signed edit at a time, a value that changes only when the
// machine's next verified inventory says so, and the line each control shows while it waits or after a refusal.
// The rules themselves (what is offered, what each refusal says) are in src/data/machine-settings.ts.
import { cleanup, computed, effect, signal, untracked } from "nsh";
import type { MachineTaskPolicy } from "@bosun/protocol";
import {
  CONFIRM_WAIT_MS, confirmed, editFailure, editFailureMessages, machineControls, revisionOf, staleMessage,
  type EditFailure, type EditKey, type MachineAbilities,
} from "../../data/machine-settings";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";

type Failed = { key: EditKey; failure: EditFailure; revision: number; before?: MachineTaskPolicy };

export function machineEditor(machine: () => Machine, store: Store) {
  const actions = () => store.source.commandActions;
  const abilities = (): MachineAbilities => ({
    connected: store.connection() === "connected",
    signs: { rename: !!actions()?.renameMachine, taskPolicy: !!actions()?.setMachineTaskPolicy, terminal: !!actions()?.setTerminalPolicy,
      remove: !!actions()?.removeMachine },
  });
  const controls = computed(() => machineControls(machine(), abilities()));
  const sending = signal<EditKey | null>(null);
  /** The edit the machine accepted, until a newer revision arrives in its verified inventory. */
  const waiting = signal<{ key: EditKey; baseline: number } | null>(null);
  const unconfirmed = signal<EditKey | null>(null);
  const failed = signal<Failed | null>(null);
  /** Bumped when another machine is chosen: an answer that started under an earlier machine is not for this page. */
  let epoch = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => { clearTimeout(timer); timer = undefined; };
  cleanup(stop);

  const machineId = computed(() => machine().id);
  let seen = untracked(machineId);
  effect(() => {
    const id = machineId();
    if (id === seen) return;
    seen = id;
    untracked(() => { epoch++; stop(); menus.clear(); sending.set(null); waiting.set(null); unconfirmed.set(null); failed.set(null); });
  });

  // The machine's confirmation is a higher revision in verified discovery; nothing else ends the wait early.
  effect(() => {
    const wait = waiting();
    const current = wait ? revisionOf(machine(), wait.key) : undefined;
    if (wait && confirmed(wait.baseline, current)) untracked(() => { stop(); waiting.set(null); });
    const miss = failed();
    // An uncertain edit is settled once the machine reports a newer revision: the page then shows what it really holds.
    if (miss?.failure.kind === "unknown" && confirmed(miss.revision, revisionOf(machine(), miss.key))) untracked(() => failed.set(null));
  });

  const busy = () => sending() !== null || waiting() !== null;
  /** What a menu showed when it opened (see `run`). */
  const menus = new Map<EditKey, { machine: string; revision: number; before?: MachineTaskPolicy }>();
  const opened = (key: EditKey) => {
    const target = machine();
    const revision = revisionOf(target, key);
    const before = target.machineSettings?.taskPolicy;
    if (revision !== undefined) menus.set(key, { machine: target.id, revision, ...(before && { before }) });
  };
  const name = (id: string) => store.machines().find(entry => entry.id === id)?.name ?? "其他机器";

  /**
   * Sends one edit with the revision the person was looking at, read at this moment. Resolves true when the machine accepted it;
   * what is shown still waits for its inventory.
   */
  const run = async (key: EditKey, send: (machineId: string, ifRevision: number) => Promise<void>,
    pin?: { machine: string }): Promise<boolean> => {
    const target = machine();
    // A dialog or menu opened for one machine never signs for another.
    if (pin && pin.machine !== target.id) return false;
    // Re-checked now, not when the control was drawn: connection, reachability, advertisement and this window's signing.
    const now = controls();
    const allowed = key === "rename" ? now.rename.enabled : key === "terminal" ? now.terminalEnabled : now.policyEnabled;
    if (busy() || !allowed) return false;
    const revision = revisionOf(target, key);
    if (revision === undefined) return false;
    const policyKey = key !== "rename" && key !== "terminal";
    const before = policyKey ? target.machineSettings?.taskPolicy : undefined;
    // A menu that was open when a newer inventory arrived must not sign on top of it: the pick was made against older values.
    const seen = menus.get(key);
    menus.delete(key);
    if (seen && (seen.machine !== target.id || seen.revision !== revision)) {
      if (seen.machine === target.id) {
        failed.set({ key, failure: { kind: "stale" }, revision: seen.revision, ...(seen.before && { before: seen.before }) });
      }
      return false;
    }
    const mine = epoch;
    failed.set(null);
    unconfirmed.set(null);
    sending.set(key);
    try {
      await send(target.id, revision);
    } catch (error) {
      if (mine !== epoch) return false;
      sending.set(null);
      failed.set({ key, failure: editFailure(error, key), revision, ...(before && { before }) });
      return false;
    }
    if (mine !== epoch) return false;
    sending.set(null);
    // The inventory can arrive before the reply does.
    if (confirmed(revision, revisionOf(machine(), key))) return true;
    waiting.set({ key, baseline: revision });
    stop();
    timer = setTimeout(() => {
      if (mine !== epoch || !waiting()) return;
      waiting.set(null);
      unconfirmed.set(key);
    }, CONFIRM_WAIT_MS);
    return true;
  };

  /** The line next to one control: waiting for the machine, the machine's silence, or the refusal in plain words. */
  const note = (key: EditKey): string | undefined => {
    if (waiting()?.key === key) return "等待机器确认…";
    if (unconfirmed() === key) return "机器还没有确认，显示的仍是它上次报告的设置。";
    const miss = failed();
    if (miss?.key !== key) return undefined;
    if (miss.failure.kind !== "stale") return editFailureMessages[miss.failure.kind];
    const current = machine();
    return staleMessage({ key, revision: miss.revision, ...(miss.before && { before: miss.before }) },
      { revision: revisionOf(current, key), ...(current.machineSettings?.taskPolicy && { policy: current.machineSettings.taskPolicy }) }, name);
  };

  return { actions, controls, busy, sending, run, opened, note, failed, name, machineId };
}

export type MachineEditor = ReturnType<typeof machineEditor>;
