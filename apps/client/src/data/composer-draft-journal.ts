import { isDeviceId, parseCommandEnvelope } from "@bosun/identity";
import { ProtocolError, resultCommandId, userMessageItemId, type CommandEnvelope } from "@bosun/protocol";
import type { CommandResult } from "../commands/result";
import type { MessageInput } from "../commands/types";
import type { ChatSettingsBridge } from "./chatSettings";
import type { ComposerDraftStorage } from "./source";

export type SteerReplay = { input: MessageInput; run: string; duringRun: "steer" | "queue" };
type Replay = { envelope: CommandEnvelope; deadline: number; steer?: SteerReplay };
type DraftChip = { kind: "attachment" | "reference"; label: string };
export type DraftCommand = Pick<CommandEnvelope, "id" | "from" | "to"> & {
  op: "send" | "answer" | "task_send";
  thread: string;
  item?: string;
  replay?: Replay;
  chips?: readonly DraftChip[];
};
export type MessagePrepared = (item: string, command?: DraftCommand) => void | Promise<void>;
export type AnswerPrepared = (command: DraftCommand) => void | Promise<void>;

export type DraftSendOutcome = CommandResult["outcome"] | "not_submitted";
type Receipt = { draftThread: string; command: DraftCommand; outcome?: DraftSendOutcome; reason?: string };
type Recovery = { text: string; receipt: string };
export type DraftRecoveryCopy = Recovery & {
  retryUntil?: number; refusal?: string; retiredSender?: true; nativeAnswer?: true;
  chips?: readonly (DraftChip & { replayable: boolean })[];
};
export type ComposerRetry =
  | { kind: "ready"; replay: Replay; op: DraftCommand["op"]; thread: string }
  | { kind: "refused"; reason: string }
  | { kind: "accepted" | "expired" | "retired_sender" | "unavailable" };
type SavedDraft = { text: string; receipt?: string; recoveries: Recovery[] };
const MAX_RECOVERY_COPIES = 16;
const draftKey = (thread: string) => `composer.draft.v1:${thread}`;
const receiptKey = (id: string) => `composer.draft.receipt.v1:${id}`;
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? value as Record<string, unknown> : {};

const restorable = (outcome: Receipt["outcome"]) => outcome === "rejected" || outcome === "not_submitted";
function steerReplay(value: unknown): SteerReplay | undefined {
  const { input, run, duringRun } = object(value);
  const { text, attachments, refs } = object(input);
  if (typeof run !== "string" || (duringRun !== "steer" && duringRun !== "queue") || typeof text !== "string" ||
    (attachments !== undefined && !Array.isArray(attachments)) || (refs !== undefined && !Array.isArray(refs))) return;
  return { run, duringRun, input: input as MessageInput };
}
function recovery(value: unknown): Recovery | undefined {
  const { text, receipt } = object(value);
  if (typeof text === "string" && typeof receipt === "string") return { text, receipt };
}
function draftChips(value: unknown): DraftChip[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    const { kind, label } = object(entry);
    return (kind === "attachment" || kind === "reference") && typeof label === "string" && label.trim()
      ? [{ kind, label }] : [];
  });
}

/** The encrypted checkpoint precedes transport submission. Keep definitive failures in the
 * receipt so they survive even if the editable draft cannot be rewritten. */
export class ComposerDraftJournal implements ComposerDraftStorage {
  private readonly listeners = new Set<(thread: string, receipt: string, outcome: DraftSendOutcome) => void>();
  private readonly draftWrites = new Map<string, Promise<void>>();

  constructor(private readonly store: ChatSettingsBridge, private readonly account: string, private readonly device: string) {}

  private async load(thread: string): Promise<SavedDraft> {
    const value = await this.store.getSetting(this.account, draftKey(thread));
    if (typeof value === "string") return { text: value, recoveries: [] };
    const { text, receipt, recoveries } = object(value);
    return {
      text: typeof text === "string" ? text : "",
      ...(typeof receipt === "string" && { receipt }),
      recoveries: Array.isArray(recoveries) ? recoveries.flatMap(value => recovery(value) ?? []) : [],
    };
  }

  async read(thread: string): Promise<string> {
    const { text, receipt } = await this.load(thread);
    if (!receipt) return text;
    const result = await this.readReceipt(receipt);
    return result?.draftThread === thread && restorable(result.outcome) ? text : "";
  }

  async recoveryCopies(thread: string): Promise<DraftRecoveryCopy[]> {
    return this.copies(thread, await this.load(thread), false);
  }

  private async copies(thread: string, draft: SavedDraft, includeEditableRefusal: boolean): Promise<DraftRecoveryCopy[]> {
    const active = recovery(draft);
    const copies = active ? [...draft.recoveries, active] : draft.recoveries;
    const pending = await Promise.all(copies.map(async copy => {
      const result = await this.readReceipt(copy.receipt);
      if (result?.draftThread === thread && result.outcome === "accepted") return [];
      if (result?.draftThread !== thread) return [copy];
      const chips = (replayable: boolean) => result.command.chips?.length
        ? { chips: result.command.chips.map(chip => ({ ...chip, replayable })) } : {};
      if (restorable(result.outcome)) {
        if (copy.receipt === draft.receipt && !includeEditableRefusal && !result.command.chips?.length) return [];
        return [{ ...copy, refusal: result.reason ?? "not_sent", ...chips(false) }];
      }
      const retiredSender = result.command.from !== this.device;
      const retryUntil = !retiredSender ? result.command.replay?.deadline : undefined;
      return [{ ...copy, ...chips(retryUntil !== undefined && retryUntil > Date.now()),
        ...(retryUntil !== undefined && { retryUntil }),
        ...(result.command.op === "answer" && { nativeAnswer: true as const }), ...(retiredSender && { retiredSender: true as const }) }];
    }));
    return pending.flat();
  }

  private mutate(thread: string, update: () => Promise<void>) {
    const write = (this.draftWrites.get(thread) ?? Promise.resolve()).catch(() => {}).then(update);
    this.draftWrites.set(thread, write);
    return write.finally(() => {
      if (this.draftWrites.get(thread) === write) this.draftWrites.delete(thread);
    });
  }

  write(thread: string, text: string, settledReceipt?: string): Promise<void> {
    return this.mutate(thread, async () => {
      const recoveries = (await this.copies(thread, await this.load(thread), true)).flatMap(({ text, receipt }) =>
        receipt === settledReceipt ? [] : [{ text, receipt }]);
      const value = recoveries.length ? { text, recoveries } : text || null;
      await this.store.setSetting(this.account, draftKey(thread), value);
    });
  }

  stage(thread: string, text: string, command: DraftCommand, mode: "editable" | "recovery", supersedes?: string): Promise<void> {
    return this.mutate(thread, () => this.stageDraft(thread, text, command, mode, supersedes));
  }

  private async stageDraft(thread: string, text: string, command: DraftCommand, mode: "editable" | "recovery", supersedes?: string) {
    if (command.from !== this.device || (command.op === "send" && command.thread !== thread)) {
      throw new Error("Unexpected composer send scope");
    }
    const receipt = resultCommandId(command);
    const draft = await this.load(thread);
    const recoveries = (await this.copies(thread, draft, true)).flatMap(({ text, receipt }) =>
      receipt === supersedes ? [] : [{ text, receipt }]);
    if (recoveries.length >= MAX_RECOVERY_COPIES && supersedes === undefined) {
      throw new ProtocolError("recovery_full", "The composer has too many saved send attempts");
    }
    const editable = supersedes !== undefined && draft.receipt === supersedes ? { text: "" } : draft;
    const saved = mode === "recovery"
      ? { ...editable, recoveries: [...recoveries.filter(copy => copy.receipt !== draft.receipt), { text, receipt }] }
      : { text, receipt, ...(recoveries.length && { recoveries }) };
    await this.store.setSetting(this.account, receiptKey(receipt), { draftThread: thread, command });
    await this.store.setSetting(this.account, draftKey(thread), saved);
  }

  replace(thread: string, prior: string, command: DraftCommand): Promise<void> {
    return this.mutate(thread, async () => {
      const [draft, receipt] = await Promise.all([this.load(thread), this.expected(prior)]);
      const copy = draft.receipt === prior ? recovery(draft) : draft.recoveries.find(copy => copy.receipt === prior);
      if (!copy || receipt?.draftThread !== thread || receipt.outcome !== "rejected" ||
        (receipt.reason !== "stale_run" && receipt.reason !== "busy")) {
        throw new ProtocolError("retry_unavailable", "The refused send is no longer available");
      }
      const chips = command.chips ?? receipt.command.chips;
      await this.stageDraft(thread, copy.text, { ...command, ...(chips?.length && { chips }) }, "recovery", prior);
      await this.forget(receipt.command).catch(() => {});
    });
  }

  dismiss(thread: string, receipt: string): Promise<void> {
    return this.mutate(thread, async () => {
      const draft = await this.load(thread);
      if (draft.receipt !== receipt && !draft.recoveries.some(copy => copy.receipt === receipt)) return;
      const recoveries = draft.recoveries.filter(copy => copy.receipt !== receipt);
      const value = draft.receipt === receipt ? { text: "", recoveries } : { ...draft, recoveries };
      await this.store.setSetting(this.account, draftKey(thread), value);
      await this.store.setSetting(this.account, receiptKey(receipt), null);
    });
  }

  forget(command: DraftCommand): Promise<void> {
    return this.store.setSetting(this.account, receiptKey(resultCommandId(command)), null);
  }

  async expected(id: string): Promise<Receipt | undefined> {
    const receipt = await this.readReceipt(id);
    return receipt?.command.from === this.device ? receipt : undefined;
  }

  private async readReceipt(id: string): Promise<Receipt | undefined> {
    const { draftThread, command: value, outcome, reason } = object(await this.store.getSetting(this.account, receiptKey(id)));
    const command = object(value);
    const { from, to, thread, op } = command;
    if (!isDeviceId(from) || !isDeviceId(to) || typeof command.id !== "string" ||
        typeof draftThread !== "string" || typeof thread !== "string" ||
        (op !== "send" && op !== "answer" && op !== "task_send")) return;
    const ref: DraftCommand = { from, to, id: command.id, thread, op };
    if (resultCommandId(ref) !== id) return;
    const chips = draftChips(command.chips);
    if (op === "send" && thread === draftThread && chips.length) ref.chips = chips;
    if (op === "answer" && typeof command.item === "string") ref.item = command.item;
    const { envelope: candidate, deadline } = object(command.replay);
    if (typeof deadline === "number" && Number.isSafeInteger(deadline)) {
      try {
        const envelope = parseCommandEnvelope(candidate);
        const steer = op === "send" ? steerReplay(object(command.replay).steer) : undefined;
        if (envelope.from === from && envelope.to === to && envelope.id === ref.id) {
          ref.replay = { envelope, deadline, ...(steer && { steer }) };
        }
      } catch { /* Old or unreadable receipts still reconcile against signed results. */ }
    }
    return { draftThread, command: ref, ...(outcome === "accepted" || outcome === "rejected" ||
      outcome === "indeterminate" || outcome === "not_submitted" ? { outcome } : {}),
      ...(typeof reason === "string" && { reason }) };
  }

  async retry(thread: string, id: string): Promise<ComposerRetry> {
    const receipt = await this.readReceipt(id);
    if (receipt?.draftThread !== thread) return { kind: "unavailable" };
    if (receipt.outcome === "accepted") return { kind: "accepted" };
    if (restorable(receipt.outcome)) return { kind: "refused", reason: receipt.reason ?? "not_sent" };
    if (receipt.command.from !== this.device) return { kind: "retired_sender" };
    if (!receipt.command.replay) return { kind: "unavailable" };
    const replay = receipt.command.replay;
    return replay.deadline <= Date.now() ? { kind: "expired" } : {
      kind: "ready", replay, op: receipt.command.op, thread: receipt.command.thread,
    };
  }

  /** Called only for a local refusal before the transport took custody. */
  async refuse(id: string): Promise<void> {
    const receipt = await this.expected(id);
    if (receipt && receipt.outcome === undefined) await this.recordOutcome(id, receipt, "not_submitted");
  }

  /** A send can lose its result while the draft is already open. Refresh the recovery UI. */
  async notifyUnconfirmed(command: DraftCommand): Promise<void> {
    const id = resultCommandId(command);
    const receipt = await this.expected(id);
    if (!receipt || receipt.outcome !== undefined) return;
    for (const listener of this.listeners) listener(receipt.draftThread, id, "indeterminate");
  }

  async record(receipt: Receipt, result: CommandResult): Promise<boolean> {
    const { command } = receipt;
    if (result.replyTo !== command.id || (result.thread !== undefined && result.thread !== command.thread) ||
        (result.outcome === "accepted" && (result.thread !== command.thread ||
          (command.item !== undefined && (result.item !== command.item || result.disposition !== "applied")) ||
          (command.op === "send" && result.item !== userMessageItemId(command))))) return false;
    if (receipt.outcome === "accepted") return result.outcome === "accepted";
    if (receipt.outcome === "rejected") return result.outcome === "rejected" && result.reason === receipt.reason;
    if (receipt.outcome === "not_submitted") return false;
    await this.recordOutcome(resultCommandId(command), receipt, result.outcome, "reason" in result ? result.reason : undefined);
    return true;
  }

  private async recordOutcome(id: string, receipt: Receipt, outcome: DraftSendOutcome, reason?: string): Promise<void> {
    await this.store.setSetting(this.account, receiptKey(id), { ...receipt, outcome, ...(reason && { reason }) });
    for (const listener of this.listeners) listener(receipt.draftThread, id, outcome);
  }

  subscribe(listener: (thread: string, receipt: string, outcome: DraftSendOutcome) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}
