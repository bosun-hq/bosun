// The open thread's model picker as the composer and its model sheet read it: the store's facts through `threadPicker.ts`, the
// rules shared with the desktop's composer. Null while no thread is open.
import type { Store } from "../../store";
import { threadPicker, type ThreadPicker } from "../../threadPicker";

export function storePicker(s: Store): ThreadPicker | null {
  const summary = s.summary();
  const location = summary?.location;
  if (!location) return null;
  return threadPicker({
    machine: s.machine(location.machineId), location, settings: s.threadSettings(), running: s.generating(),
    canChange: s.canChangeSettings(), canSwitchRuntime: s.canSwitchRuntime(), switchBusy: s.runtimeSwitchBusy(), switchPending: s.runtimeSwitchPending(),
    discoveryPending: s.discoveryPending(), thread: summary.title,
    contextKey: JSON.stringify([location.machineId, s.selectedId(), s.loadedId(), summary.runtimeEpoch ?? 0]),
  });
}
