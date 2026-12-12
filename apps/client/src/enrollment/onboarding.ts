import { cleanup, signal } from "nsh";
import { normalizeRecoveryGroup } from "@bosun/identity";
import {
  enrollmentProblem, EnrollmentFailure, type EnrollmentAdapter, type EnrollmentError, type ExistingAccount, type FirstAccount, type PendingApproval,
  type PendingFirstDevice, type VerifiedEnrollment,
} from "./adapter";
import type { SignOutOptions } from "./account";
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
  | { kind: "compare"; sas: string; expiresAt: number; autoCompleting?: boolean }
  | { kind: "cached"; source: DataSource }
  | { kind: "verified"; account: VerifiedEnrollment; offerLocalMachine: boolean };

export interface OnboardingOptions {
  /** Whether the sign-in dialog is required without a local workspace. */
  openDialogOnSignedOut?: boolean;
  claimFirstLaunchSignIn?(): Promise<boolean>;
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
  let pairV1Account = false;
  let passphraseVaultAvailable = signal(false);
  let approval: PendingApproval<VerifiedEnrollment> | undefined;
  let verified: VerifiedEnrollment | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  function releaseSignIn() {
    signedIn?.close();
    signedIn = undefined;
    pairV1Account = false;
    passphraseVaultAvailable.set(false);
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
        if (await options.claimFirstLaunchSignIn?.().catch(() => false) && !abort.aborted) dialogOpen.set(true);
      }
    }, code => {
      recoveryRequired.set(canRecover(code));
      screen.set(initial());
      if (options.claimFirstLaunchSignIn) {
        void options.claimFirstLaunchSignIn().then(show => { if (show) dialogOpen.set(true); }).catch(() => {});
      } else dialogOpen.set(true);
      startLocalSession();
    });
  }
  resumeLocal();

  function retryLocalDevice() {
    const error = task.error();
    if (task.busy() || confirmingLocalReset() || (!recoveryRequired() && error !== "store_locked" && error !== "store_busy" && error !== "local_recovery_changed")) return;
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
      if (code === "store_locked" || code === "store_busy" || code === "local_recovery_changed") recoveryRequired.set(false);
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

  async function handleSignedInAccount(
    account: FirstAccount | ExistingAccount | VerifiedEnrollment, abort: AbortSignal,
  ): Promise<{ autoRequestApproval?: boolean }> {
    if (abort.aborted) {
      account.close();
      return {};
    }
    if (account.kind === "verified") {
      enter(account, account.offerLocalMachine ?? false, abort);
      return {};
    }
    signedIn = account;
    if (account.kind === "existing") {
      sponsorOnline = account.sponsorReachable ?? account.sponsorOnline;
      pairV1Account = account.pairV1 === true;
      passphraseVaultAvailable.set(account.hasPassphraseVault === true);
      if (pairV1Account) {
        if (sponsorOnline) {
          screen.set({ kind: "choose", sponsorOnline });
          return { autoRequestApproval: true };
        }
        screen.set({ kind: "recovery" });
        return {};
      }
      screen.set({ kind: "choose", sponsorOnline });
      return {};
    }
    if (account.completeAutomatically) {
      const verifiedFirst = await account.completeAutomatically(abort);
      enter(verifiedFirst, verifiedFirst.offerLocalMachine ?? true, abort);
      return {};
    }
    const next = await account.prepare(abort);
    if (abort.aborted) {
      next.close();
      return {};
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
    return {};
  }

  function signIn(otp?: string) {
    if (recoveryRequired()) return;
    const current = screen();
    if (current.kind === "welcome" && adapter.sendSignInCode) {
      screen.set({ kind: "email" });
      return;
    }
    if (current.kind !== "welcome" && (current.kind !== "otp" || !otp)) return;
    if (task.busy()) return;
    if (current.kind === "otp" && otp) setDraft("otp", otp);
    let autoApprove = false;
    void run(async (abort) => {
      const account = await adapter.signIn(abort, current.kind === "otp" && otp ? { email: current.email, otp } : undefined);
      const outcome = await handleSignedInAccount(account, abort);
      autoApprove = outcome.autoRequestApproval === true;
    }, () => {
      releaseDraft();
      releaseSignIn();
    }).then(() => {
      if (autoApprove) requestApproval();
    });
  }

  function signInWithPasskey() {
    if (recoveryRequired() || !adapter.signInWithPasskey) return;
    const current = screen();
    if (current.kind !== "welcome" && current.kind !== "email") return;
    let autoApprove = false;
    void run(async (abort) => {
      const account = await adapter.signInWithPasskey!(abort);
      const outcome = await handleSignedInAccount(account, abort);
      autoApprove = outcome.autoRequestApproval === true;
    }, () => {
      releaseDraft();
      releaseSignIn();
    }).then(() => {
      if (autoApprove) requestApproval();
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

  function challengeGroups(): readonly [number, number] {
    const first = draft && Number.isInteger(draft.challengeGroup) && draft.challengeGroup >= 1 && draft.challengeGroup <= 8
      ? draft.challengeGroup
      : 3;
    const second = ((first + 2) % 8) + 1;
    return [first, second];
  }

  function confirmGroups(first: string, second: string) {
    const current = draft;
    if (screen().kind !== "confirm" || !current || task.busy()) return;
    const [firstGroup, secondGroup] = challengeGroups();
    // An incomplete group is reported in place, like a wrong one, and nothing is cleared.
    const firstNorm = normalizeRecoveryGroup(first);
    const secondNorm = normalizeRecoveryGroup(second);
    if (!/^[A-Z0-9]{4}$/.test(firstNorm) || !/^[A-Z0-9]{4}$/.test(secondNorm)) {
      task.error.set("recovery_group");
      return;
    }
    if (firstNorm !== recoveryGroups[firstGroup - 1] || secondNorm !== recoveryGroups[secondGroup - 1]) {
      task.error.set("recovery_group");
      return;
    }
    // Pass the user-entered normalized challenge group directly to the adapter (never bypass from memory).
    void run(async (abort) => {
      const account = await current.confirm(firstNorm, abort);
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
  async function signOut(options?: SignOutOptions) {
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
    // An iOS/Android device with a push registration retains its identity until the signed clear is acknowledged unless forced offline.
    try { await details.signOut(options); }
    catch (error) {
      const { code, afterMs, host } = enrollmentProblem(error);
      retain = code === "push_unregister" && !options?.forceOffline;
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
    if (signedIn?.kind === "existing" && screen().kind !== "choose" && !(pairV1Account && !sponsorOnline && screen().kind === "recovery")) {
      screen.set({ kind: "choose", sponsorOnline });
    } else {
      releaseSignIn();
      screen.set(initial());
    }
  }

  function requestApproval() {
    const account = signedIn;
    const kind = screen().kind;
    if ((kind !== "choose" && kind !== "recovery") || account?.kind !== "existing" || task.busy()) return;
    screen.set({ kind: "waiting" });
    let pendingAuto: PendingApproval<VerifiedEnrollment> | undefined;
    void run(async (abort) => {
      const next = await account.requestApproval(abort, pairV1Account ? { singleStep: true } : undefined);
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
      screen.set({ kind: "compare", sas: next.sas, expiresAt: next.expiresAt, ...(next.autoCompleting && { autoCompleting: true }) });
      if (next.autoCompleting && next.waitForCompletion) {
        pendingAuto = next;
      }
    }, (code) => {
      releaseApproval();
      if (code === "no_sponsor") sponsorOnline = false;
      screen.set(pairV1Account && !sponsorOnline ? { kind: "recovery" } : { kind: "choose", sponsorOnline });
    }).then(() => {
      // Await pairV1 auto-completion outside task.run so task.busy() is false on compare (dismiss/back/openRecovery stay responsive).
      const active = pendingAuto;
      if (!active?.waitForCompletion || approval !== active) return;
      void active.waitForCompletion.then(
        (result) => {
          if (approval !== active || screen().kind !== "compare") {
            result.close();
            return;
          }
          enter(result, false, new AbortController().signal);
        },
        (error) => {
          if (approval !== active) return;
          const { code, afterMs, host } = enrollmentProblem(error);
          releaseApproval();
          if (code === "no_sponsor") sponsorOnline = false;
          task.retryAfter.set(afterMs);
          task.host.set(host);
          task.error.set(code);
          screen.set(pairV1Account && !sponsorOnline ? { kind: "recovery" } : { kind: "choose", sponsorOnline });
        },
      );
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
    const kind = screen().kind;
    if (kind !== "choose" && kind !== "waiting" && kind !== "compare") return;
    if (kind !== "choose") {
      task.cancel();
      releaseApproval();
    }
    task.error.set(null);
    screen.set({ kind: "recovery" });
  }

  function openDirectRecovery() {
    if (!adapter.recoverDirectly || task.busy()) return;
    const kind = screen().kind;
    if (kind !== "welcome" && kind !== "email") return;
    passphraseVaultAvailable.set(false);
    task.error.set(null);
    screen.set({ kind: "recovery" });
  }

  function resetByEmail() {
    const account = signedIn;
    if (screen().kind !== "recovery" || account?.kind !== "existing" || !account.resetByEmail || task.busy()) return;
    const reset = account.resetByEmail;
    void run(async abort => enter(await reset(abort), false, abort), code => {
      if (code === "reset_reauth") {
        releaseSignIn();
        screen.set({ kind: "email" });
      }
    });
  }

  function recover(code: string) {
    if (screen().kind !== "recovery" || !code) return;
    const account = signedIn;
    if (account?.kind === "existing") {
      void run(async (abort) => enter(await account.recover(code, abort), false, abort));
      return;
    }
    if (adapter.recoverDirectly) {
      void run(async (abort) => enter(await adapter.recoverDirectly!(code, abort), false, abort));
    }
  }

  function recoverWithPassphrase(passphrase: string) {
    const account = signedIn;
    if (screen().kind !== "recovery" || account?.kind !== "existing" || !account.recoverWithPassphrase || !passphrase) return;
    void run(async (abort) => enter(await account.recoverWithPassphrase!(passphrase, abort), false, abort));
  }

  return {
    replacesLocalData: () => draft?.replacesLocalData === true,
    resetByEmail, canResetByEmail: () => signedIn?.kind === "existing" && !!signedIn.resetByEmail,
    hasPassphraseVault: () => passphraseVaultAvailable(),
    canRecoverDirectly: adapter.recoverDirectly !== undefined,
    canSignInWithPasskey: adapter.signInWithPasskey !== undefined,
    challengeGroups,
    screen, localSession, localSessionAbsent, localAttachmentError, attachLocalAccount, task, dialogOpen, saved, drafts, setDraft, dirty, signOut, dismiss, reopen, reviewRecovery, discardLocal,
    localRecovery, retryLocalDevice, requestLocalDeviceReset, cancelLocalDeviceReset, confirmLocalDeviceReset,
    signIn, signInWithPasskey, sendSignInCode, resendSignInCode, changeEmail, confirmSaved, confirmGroups, back, requestApproval, compare, openRecovery, openDirectRecovery, recover, recoverWithPassphrase,
  };
}
