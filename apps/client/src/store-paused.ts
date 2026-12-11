// The store's state for the actions on paused work (§8.8, §8.1b, §5.7): the reassign sheet, the give-up confirmation, the
// switch-at-a-pause confirmation, what a card says about carried context, and the 接着做 chip. Every offer and word comes
// from data/paused-actions; nothing here changes a card.
import { batch, computed, effect, signal, Storage, untracked } from "nsh";
import { retryActionDigest, type HandoffPreview, type ProfileId } from "@bosun/protocol";
import { switchProfile, type SwitchProfile } from "./data/native-profiles";
import {
  carryBlocked, carryOf, deliveryText, mustReadExcerpt, pausedMessage, reassignConfirmation, reassignRows, switchElsewhere,
  CARRY_ON_TEXT, CURRENT_RUNTIME, REMOVAL_NOTE, type ReassignConfirmation, type ReassignRow, type SubtaskPausedFields, type SubtaskReassign,
} from "./data/paused-actions";
import type { AttemptBinding } from "./data/paused-port";
import type { Project } from "./data/projects";
import { runtimeNames } from "./data/runtime-registry";
import { installedRuntimes } from "./models";
import type { DataSource } from "./data/source";
import type { ConnectionState, Machine, SubtaskSummary, ThreadId, ThreadSummary } from "./data/types";

type Deps = {
  source: DataSource;
  threads: () => ThreadSummary[];
  summary: () => ThreadSummary | null | undefined;
  selectedId: () => ThreadId | null;
  machines: () => Machine[];
  projects: () => readonly Project[];
  connection: () => ConnectionState;
  readOnly: () => boolean;
  imported: (thread: ThreadSummary) => boolean;
  /** The open thread's waiting pause, from its own `limit` record. */
  pause: (thread: ThreadId) => { pauseId?: string | undefined; stopped?: boolean | undefined } | null;
  queuedCount: () => number;
  working: () => boolean;
  send: (thread: ThreadId, text: string) => Promise<unknown>;
};

export type ReassignSheet = {
  parent: ThreadId;
  /** The task cards being reassigned: one, or a paused group's. */
  items: string[];
  picked: string | null;
  carry: boolean;
  /** Each attempt's excerpt, fetched when carry is turned on, or why it could not be. Only an excerpt is kept. */
  previews: Readonly<Record<string, { preview: HandoffPreview } | PreviewFailure>>;
  readToEnd: boolean;
  busy: boolean;
};

/** `retry`: asking again can answer differently, as when the paused attempt's records have not all arrived. */
export type PreviewFailure = { failed: string; retry: boolean };
export type GiveUpRequest = { parent: ThreadId; item: string; attempt: string; target: string };
export type SwitchRequest = { thread: ThreadId; runtime: string; pauseId: string; consent?: SwitchProfile };
export type SwitchRow = { key: string; machineId: string; machine: string; runtime: string; disabled?: string };

const CARRIED_KEY = "bosun.carried-attempts";

export function createPausedStore(deps: Deps) {
  const port = () => deps.source.pausedActions;
  const thread = (id: ThreadId) => deps.threads().find(row => row.id === id) ?? (deps.summary()?.id === id ? deps.summary()! : undefined);
  const machine = (id: string) => deps.machines().find(row => row.id === id);
  const machineName = (id: string) => machine(id)?.name ?? "另一台机器";
  const writerOf = (id: ThreadId) => { const row = thread(id); return row ? machine(row.location.machineId) : undefined; };
  const reachable = (row: Machine | undefined) => !!row && (row.online || row.presenceUnknown === true);
  const writable = (id: ThreadId) => {
    const row = thread(id);
    return !!row && !deps.source.readOnly && !row.writerRevoked && !deps.imported(row) &&
      (id !== deps.selectedId() || !deps.readOnly()) && deps.connection() === "connected";
  };
  const row = (parent: ThreadId, item: string): SubtaskSummary | undefined => thread(parent)?.subtasks.find(t => t.id === item);

  /** Short messages under a card: why the last signed action did not happen, or that it was sent. */
  const notes = signal<Readonly<Record<string, string>>>({});
  const note = (parent: ThreadId, item: string) => notes()[`${parent}|${item}`];
  const setNote = (parent: ThreadId, item: string, text: string | null) => notes.update(all => {
    const next = { ...all };
    if (text === null) delete next[`${parent}|${item}`]; else next[`${parent}|${item}`] = text;
    return next;
  });

  // ── reassign ──────────────────────────────────────────────────────────────

  /** The card's offer, when this device can act on it: the writer takes reassigns and is reachable. */
  const offerOf = (parent: ThreadId, item: string): SubtaskReassign | undefined => {
    const writer = writerOf(parent);
    if (!port() || !writable(parent) || writer?.pauseActions !== true || writer.taskUserRetry !== true || !reachable(writer)) return;
    return row(parent, item)?.paused?.reassign;
  };

  const sheet = signal<ReassignSheet | null>(null);
  const openReassign = (parent: ThreadId, items: string[]) => {
    const offered = items.filter(item => offerOf(parent, item));
    if (offered.length) sheet.set({ parent, items: offered, picked: null, carry: false, previews: {}, readToEnd: false, busy: false });
  };
  const closeReassign = () => sheet.set(null);

  const rowsFor = (parent: ThreadId, item: string): ReassignRow[] => {
    const offer = offerOf(parent, item);
    return offer ? reassignRows(offer, deps.machines().filter(m => !!m.runtimes), deps.projects()) : [];
  };
  /** For a group, a destination is offered only where every attempt can go. */
  const rows = computed<ReassignRow[]>(() => {
    const current = sheet();
    if (!current) return [];
    const [first, ...rest] = current.items.map(item => rowsFor(current.parent, item));
    return (first ?? []).map(candidate => {
      const blocked = rest.map(list => list.find(other => other.key === candidate.key)).find(other => !other || other.disabled);
      if (!blocked && rest.every(list => list.some(other => other.key === candidate.key))) return candidate;
      const { action: _action, ...shown } = candidate;
      return { ...shown, disabled: candidate.disabled ?? blocked?.disabled ?? CURRENT_RUNTIME };
    });
  });
  const picked = () => rows().find(candidate => candidate.key === sheet()?.picked && !candidate.disabled);

  /** Why the carry toggle cannot be turned on, if it cannot. A group carries only to the attempts' own machines. */
  const carryReason = (): string | undefined => {
    const current = sheet();
    const target = picked();
    if (!current || !target) return;
    for (const item of current.items) {
      const offer = offerOf(current.parent, item);
      if (!offer) continue;
      const reason = carryBlocked(offer, deps.machines(), target);
      if (reason) return reason;
      if (current.items.length > 1 && mustReadExcerpt(offer, target)) return "批量改派只能在原机器上带上下文";
    }
  };

  /** One preview per attempt: each signed command needs its own boundary. */
  const fetchPreviews = async () => {
    // A failure is not an answer to keep: it is asked again.
    sheet.update(state => state && { ...state,
      previews: Object.fromEntries(Object.entries(state.previews).filter(([, held]) => "preview" in held)) });
    const current = sheet();
    if (!current) return;
    for (const item of current.items) {
      const card = row(current.parent, item);
      if (!card?.task || !card.attempt || sheet()?.previews[item]) continue;
      const answer = await port()!.preview(current.parent, { item, task: card.task, attempt: card.attempt });
      const result = "preview" in answer ? { preview: answer.preview }
        : { failed: pausedMessage(answer.kind === "applied" ? "failed" : answer.kind), retry: answer.kind === "unavailable" };
      sheet.update(state => state && state.parent === current.parent ? { ...state, previews: { ...state.previews, [item]: result } } : state);
    }
  };

  const pick = (key: string) => sheet.update(state => state && { ...state, picked: key, carry: false, readToEnd: false });
  const toggleCarry = () => {
    if (carryReason()) return;
    sheet.update(state => state && { ...state, carry: !state.carry, readToEnd: false });
    if (sheet()?.carry) void fetchPreviews();
  };
  /** Why an excerpt of one of these attempts could not be read. */
  const previewFailure = (items: readonly string[]): PreviewFailure | undefined => {
    for (const item of items) {
      const held = sheet()?.previews[item];
      if (held && "failed" in held) return held;
    }
  };
  const retryPreviews = () => { if (sheet()?.carry) void fetchPreviews(); };
  const markRead = () => sheet.update(state => state && !state.readToEnd ? { ...state, readToEnd: true } : state);

  const confirmation = (): ReassignConfirmation | undefined => {
    const current = sheet();
    const target = picked();
    const item = current?.items[0];
    const offer = current && item ? offerOf(current.parent, item) : undefined;
    if (!current || !target || !item || !offer) return;
    return reassignConfirmation({ offer, row: target, mode: offer.mode, carry: current.carry,
      ...(current.items.some(id => row(current.parent, id)?.paused?.deliveryUnconfirmed) && { deliveryUnconfirmed: true }) });
  };

  /** Every carried attempt's excerpt is here, and one that leaves its machine was read to its end. */
  const ready = (): boolean => {
    const current = sheet();
    const target = picked();
    if (!current || !target || current.busy) return false;
    if (!current.carry) return true;
    if (carryReason()) return false;
    return current.items.every(item => {
      const preview = current.previews[item];
      return !!preview && "preview" in preview;
    }) && (current.items.some(item => { const offer = offerOf(current.parent, item); return offer && mustReadExcerpt(offer, target); })
      ? current.readToEnd : true);
  };

  /** Attempts this device reassigned with context: their cards can say 待确认 until the destination says more. */
  const carried = signal<ReadonlySet<string>>(new Set());
  Storage.getItem(CARRIED_KEY).then(raw => {
    if (!raw) return;
    try { carried.update(all => new Set([...JSON.parse(raw) as string[], ...all])); } catch { /* An unreadable list says nothing. */ }
  }).catch(() => {});
  const remember = (key: string) => {
    carried.update(all => new Set([...all, key]));
    void Storage.setItem(CARRIED_KEY, JSON.stringify([...carried()].slice(-200))).catch(() => {});
  };
  const carriedKey = (parent: ThreadId, task: string, from: string) => `${parent}|${task}|${from}`;

  /** One signed command per attempt, with independent results. */
  const confirmReassign = async () => {
    const current = sheet();
    const target = picked();
    if (!current || !target || !ready()) return;
    sheet.set({ ...current, busy: true });
    await Promise.all(current.items.map(async item => {
      const offer = offerOf(current.parent, item);
      const card = row(current.parent, item);
      const action = rowsFor(current.parent, item).find(candidate => candidate.key === target.key)?.action;
      const to = rowsFor(current.parent, item).find(candidate => candidate.key === target.key)?.to;
      if (!offer || !card?.task || !card.attempt || !action || !to) return;
      const preview = current.previews[item];
      const carry = current.carry && preview && "preview" in preview ? carryOf(preview.preview.pauseId, preview.preview) : undefined;
      const outcome = await port()!.reassign(current.parent, { item, task: card.task, attempt: card.attempt, to,
        digest: retryActionDigest(action), mode: offer.mode, ...(carry && { carry }) });
      if (outcome.kind === "applied") {
        if (carry) remember(carriedKey(current.parent, card.task, card.attempt));
        setNote(current.parent, item, null);
      } else setNote(current.parent, item, pausedMessage(outcome.kind));
    }));
    sheet.set(null);
  };

  // ── give-up ───────────────────────────────────────────────────────────────

  const giveUpRequest = signal<GiveUpRequest | null>(null);
  /** The card's offer, when this device can sign it. */
  const giveUpOffer = (parent: ThreadId, item: string) =>
    port() && writable(parent) && reachable(writerOf(parent)) ? row(parent, item)?.paused?.giveUp : undefined;
  const requestGiveUp = (parent: ThreadId, item: string) => {
    const offer = giveUpOffer(parent, item);
    if (offer) giveUpRequest.set({ parent, item, attempt: offer.attempt, target: offer.target });
  };
  const confirmGiveUp = async () => {
    const request = giveUpRequest();
    if (!request) return;
    giveUpRequest.set(null);
    const card = row(request.parent, request.item);
    const offer = giveUpOffer(request.parent, request.item);
    if (!card?.task || offer?.attempt !== request.attempt || offer.target !== request.target) return;
    const binding: AttemptBinding & { target: string } =
      { item: request.item, task: card.task, attempt: request.attempt, target: request.target };
    const outcome = await port()!.giveUp(request.parent, binding);
    setNote(request.parent, request.item, outcome.kind === "applied" ? null : pausedMessage(outcome.kind));
  };

  // ── carried context on a card ─────────────────────────────────────────────

  type Notice = { entries: number; dropped: number; delivered: string };
  const notices = signal<Readonly<Record<string, Notice>>>({});
  const asked = new Map<string, string>();
  // Delivery is stated only from the destination's own record, read from the new child thread.
  effect(() => {
    const open = deps.summary();
    const read = port()?.handoffNotice;
    if (!open || !read) return;
    const sent = carried();
    for (const card of open.subtasks) {
      const child = card.childThreadId;
      const attempt = card.attempt;
      if (!child || !attempt || !card.supersedes && !(card.task && sent.has(carriedKey(open.id, card.task, attempt)))) continue;
      const key = `${child}|${attempt}`;
      const stamp = `${card.state}|${card.updatedAt ?? 0}`;
      if (asked.get(key) === stamp || untracked(() => notices()[key])) continue;
      asked.set(key, stamp);
      void read(child, attempt).then(notice => {
        if (notice) notices.update(all => ({ ...all, [key]: notice }));
      }).catch(() => {});
    }
  });

  const delivery = (parent: ThreadId, item: string): string | undefined => {
    const card = row(parent, item);
    if (!card?.attempt) return;
    return deliveryText({
      notice: card.childThreadId ? notices()[`${card.childThreadId}|${card.attempt}`] : undefined,
      carried: !!card.task && !!card.supersedes && carried().has(carriedKey(parent, card.task, card.supersedes)),
      state: card.state, deliveryUnconfirmed: card.paused?.deliveryUnconfirmed, neverSent: card.paused?.neverSent,
    });
  };

  // ── a paused top-level thread ─────────────────────────────────────────────

  /** The open thread's pause that can be ended or switched at: its writer takes it and nothing is being continued. */
  const openPause = (): { thread: ThreadId; pauseId: string; writer: Machine } | undefined => {
    const id = deps.selectedId();
    if (!id || !port() || !writable(id)) return;
    const writer = writerOf(id);
    const pause = deps.pause(id);
    if (!writer || writer.pauseActions !== true || !reachable(writer) || !pause?.pauseId || thread(id)?.parentThreadId) return;
    return { thread: id, pauseId: pause.pauseId, writer };
  };
  /** Both controls wait while a continue runs or its delivery is unknown. */
  const pauseBusy = () => {
    const id = deps.selectedId();
    return !id || deps.working() || !!deps.pause(id)?.stopped;
  };
  const ending = signal(false);
  const endError = signal<string | null>(null);
  const endPause = async () => {
    const open = openPause();
    if (!open || ending() || pauseBusy()) return;
    ending.set(true);
    endError.set(null);
    try { await port()!.endPause(open.thread, open.pauseId); }
    catch { endError.set("没有发出：这个暂停可能已经变化"); }
    finally { ending.set(false); }
  };

  const switchOpen = signal(false);
  const switchRows = (): SwitchRow[] => {
    const open = openPause();
    if (!open) return [];
    const current = thread(open.thread)?.location.runtime;
    return deps.machines().flatMap(host => (host.runtimes ? installedRuntimes(host) : []).map(runtime => {
      const here = host.id === open.writer.id;
      const base = { key: `${host.id}:${runtime}`, machineId: host.id, machine: host.name, runtime };
      return !here ? { ...base, disabled: switchElsewhere(open.writer.name) }
        : runtime === current ? { ...base, disabled: CURRENT_RUNTIME } : base;
    }));
  };
  const switchRequest = signal<SwitchRequest | null>(null);
  const requestSwitch = (runtime: string) => {
    const open = openPause();
    if (!open || pauseBusy()) return;
    const row = thread(open.thread)!;
    const consent = switchProfile(open.writer, runtime, row.title, row.location.runtime);
    switchOpen.set(false);
    switchRequest.set({ thread: open.thread, runtime, pauseId: open.pauseId, ...(consent && { consent }) });
  };
  const switchError = signal<string | null>(null);
  /** After a switch with nothing queued, the composer offers to carry on. */
  const carryOn = signal<ThreadId | null>(null);
  const confirmSwitch = async () => {
    const request = switchRequest();
    const open = openPause();
    if (!request || open?.thread !== request.thread || open.pauseId !== request.pauseId) {
      switchRequest.set(null);
      return;
    }
    const consent = request.consent;
    if (consent && !("sheet" in consent)) return;
    const wire = Object.entries(runtimeNames).find(([, label]) => label === request.runtime)?.[0] ?? request.runtime;
    const queued = deps.queuedCount();
    const profile: ProfileId | undefined = consent && "sheet" in consent ? consent.profile : undefined;
    switchRequest.set(null);
    switchError.set(null);
    try {
      await port()!.switchAtPause(request.thread, thread(request.thread)?.runtimeEpoch ?? 0, wire, request.pauseId, undefined,
        ...(profile === undefined ? [] : [profile]) as [ProfileId?]);
      if (!queued) carryOn.set(request.thread);
    } catch {
      switchError.set("没有换运行时：线程可能已经变化");
    }
  };
  const carryOnShown = () => carryOn() !== null && carryOn() === deps.selectedId() && !deps.working() && !deps.queuedCount();
  const sendCarryOn = async () => {
    const id = carryOn();
    if (!id) return;
    batch(() => carryOn.set(null));
    await deps.send(id, CARRY_ON_TEXT);
  };

  /** Said by a removal confirmation when that machine holds an attempt that has not retired. */
  const removalNote = (machineId: string): string | undefined => {
    const settled = new Set(["done", "failed", "cancelled", "declined", "not_started", "queued", "blocked", "blocked_failed"]);
    const holds = deps.threads().some(row => row.subtasks.some(card =>
      card.machine === machineId && !settled.has(card.state) || card.paused?.retirement?.target === machineId));
    return holds ? REMOVAL_NOTE : undefined;
  };

  return {
    removalNote,
    sheet, rows, picked, offerOf, openReassign, closeReassign, pick, toggleCarry, previewFailure, retryPreviews,
    carryReason, confirmation, ready,
    confirmReassign, markRead,
    giveUpRequest, giveUpOffer, requestGiveUp, confirmGiveUp, machineName,
    note, delivery,
    openPause, pauseBusy, ending, endError, endPause, switchOpen, switchRows, switchRequest, requestSwitch, switchError,
    confirmSwitch, carryOnShown, sendCarryOn,
    fields: (parent: ThreadId, item: string): SubtaskPausedFields | undefined => row(parent, item)?.paused,
    attemptOf: (parent: ThreadId, item: string) => row(parent, item)?.attempt,
    writerId: (parent: ThreadId) => thread(parent)?.location.machineId ?? "",
  };
}

export type PausedStore = ReturnType<typeof createPausedStore>;
