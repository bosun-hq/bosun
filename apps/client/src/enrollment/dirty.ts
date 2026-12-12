// What each enrollment, account and settings dialog holds that closing would lose (#302): a pure function over the dialog's own state.
// `ui/closePolicy.ts` decides how a dismissal is answered; this module says whether there is anything to ask about. No UI imports.

const typed = (value: string): boolean => value.trim() !== "";

/** What the sign-in dialog holds: the step the flow is on and the drafts the flow keeps. */
export type SignInDrafts = { kind: string; email: string; otp: string; recovery: string; third: string; sixth: string };

/** The steps after the code was accepted: a session with the relay exists, and leaving it means signing in again. */
const SIGNED_IN_STEPS = new Set(["save", "confirm", "choose", "recovery", "waiting", "compare", "legacy_reset", "legacy_reset_otp"]);

/** Sign-in (desktop dialog): typed input or a sign-in under way. The welcome and loading steps hold nothing. */
export function signInDirty(drafts: SignInDrafts): boolean {
  if (SIGNED_IN_STEPS.has(drafts.kind)) return true;
  // The code step: the address was typed and a code is out, so leaving means starting again.
  if (drafts.kind === "otp" || drafts.kind === "oauth") return true;
  if (drafts.kind === "email") return typed(drafts.email) || typed(drafts.otp);
  return false;
}

/** 添加远程机器: the pairing code that was typed or pasted. */
export const machineCodeDirty = (code: string): boolean => typed(code);

/** 更改服务器 (desktop dialog and iPhone sheet): the address that was typed. */
export const relayDirty = (address: string): boolean => typed(address);

/** 重命名 (desktop dialog and iPhone sheet): the name differs from the one the device has. */
export const renameDirty = (value: string, original: string): boolean => value !== original;

/** 测试恢复码: a code that was typed and not yet accepted; an accepted check holds nothing. */
export const recoveryTestDirty = (value: string, state: "idle" | "busy" | "ok" | "no"): boolean => state !== "ok" && typed(value);

/** The sponsor's panels in which closing abandons a handshake that cannot be resumed (the request is forgotten). */
const HANDSHAKE_PANELS = new Set(["sas", "preview", "confirm-client", "machine-sas", "confirm-machine"]);

/** The panels of the sponsor flow: only a handshake in progress or a typed pairing code holds something. */
export function sponsorPanelDirty(kind: string | undefined, machineCode = ""): boolean {
  if (kind === "machine-code") return machineCodeDirty(machineCode);
  return kind !== undefined && HANDSHAKE_PANELS.has(kind);
}
