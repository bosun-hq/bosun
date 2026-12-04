import { cleanup, signal } from "nsh";
import {
  EnrollmentFailure, type JoinCandidate, type JoinNotice, type MachineCandidate, type MachineInvite, type PendingApproval,
  type SponsorAdapter,
} from "./adapter";
import { enrollmentTask } from "./task";

type Panel =
  | { kind: "account" | "add-machine" | "approval" | "other-mac" }
  // "starting" covers installing and starting the local service; "connecting" is the account step.
  | { kind: "connect-local"; stage: "starting" | "connecting" }
  | { kind: "machine-code" }
  | { kind: "linux"; command?: string }
  | { kind: "sas" | "machine-sas"; sas: string; expiresAt: number }
  | { kind: "confirm-client"; device: string; name: string; platform: string }
  | { kind: "confirm-machine"; device: string; name: string; platform: string; detail?: string; idCode?: readonly string[] };

/** `approved` is told which device this client just added, with the name and platform it announced. */
export function sponsor(
  adapter: SponsorAdapter, offerLocalMachine: boolean,
  approved?: (device: string, label: { name: string; platform: string }) => void,
) {
  const canPairLocal = adapter.canPairLocal !== false;
  const panel = signal<Panel | null>(offerLocalMachine ? { kind: "add-machine" } : null);
  const inbox = signal<JoinNotice[]>([]);
  // The pairing code typed for a remote machine. It outlives a failed attempt (the person goes back to the choice and tries
  // again without typing it a second time) and is dropped as soon as the dialogs are left or the machine is added.
  const pairingCode = signal("");
  const task = enrollmentTask();
  let notice: JoinNotice | undefined;
  let noticeStarted = false;
  let compare: PendingApproval<JoinCandidate> | undefined;
  let client: JoinCandidate | undefined;
  let machine: MachineCandidate | undefined;
  let invite: MachineInvite | undefined;
  let machineCompare: PendingApproval<MachineCandidate> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let inboxExpiry: ReturnType<typeof setTimeout> | undefined;

  function resetAttempt() {
    task.cancel();
    if (expiry !== undefined) clearTimeout(expiry);
    expiry = undefined;
    compare?.close();
    client?.close();
    machine?.close();
    invite?.close();
    machineCompare = undefined;
    invite = undefined;
    compare = undefined;
    client = undefined;
    machine = undefined;
  }

  function refreshInbox() {
    if (inboxExpiry !== undefined) clearTimeout(inboxExpiry);
    const now = Date.now();
    const alive = inbox().filter((item) => item.expiresAt > now);
    if (alive.length !== inbox().length) inbox.set(alive);
    inboxExpiry = alive.length ? setTimeout(refreshInbox, Math.min(...alive.map((item) => item.expiresAt)) - now) : undefined;
  }

  // Transport subscriptions send only account-scoped notices. Pin one notice while reviewing it.
  const unsubscribe = adapter.subscribe((incoming) => {
    if (!incoming.id || !Number.isFinite(incoming.expiresAt) || incoming.expiresAt <= Date.now()) return;
    if (inbox().some((item) => item.id === incoming.id)) return;
    inbox.set([...inbox(), incoming]);
    refreshInbox();
  });

  cleanup(() => {
    pairingCode.set("");
    unsubscribe();
    resetAttempt();
    if (inboxExpiry !== undefined) clearTimeout(inboxExpiry);
  });

  function show(kind: "account" | "add-machine" | "approval" | "other-mac" | null) {
    resetAttempt();
    if (kind === null || kind === "account" || kind === "approval") pairingCode.set("");
    if (noticeStarted) forgetNotice();
    refreshInbox();
    notice = kind === "approval" ? inbox()[0] : undefined;
    if (notice) {
      const remaining = notice.expiresAt - Date.now();
      if (remaining <= 0) {
        expireNotice();
        return;
      }
      expiry = setTimeout(expireNotice, remaining);
    }
    panel.set(kind && (kind !== "approval" || notice) ? { kind } : null);
  }

  function forgetNotice() {
    const id = notice?.id;
    notice = undefined;
    noticeStarted = false;
    inbox.set(inbox().filter((item) => item.id !== id));
  }

  function finishNotice() {
    pairingCode.set("");
    resetAttempt();
    forgetNotice();
    refreshInbox();
    panel.set(null);
  }

  function expireNotice() {
    finishNotice();
    task.error.set("expired");
  }

  function setExpiry(deadline: number, expired: () => void) {
    if (expiry !== undefined) clearTimeout(expiry);
    if (!Number.isFinite(deadline) || deadline <= Date.now()) throw new EnrollmentFailure("expired");
    expiry = setTimeout(expired, deadline - Date.now());
  }

  function startComparison() {
    const request = notice;
    if (panel()?.kind !== "approval" || !request) return;
    void task.run(async (abort) => {
      if (request.expiresAt <= Date.now()) throw new EnrollmentFailure("expired");
      noticeStarted = true;
      const pending = await adapter.compare(request, abort);
      if (abort.aborted) {
        pending.close();
        return;
      }
      compare = pending;
      if (!/^\d{6}$/.test(pending.sas)) throw new EnrollmentFailure("failed");
      setExpiry(Math.min(request.expiresAt, pending.expiresAt), expireNotice);
      panel.set({ kind: "sas", sas: pending.sas, expiresAt: Math.min(request.expiresAt, pending.expiresAt) });
    }, finishNotice);
  }

  function decide(matches: boolean) {
    const handshake = compare;
    const request = notice;
    const current = panel();
    if (!request || (current?.kind !== "approval" && current?.kind !== "sas")) return;
    if (matches && (current.kind !== "sas" || !handshake)) return;
    void task.run(async (abort) => {
      if (Math.min(request.expiresAt, handshake?.expiresAt ?? request.expiresAt) <= Date.now()) {
        throw new EnrollmentFailure("expired");
      }
      noticeStarted = true;
      if (handshake) {
        const candidate = await handshake.confirm(matches, abort);
        if (candidate) {
          if (abort.aborted) {
            candidate.close();
            return;
          }
          if (request.role === "machine") {
            reviewMachine({ ...candidate, role: "machine", transport: "remote" });
          } else {
            client = candidate;
            panel.set({ kind: "confirm-client", device: candidate.device, name: candidate.name, platform: candidate.platform });
          }
          return;
        }
      } else await adapter.decline(request, abort);
      if (!abort.aborted) finishNotice();
    }, finishNotice);
  }

  function commitClient(approve: boolean) {
    const candidate = client;
    if (panel()?.kind !== "confirm-client" || !candidate) return;
    void task.run(async (abort) => {
      if (approve) {
        await candidate.confirm(abort);
        if (!abort.aborted) approved?.(candidate.device, { name: candidate.name, platform: candidate.platform });
      } else await candidate.decline?.(abort);
      if (!abort.aborted) finishNotice();
    }, finishNotice);
  }

  // A machine candidate must be a machine over the transport this attempt asked for.
  function accept(candidate: MachineCandidate, transport: "local" | "remote") {
    machine = candidate;
    if (candidate.role !== "machine") throw new EnrollmentFailure("wrong_role");
    if (candidate.transport !== transport) throw new EnrollmentFailure(transport === "local" ? "local_unavailable" : "failed");
    if (candidate.expiresAt !== undefined) {
      setExpiry(candidate.expiresAt, () => {
        show("add-machine");
        task.error.set("expired");
      });
    }
  }

  // A failed or expired attempt goes back to the choice with its message.
  const back = () => show("add-machine");

  // "This Mac": choosing it is the confirmation. The local socket is bound to the same OS user and
  // the candidate is added with this client's device signature, with no second prompt.
  function connectLocal() {
    if (!canPairLocal || panel()?.kind !== "add-machine") return;
    panel.set({ kind: "connect-local", stage: "starting" });
    void task.run(async (abort) => {
      const candidate = await adapter.prepareMachine({ transport: "local" }, abort);
      if (abort.aborted) {
        candidate.close();
        return;
      }
      accept(candidate, "local");
      panel.set({ kind: "connect-local", stage: "connecting" });
      await candidate.confirm(abort);
      if (abort.aborted) return;
      resetAttempt();
      panel.set(null);
    }, back);
  }

  function reviewMachine(candidate: MachineCandidate) {
    accept(candidate, "remote");
    panel.set({
      kind: "confirm-machine", device: candidate.device, name: candidate.name, platform: candidate.platform,
      ...(candidate.detail !== undefined && { detail: candidate.detail }),
      ...(candidate.idCode !== undefined && { idCode: candidate.idCode }),
    });
  }

  function enterMachineCode() {
    const current = panel()?.kind;
    if (current !== "add-machine" && current !== "other-mac" && current !== "linux") return;
    if (current === "linux") resetAttempt();
    panel.set({ kind: "machine-code" });
  }

  function prepareRemoteMachine(code: string) {
    code = code.trim();
    if (panel()?.kind !== "machine-code" || !code) return;
    void task.run(async (abort) => {
      const candidate = await adapter.prepareMachine({ transport: "remote", code }, abort);
      if (abort.aborted) {
        candidate.close();
        return;
      }
      if (!candidate.idCode?.length) {
        candidate.close();
        throw new EnrollmentFailure("machine_version");
      }
      reviewMachine(candidate);
    }, back);
  }

  // Headless machine: show the rendezvous command, then compare the authenticated SAS.
  function inviteLinux() {
    const create = adapter.inviteMachine?.bind(adapter);
    if (panel()?.kind !== "add-machine" || !create) return;
    panel.set({ kind: "linux" });
    void task.run(async (abort) => {
      const pending = await create(abort);
      if (abort.aborted) {
        pending.close();
        return;
      }
      invite = pending;
      setExpiry(pending.expiresAt, () => {
        show("add-machine");
        task.error.set("expired");
      });
      panel.set({ kind: "linux", command: pending.command });
      const comparison = await pending.compare(abort);
      if (abort.aborted) {
        comparison.close();
        return;
      }
      machineCompare = comparison;
      if (!/^\d{6}$/.test(comparison.sas)) throw new EnrollmentFailure("failed");
      panel.set({ kind: "machine-sas", sas: comparison.sas, expiresAt: comparison.expiresAt });
    }, back);
  }

  function decideMachineSas(matches: boolean) {
    const comparison = machineCompare;
    if (panel()?.kind !== "machine-sas" || !comparison) return;
    void task.run(async (abort) => {
      if (Date.now() >= comparison.expiresAt) throw new EnrollmentFailure("expired");
      const candidate = await comparison.confirm(matches, abort);
      if (abort.aborted) {
        candidate?.close();
        return;
      }
      if (!matches) {
        candidate?.close();
        throw new EnrollmentFailure("mismatch");
      }
      if (!candidate) throw new EnrollmentFailure("declined");
      reviewMachine(candidate);
    }, back);
  }

  function commitMachine() {
    const candidate = machine;
    if (panel()?.kind !== "confirm-machine" || !candidate) return;
    void task.run(async (abort) => {
      if (candidate.expiresAt !== undefined && Date.now() >= candidate.expiresAt) throw new EnrollmentFailure("expired");
      await candidate.confirm(abort);
      if (abort.aborted) return;
      approved?.(candidate.device, { name: candidate.name, platform: candidate.platform });
      finishNotice();
    }, back);
  }

  function declineMachine() {
    const candidate = machine;
    if (panel()?.kind !== "confirm-machine" || !candidate) return;
    void task.run(async (abort) => {
      await candidate.decline?.(abort);
      if (abort.aborted) return;
      finishNotice();
    }, back);
  }

  return {
    panel, inbox, task, pairingCode, show, startComparison, decide, commitClient, canPairLocal,
    connectLocal, enterMachineCode, prepareRemoteMachine, inviteLinux, decideMachineSas, commitMachine, declineMachine, canInvite: adapter.inviteMachine !== undefined,
  };
}
