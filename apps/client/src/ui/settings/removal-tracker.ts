// The removal state of an account's devices, kept by the host (EnrollmentDesktop, MobileVerified) so it outlives the account page: leaving
// 账号与设备 and coming back keeps a row's 正在移除… or its "may already be removed" line. The steps are `runRemoval` (removal-model.ts).
import { signal, untracked } from "nsh";
import { runRemoval, type RemovalState, type RemovalTracker } from "./removal-model";

export function removalTracker(): RemovalTracker {
  const all = signal<Record<string, RemovalState>>({});
  return {
    of: device => all()[device],
    run: (device, remove) => runRemoval({
      remove: () => remove(device),
      set: state => all.update(current => ({ ...current, [device.id]: state })),
      current: () => untracked(() => all()[device.id]),
      schedule: (fn, ms) => { setTimeout(fn, ms); },
    }),
  };
}
