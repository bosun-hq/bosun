import { cleanup, signal } from "nsh";
import {
  enrollmentProblem, EnrollmentFailure, type EnrollmentAdapter, type EnrollmentError, type ExistingAccount, type FirstAccount, type PendingApproval,
  type PendingFirstDevice, type VerifiedEnrollment,
} from "./adapter";
import { afterEvent, emptyDrafts, type DraftEvent, type Drafts } from "./drafts";
import { enrollmentTask } from "./task";
import { signInDirty } from "./dirty";
import { logEnrollmentError } from "./diagnostics";

import type { DataSource } from "../data/source";
import { localAttachmentProblem, LocalAccountDetachError, type LocalOnlySession } from "./local-mode";

type Screen =
  | { kind: "loading" | "welcome" }
  | { kind: "email" }
  | { kind: "otp"; email: string; resendAt: number }
  | { kind: "save"; groups: readonly string[] }
  | { kind: "confirm" }
  | { kind: "choose"; sponsorOnline: boolean }
  | { kind: "recovery" }
  | { kind: "waiting" }
  | { kind: "compare"; sas: string; expiresAt: number }
  | { kind: "cached"; source: DataSource }
  | { kind: "verified"; account: VerifiedEnrollment; offerLocalMachine: boolean };

export interface OnboardingOptions {
  /** Desktop launches straight into local mode with the sign-in dialog closed (P3.A.1 & P3.A.4). */
  openDialogOnSignedOut?: boolean;
  /** Open read-only cached thread history during an offline cold start while reconnecting. */
  showCached?: boolean;
}

export function onboarding(adapter: EnrollmentAdapter, options: OnboardingOptions = {}) {
  const openOnSignedOut = options.openDialogOnSignedOut ?? true;
  const showCached = options.showCached ?? false;
  const screen = signal<Screen>({ kind: "loading" });
  const localSession = signal<LocalOnlySession | null>(null);
  const localSessionAbsent = signal(false);
  const localAttachmentError = signal<string | null>(null);
  const task = enrollmentTask();
  const recoveryRequired = signal(false);
  const confirmingLocalReset = signal(false);
  const localRecovery = () => recoveryRequired() ? { confirming: confirmingLocalReset() } : null;
  const canRecover = (code: EnrollmentError) => !!adapter.resetLocalDevice &&
    (code === "local_recovery_required" || code === "local_recovery_pending");
  const run: typeof task.run = (work, failed) => task.run(work, code => {
    if (canRecover(code)) recoveryRequired.set(true);
    failed?.(code);
  });
  const dialogOpen = signal(openOnSignedOut);
  const saved = signal(false);
  // What was typed lives here, not in the step that shows it: a step unmounts when the flow moves on.
  const drafts = signal<Drafts>(emptyDrafts());
  const setDraft = (key: keyof Drafts, value: string) => drafts.update((current) => ({ ...current, [key]: value }));
  const settle = (event: DraftEvent) => drafts.update((current) => afterEvent(current, event));
  /** Whether closing the dialog would lose typed input or a sign-in under way. */
  const dirty = () => signInDirty({ kind: screen().kind, ...drafts() });
  let recoveryGroups: string[] = [];
  const initial = (): Screen => ({ kind: adapter.sendSignInCode ? "email" : "welcome" });
  let draft: PendingFirstDevice | undefined;
  let signedIn: FirstAccount | ExistingAccount | undefined;
  let sponsorOnline = false;
  let approval: PendingApproval<VerifiedEnrollment> | undefined;
  let verified: VerifiedEnrollment | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  function releaseSignIn() {
    signedIn?.close();
    signedIn = undefined;
    settle("session-released");
  }

  function releaseDraft() {
    draft?.close();
    draft = undefined;
    recoveryGroups.fill("");
    recoveryGroups = [];
    saved.set(false);
    settle("recovery-released");
  }

  function releaseApproval() {
    if (expiry !== undefined) clearTimeout(expiry);
    expiry = undefined;
    approval?.close();
    approval = undefined;
  }

  let localAbort: AbortController | undefined;
  let localOpening: Promise<void> | undefined;
  let attaching: { abort: AbortController; done: Promise<void> } | undefined;

  function closeLocalSession() {
    attaching?.abort.abort();
    localAbort?.abort();
    localAbort = undefined;
    const current = localSession();
    if (current) {
      localSession.set(null);
      current.close();
    }
  }

  function startLocalSession(existingOnly = false) {
    if (!adapter.openLocalSession || localSession() || localOpening) return;
    localSessionAbsent.set(false);
    const ac = new AbortController();
    localAbort = ac;
    localOpening = adapter.openLocalSession(ac.signal, { existingOnly }).then(session => {
      if (ac.signal.aborted) {
        session?.close();
        return;
      }
      if (session) {
        localSession.set(session);
        attachLocalAccount();
      } else localSessionAbsent.set(true);
    }).catch(error => {
      if (!ac.signal.aborted) logEnrollmentError("local.open", error);
      if (!ac.signal.aborted && verified?.localAttachment) localAttachmentError.set(localAttachmentProblem(error));
    }).finally(() => { localOpening = undefined; });
  }

  function attachLocalAccount() {
    const target = verified?.localAttachment;
    const session = localSession();
    if (!target || attaching) return;
    localAttachmentError.set(null);
    if (!session) {
      startLocalSession(true);
      return;
    }
    if (!session.attachSignedInAccount) return;
    const abort = new AbortController();
    const done = session.attachSignedInAccount(target, abort.signal).catch(error => {
      if (!abort.signal.aborted && verified?.localAttachment === target) {
        localAttachmentError.set(localAttachmentProblem(error));
      }
    }).finally(() => { attaching = undefined; });
    attaching = { abort, done };
  }

  cleanup(() => {
    closeLocalSession();
    releaseDraft();
    releaseApproval();
    releaseSignIn();
    verified?.close();
  });

  function enter(account: VerifiedEnrollment, local: boolean, abort: AbortSignal) {
    if (abort.aborted) {
      account.close();
      return;
    }
    if (account.kind !== "verified") throw new EnrollmentFailure("failed");
    releaseDraft();
    releaseApproval();
    releaseSignIn();
    verified = account;
    recoveryRequired.set(false);
    settle("finished");
    dialogOpen.set(false);
    screen.set({ kind: "verified", account, offerLocalMachine: local && account.pairing.canPairLocal !== false });
    attachLocalAccount();
  }

  function resumeLocal() {
    void run(async abort => {
      const account = await adapter.resume(abort, showCached ? source => {
        if (!abort.aborted) screen.set({ kind: "cached", source });
      } : undefined);
      if (account) enter(account, account.offerLocalMachine ?? false, abort);
      else if (!abort.aborted) {
        recoveryRequired.set(false);
        screen.set(initial());
        startLocalSession();
      }
    }, code => {
      recoveryRequired.set(canRecover(code));
      screen.set(initial());
      dialogOpen.set(true);
      startLocalSession();
    });
  }
  resumeLocal();

  function retryLocalDevice() {
    const error = task.error();
    if (task.busy() || confirmingLocalReset() || (!recoveryRequired() && error !== "store_locked" && error !== "local_recovery_changed")) return;
    releaseDraft();
    releaseApproval();
    releaseSignIn();
    screen.set({ kind: "loading" });
    resumeLocal();
  }

  function requestLocalDeviceReset() {
    if (recoveryRequired() && !task.busy()) confirmingLocalReset.set(true);
  }

  function cancelLocalDeviceReset() {
    confirmingLocalReset.set(false);
  }

  function confirmLocalDeviceReset() {
    const reset = adapter.resetLocalDevice;
    if (!reset || !recoveryRequired() || !confirmingLocalReset() || task.busy()) return;
    confirmingLocalReset.set(false);
    releaseDraft();
    releaseApproval();
    releaseSignIn();
    void run(async abort => {
      await reset();
      if (abort.aborted) return;
      recoveryRequired.set(false);
      settle("finished");
      dialogOpen.set(true);
      screen.set(initial());
    }, code => {
      if (code === "store_locked" || code === "local_recovery_changed") recoveryRequired.set(false);
    });
  }

  function sendSignInCode(email: string) {
    const send = adapter.sendSignInCode;
    const current = screen();
    if (!send || recoveryRequired() || task.busy() || (current.kind !== "email" && current.kind !== "otp")) return;
    void run(async (abort) => {
      await send(email, abort);
      if (!abort.aborted) settle("code-sent");
      if (!abort.aborted) screen.set({ kind: "otp", email, resendAt: Date.now() + 45_000 });
    });
  }

  function resendSignInCode() {
    const current = screen();
    if (current.kind === "otp" && Date.now() >= current.resendAt) sendSignInCode(current.email);
  }

  /** Clears local state this build cannot read, only when the person asks. They then sign in again. */
  function discardLocal() {
    const clear = adapter.discardLocal;
    if (!clear || task.busy()) return;
    void run(async () => {
      await clear();
      screen.set({ kind: "email" });
    });
  }

  function changeEmail() {
    if (recoveryRequired() || screen().kind !== "otp") return;
    task.cancel();
    screen.set({ kind: "email" });
  }

  function signIn(otp?: string) {
    if (recoveryRequired()) return;
    const current = screen();
    if (current.kind === "welcome" && adapter.sendSignInCode) {
      screen.set({ kind: "email" });
      return;
    }
    if (current.kind !== "welcome" && (current.kind !== "otp" || !otp)) return;
    void run(async (abort) => {
      const account = await adapter.signIn(abort, current.kind === "otp" && otp ? { email: current.email, otp } : undefined);
      if (abort.aborted) {
        account.close();
        return;
      }
      if (account.kind === "verified") {
        enter(account, account.offerLocalMachine ?? false, abort);
        return;
      }
      signedIn = account;
      settle("code-accepted");
      if (account.kind === "existing") {
        sponsorOnline = account.sponsorOnline;
        screen.set({ kind: "choose", sponsorOnline });
        return;
      }
      const next = await account.prepare(abort);
      if (abort.aborted) {
        next.close();
        return;
      }
      draft = next;
      const groups = [...next.revealRecoveryCode()];
      if (groups.length !== 8 || !Number.isInteger(next.challengeGroup) || !groups[next.challengeGroup - 1]
        || groups.some((group) => !/^[A-Z0-9]{4}$/.test(group))) {
        throw new EnrollmentFailure("failed");
      }
      recoveryGroups = groups;
      saved.set(false);
      screen.set({ kind: "save", groups });
    }, () => {
      releaseDraft();
      releaseSignIn();
    });
  }

  function confirmSaved() {
    if (screen().kind === "save" && draft && saved()) screen.set({ kind: "confirm" });
  }

  function reviewRecovery() {
    if (screen().kind !== "confirm" || !draft || task.busy()) return;
    task.error.set(null);
    screen.set({ kind: "save", groups: recoveryGroups });
  }

  function confirmGroups(third: string, sixth: string) {
    const current = draft;
    if (screen().kind !== "confirm" || !current || task.busy()) return;
    // An incomplete group is reported in place, like a wrong one, and nothing is cleared.
    if (!/^[A-Za-z0-9]{4}$/.test(third) || !/^[A-Za-z0-9]{4}$/.test(sixth)) {
      task.error.set("recovery_group");
      return;
    }
    if (third.toUpperCase() !== recoveryGroups[2] || sixth.toUpperCase() !== recoveryGroups[5]) {
      task.error.set("recovery_group");
      return;
    }
    // Both board challenges are checked locally. Preserve the adapter's existing commit gate.
    const challenge = recoveryGroups[current.challengeGroup - 1]!;
    void run(async (abort) => {
      const account = await current.confirm(challenge, abort);
      enter(account, account.offerLocalMachine ?? true, abort);
    }, (code) => {
      if (code === "recovery_group") return;
      releaseDraft();
      releaseSignIn();
      screen.set(initial());
    });
  }

  /** Closes the sign-in dialog and drops what was typed; false when it cannot (a request is in flight, or the account is open). */
  function dismiss(): boolean {
    if (task.busy() || screen().kind === "verified") return false;
    back();
    releaseSignIn();
    settle("finished");
    screen.set(initial());
    dialogOpen.set(false);
    return true;
  }

  function reopen() { dialogOpen.set(true); }

  /** Closes the live session, discards this client's identity and returns to the sign-in screen. */
  async function signOut() {
    const account = verified;
    const details = account?.details;
    if (screen().kind !== "verified" || !account || !details) return;
    verified = undefined;
    task.error.set(null);
    task.retryAfter.set(undefined);
    task.host.set(undefined);
    const pending = attaching;
    pending?.abort.abort();
    try {
      await pending?.done;
      await localOpening;
      if (account.localAttachment) {
        await localSession()?.detachSignedInAccount?.(account.localAttachment, localAbort?.signal ?? AbortSignal.timeout(10_000));
      }
    } catch (error) {
      verified = account;
      throw new LocalAccountDetachError(error);
    }
    let retain = false;
    // An iOS device with a push registration retains its identity until the signed clear is acknowledged.
    try { await details.signOut(); }
    catch (error) {
      const { code, afterMs, host } = enrollmentProblem(error);
      retain = code === "push_unregister";
      if (retain) verified = account;
      task.retryAfter.set(afterMs);
      task.host.set(host);
      task.error.set(code);
      throw error;
    } finally {
      if (!retain) {
        account.close();
        localAttachmentError.set(null);
        saved.set(false);
        settle("finished");
        dialogOpen.set(openOnSignedOut);
        screen.set(initial());
        startLocalSession();
      }
    }
  }

  function back() {
    if (screen().kind === "verified" || (recoveryRequired() && task.busy())) return;
    cancelLocalDeviceReset();
    task.cancel();
    releaseDraft();
    releaseApproval();
    if (signedIn?.kind === "existing" && screen().kind !== "choose") {
      screen.set({ kind: "choose", sponsorOnline });
    } else {
      releaseSignIn();
      screen.set(initial());
    }
  }

  function requestApproval() {
    const account = signedIn;
    if (screen().kind !== "choose" || account?.kind !== "existing" || task.busy()) return;
    screen.set({ kind: "waiting" });
    void run(async (abort) => {
      const next = await account.requestApproval(abort);
      if (abort.aborted) {
        next.close();
        return;
      }
      approval = next;
      if (!/^\d{6}$/.test(next.sas)) throw new EnrollmentFailure("failed");
      if (!Number.isFinite(next.expiresAt) || next.expiresAt <= Date.now()) throw new EnrollmentFailure("expired");
      expiry = setTimeout(() => {
        back();
        task.error.set("expired");
      }, next.expiresAt - Date.now());
      screen.set({ kind: "compare", sas: next.sas, expiresAt: next.expiresAt });
    }, (code) => {
      releaseApproval();
      if (code === "no_sponsor") sponsorOnline = false;
      screen.set({ kind: "choose", sponsorOnline });
    });
  }

  function compare(matches: boolean) {
    const current = approval;
    if (screen().kind !== "compare" || !current) return;
    void run(async (abort) => {
      if (Date.now() >= current.expiresAt) throw new EnrollmentFailure("expired");
      const result = await current.confirm(matches, abort);
      if (!matches) {
        result?.close();
        throw new EnrollmentFailure("mismatch");
      }
      if (!result) throw new EnrollmentFailure("failed");
      enter(result, false, abort);
    }, () => {
      releaseApproval();
      screen.set({ kind: "choose", sponsorOnline });
    });
  }

  function openRecovery() {
    if (screen().kind !== "choose") return;
    task.error.set(null);
    screen.set({ kind: "recovery" });
  }

  function recover(code: string) {
    const account = signedIn;
    if (screen().kind !== "recovery" || account?.kind !== "existing" || !code) return;
    void run(async (abort) => enter(await account.recover(code, abort), false, abort));
  }

  return {
    replacesLocalData: () => draft?.replacesLocalData === true,
    screen, localSession, localSessionAbsent, localAttachmentError, attachLocalAccount, task, dialogOpen, saved, drafts, setDraft, dirty, signOut, dismiss, reopen, reviewRecovery, discardLocal,
    localRecovery, retryLocalDevice, requestLocalDeviceReset, cancelLocalDeviceReset, confirmLocalDeviceReset,
    signIn, sendSignInCode, resendSignInCode, changeEmail, confirmSaved, confirmGroups, back, requestApproval, compare, openRecovery, recover,
  };
}
