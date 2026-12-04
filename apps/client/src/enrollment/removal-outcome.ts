// What a signed device removal came to, as the account page tells it. No UI and no native imports: the desktop and the phone page, the
// host composition (ui/settings/account-model.ts) and the tests share this module.
//
// The removal (`DeviceRemoval`, enrollment/device-removal.ts) is a signed revoke, then an account-key rotation. A thrown error is not
// always "nothing happened": once the revoke is appended, a later step can still fail, and a lost reply says nothing about the append.
// So an outcome is one of three, and only the verified device list ever turns a row into 已移除:
//  - `done`: the revoke was appended and verified. The row stays 正在移除… until the signed roster lists the device as removed (or the
//    page stops waiting, ui/settings/removal-model.ts).
//  - `refused`: the call stopped with a definite reason. For the reasons that name a missing device, a wrong account, a machine whose
//    written history cannot be cut off or this device's own standing, nothing was signed. `fork` and `removal_pending` come from state a
//    removal left behind (a frozen list, a journal), so an earlier removal may have taken effect: their copy does not say otherwise.
//  - `uncertain`: no answer, a list that is behind, or any other failure. The removal may have taken effect; the roster decides, and a
//    retry is safe (the signed journal resumes the same removal). Never shown as success.
import type { RemovalResult } from "./device-removal";

export type RemovalRefusal =
  | "fork" | "removal_pending" | "wrong_account" | "not_target" | "this_device" | "cutoff_unrepresentable" | "unavailable";

export type RemovalOutcome =
  | { kind: "done"; rotation: RemovalResult["rotation"] }
  /** `retry`: asking again can succeed. False when only recovery, re-pairing or another device changes the answer. */
  | { kind: "refused"; reason: RemovalRefusal; text: string; retry: boolean }
  | { kind: "uncertain"; text: string };

/** What each refusal says: what is known, and what the person can do. */
export const refusalText: Record<RemovalRefusal, string> = {
  fork: "设备列表出现分叉，已暂停移除。需要用恢复码恢复，或重新配对设备后才能继续",
  removal_pending: "另一个设备的移除还在进行，完成后再试",
  wrong_account: "这个设备不属于当前账号，没有移除",
  not_target: "设备列表里没有这个设备，或它已被移除",
  this_device: "这台设备现在不能移除其他设备。请重新登录，或在另一台已登录的设备上移除",
  cutoff_unrepresentable: "这台机器写入的历史还不能核对，暂时无法移除。连上这台机器后再试",
  unavailable: "这台设备的登录还没准备好，没有移除。稍后再试",
};

/** Only these can change by asking again; the others wait for recovery, another device or a different account. */
const retryable: Record<RemovalRefusal, boolean> = {
  fork: false, removal_pending: true, wrong_account: false, not_target: false, this_device: false, cutoff_unrepresentable: true, unavailable: true,
};

export const behindText = "还没有核对到最新的设备列表，可以现在重试";
export const lostText = "没有收到确认，它可能已经被移除。以设备列表为准，也可以重试";
/** The page waited for the signed list to show a finished removal and it did not. */
export const stillListedText = "还没有在设备列表里看到它被移除。以设备列表为准，也可以重试";

const refusals: Record<string, RemovalRefusal> = {
  fork: "fork", removal_pending: "removal_pending", wrong_account: "wrong_account", cutoff_unrepresentable: "cutoff_unrepresentable",
  not_target: "not_target", unavailable: "unavailable", offline: "unavailable",
};

// The standing of the SIGNING device is checked with the same calls as the target's (`requireActive(device.device, "client")`), so
// these codes can name either. They are about this device when their message names it, and for a revoked or non-client device they
// can only be this device (a revoked target is skipped, a machine target takes the machine path).
const standing = new Set(["revoked_device", "not_client", "unknown_device"]);

const codeOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
const messageOf = (error: unknown): string => error instanceof Error ? error.message : "";

const refused = (reason: RemovalRefusal): RemovalOutcome => ({ kind: "refused", reason, text: refusalText[reason], retry: retryable[reason] });

/**
 * Runs one removal and says what it came to. Never throws: a failure is an outcome. `self` is this device and whether the verified list
 * still has it as an active client: a device that is not cannot sign a removal, and `DeviceRemoval` would retry that as a conflict and end
 * in `seq_conflict`, so it is answered here, before anything is signed.
 */
export async function removalOutcome(run: () => Promise<RemovalResult>, self?: { device: string; active: boolean }): Promise<RemovalOutcome> {
  if (self && !self.active) return refused("this_device");
  try {
    const result = await run();
    return { kind: "done", rotation: result.rotation };
  } catch (error) {
    const code = codeOf(error);
    if (code !== undefined && standing.has(code)) {
      const named = self !== undefined && messageOf(error).includes(self.device);
      return refused(named || code !== "unknown_device" ? "this_device" : "not_target");
    }
    const reason = code === undefined ? undefined : refusals[code];
    if (reason) return refused(reason);
    return { kind: "uncertain", text: code === "list_behind" ? behindText : lostText };
  }
}

/** The line under a device that did not finish: `移除未完成：…` for a refusal, `移除未确认：…` when it may have been removed. */
export function removalFailureLine(outcome: Exclude<RemovalOutcome, { kind: "done" }>): string {
  return `${outcome.kind === "refused" ? "移除未完成" : "移除未确认"}：${outcome.text}`;
}
