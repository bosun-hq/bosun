// What an approval card offers beyond "批准一次" and how each choice is carried out. Only 批准一次 sends at once. A
// remembered approval (an item of the one dropdown 本会话都允许 ⌄: 本会话, 此项目, 这台机器, a server's read-only tools) is the signed approval's own scope
// (`approve_session` with scope session, or `approve_once` with scope project, machine or server_readonly) and the
// writer stores the EXACT bound action: so the choice first shows that action with its scope ("将记住这一个精确操作：…
// · 范围：…"), pinned to the request, its bind and the scopes offered. Confirming re-reads the current record and
// sends nothing, with a short notice, when any of it changed; the command carries the pinned bind and the confirmed
// scope, never another. A broader rule is made in Settings → 权限. Keys (⏎ S A ⌫ Esc) act on the card that has the
// focus, never the hovered one. Nothing here logs a command, a path or an argument.
import {
  actionTarget, type ApprovalChoices, CHANGED_NOTICE, checkPin, type ConfirmPin, confirmText, type DurableScope, durableChoices, offeredScopes,
  pinOf, type RememberScope,
} from "../../data/approval-confirm";
import type { ApprovalScope } from "../../data/permissions";
import type { AllowScope, ApprovalDecision, ApprovalItem } from "../../data/types";
import type { Store } from "../../store";
import { PREVIEW_CHARS } from "./approvalView";
import { PRESS_GUARD_MS } from "../press-guard";
import { monotonic } from "./clock";

export { actionTarget };

export { offeredScopes };

export type { ApprovalChoices, RememberScope };

export const approvalChoices = durableChoices;

export type ApprovalKey = "enter" | "session" | "always" | "decline" | "escape";

const DECISION: Record<ApprovalScope, ApprovalDecision> = {
  once: "approve_once", session: "approve_session", project: "approve_once", machine: "approve_once", server_readonly: "trust_server_readonly",
};

/** The open confirmation of a durable grant, or none. */
export const confirmation = (s: Store, item: ApprovalItem): ConfirmPin | undefined => s.card<ConfirmPin | undefined>(item.id, "confirm", undefined);
/** Closes the confirmation. Its buttons go with it, so no key state is left on a control that is gone. */
export const closeConfirm = (s: Store, item: ApprovalItem) => s.setCard(item.id, { confirm: undefined, focusKind: "", focused: false });
export const notice = (s: Store, item: ApprovalItem) => s.card<string>(item.id, "notice", "");

const current = (s: Store, id: string) => s.items().find((i): i is ApprovalItem => i.kind === "approval" && i.id === id);

const STALE = new Set(["bind_mismatch", "scope_not_offered", "choice_not_offered", "unknown_request"]);

/** The choice a press sent, for the spinner on that one control: only the pressed one shows it. */
export type Choice = "approve" | "decline" | "cancel" | "confirm" | "feedback";

/**
 * The card is locked from the press until the store retires the request: while the signed decision is in flight,
 * and after the writer took it until its record shows the answer. Every decision control and key is ignored
 * meanwhile, and nothing says "approved" before that record lands.
 */
export const sending = (s: Store, item: ApprovalItem) => s.deciding(item.id) || landing(s, item.id);

/** The writer took a decision whose record has not answered yet, and the window for it has not run out. Time-based: a
 * lock whose timer never ran (another thread was open meanwhile) ends by itself. */
const landing = (s: Store, id: string) => {
  const at = s.card<number>(id, "landedAt", 0);
  return s.card<boolean>(id, "landing", false) && monotonic() - at < timing.landingMs;
};

/** The choice whose press locked the card, while it is locked. */
export const pressed = (s: Store, item: ApprovalItem): Choice | undefined =>
  sending(s, item) ? s.card<Choice | undefined>(item.id, "pressed", undefined) : undefined;

/** How long a decision the writer took may take to show in the record before the card unlocks (tests shorten it). */
export const timing = { landingMs: 10_000 };
/** A request that was re-written, and a confirmation that was just opened, wait this long before a press counts (the
 * person has to have had time to see them); tests shorten it. */
export const dwell = { reviewMs: PRESS_GUARD_MS, confirmMs: PRESS_GUARD_MS };
/** Honest about a second decision: the writer answers `unknown_request` for a request that is already decided, so a
 * retry cannot decide it twice, but whichever signed decision reaches the writer first stands. */
export const NOT_CONFIRMED_NOTICE = "还没有收到确认。先发出的决定可能仍会生效，再次提交以先到的为准";

/** `clearCard` after a send, keeping what the keyboard focus is doing: the native focus stays on the control, so its key state must too. */
function clearKeepFocus(s: Store, id: string): void {
  const keep = { focused: s.card<boolean>(id, "focused", false), focusKind: s.card<string>(id, "focusKind", "") };
  s.clearCard(id);
  if (keep.focusKind) s.setCard(id, keep);
}

/** What the person was shown when they pressed: a press whose request or bind is not the one on the card refuses. */
export type Reviewed = { request: string; bind: string };
const unchanged = (item: ApprovalItem, reviewed?: Reviewed) =>
  !reviewed || (reviewed.request === (item.request ?? "") && reviewed.bind === (item.approvalBind ?? ""));
/** The `expectedBinding` of a decision: the request and bind that were reviewed (else the card's own), when the record has them. */
const expectedOf = (item: ApprovalItem, reviewed?: Reviewed): { expectedBinding: Reviewed } | undefined => {
  const bound = reviewed ?? { request: item.request ?? "", bind: item.approvalBind ?? "" };
  return bound.request && bound.bind ? { expectedBinding: bound } : undefined;
};
const stale = () => Object.assign(new Error("bind_mismatch"), { code: "bind_mismatch" });

/**
 * Runs one signed decision at most once at a time per card. The latch is set before the first await and released
 * only when the result returns, success or failure; a stale request shows the notice once, any other failure its
 * reason, and nothing is sent twice.
 */
async function latched(s: Store, item: ApprovalItem, choice: Choice, run: () => Promise<void>, rethrow = false): Promise<void> {
  // The guard is the store's, shared with the batch: a request the batch is signing is not signed again here.
  // A decision the writer already took is not sent again while its record is awaited, whatever called this.
  if (landing(s, item.id) || !s.claimDecision(item.id)) {
    if (rethrow) throw Object.assign(new Error("当前请求正在处理中，请稍候"), { code: "in_flight" });
    return;
  }
  s.setCard(item.id, { notice: "", pressed: choice });
  try {
    await run();
    land(s, item.id, choice);
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    s.setCard(item.id, {
      confirm: undefined, pressed: undefined, landing: false,
      notice: STALE.has(code ?? "") ? CHANGED_NOTICE : `没能发送：${message ?? code ?? "未知错误"}`,
    });
    if (rethrow) throw error;
  } finally {
    s.releaseDecision(item.id);
  }
}

/** The writer took the decision: the card stays locked on the pressed choice until its record answers, and then
 * becomes the receipt. Only a record that never shows it frees the card again, with a notice. */
function land(s: Store, id: string, choice: Choice): void {
  if (current(s, id)?.state !== "pending") return;
  const at = monotonic();
  s.setCard(id, { pressed: choice, landing: true, landedAt: at });
  setTimeout(() => {
    // Only the lock this press made: a later press has its own timer.
    if (!s.card<boolean>(id, "landing", false) || s.card<number>(id, "landedAt", 0) !== at) return;
    // Unlocked whatever thread is open; the notice only where the request is still shown as waiting.
    s.setCard(id, { landing: false, pressed: undefined, ...(current(s, id)?.state === "pending" && { notice: NOT_CONFIRMED_NOTICE }) });
  }, timing.landingMs);
}

/** Sends the signed decision with the bind it was reviewed against; a request that changed meanwhile sends nothing. */
function send(s: Store, item: ApprovalItem, scope: ApprovalScope, pin?: ConfirmPin, reviewed?: Reviewed, rethrow = false): Promise<void> {
  const expected = pin ?? reviewed ?? { request: item.request ?? "", bind: item.approvalBind ?? "" };
  return latched(s, item, scope === "once" ? "approve" : "confirm", async () => {
    // The card was re-written after the person last saw it: nothing is signed for what they did not review.
    if (!pin && !unchanged(item, reviewed)) throw stale();
    // A durable grant is never sent without the request and bind it was reviewed against.
    if (scope !== "once" && !(expected.request && expected.bind)) throw Object.assign(new Error("bind_mismatch"), { code: "bind_mismatch" });
    await s.approveWith(item.id, DECISION[scope], {
      scope, ...(expected.request && expected.bind && { expectedBinding: { request: expected.request, bind: expected.bind } }),
    });
    clearKeepFocus(s, item.id);
  }, rethrow);
}

export function approveOnce(s: Store, item: ApprovalItem, reviewed?: Reviewed): Promise<void> {
  // A card that names a profile is approved only with it; one whose profile cannot be shown is not approved at all.
  if (item.profile) return approveProfileOnce(s, item, reviewed);
  return send(s, item, "once", undefined, reviewed);
}

/**
 * 批准这一次 on a card that names an execution profile (§8.4): one approval, once, carrying exactly the profile the card shows.
 * A card whose profile this client does not know, or a malformed one, is never approved; the source re-reads the record and
 * signs nothing if its profile, request or bind is not the one reviewed.
 */
export function approveProfileOnce(s: Store, item: ApprovalItem, reviewed?: Reviewed): Promise<void> {
  const profile = item.profile;
  if (profile?.state !== "bound") return Promise.resolve();
  const expected = reviewed ?? { request: item.request ?? "", bind: item.approvalBind ?? "" };
  return latched(s, item, "approve", async () => {
    if (!unchanged(item, reviewed) || !expected.request || !expected.bind) throw stale();
    await s.approveWith(item.id, "approve_once", { scope: "once", expectedBinding: expected, profile: profile.profile });
    clearKeepFocus(s, item.id);
  });
}

/** Same as `approveOnce`, but rethrows send/bind/in-flight failures so multi-step dialogs can surface errors instead of closing. */
export function approveOnceStrict(s: Store, item: ApprovalItem, reviewed?: Reviewed): Promise<void> {
  return send(s, item, "once", undefined, reviewed, true);
}

// Demo fixtures without a signed record retain their original decline action.
export const rejectDecision = (item: ApprovalItem) => item.rejectDecision === undefined ? "decline" : item.rejectDecision;

/** Only native requests that explicitly offer a queued user message can submit feedback. */
const nativeMcpConsent = (item: ApprovalItem) => item.recordTool?.startsWith("mcp:") === true;
export function canDeclineWithFeedback(item: ApprovalItem): boolean {
  return rejectDecision(item) === "decline"
    && (item.declineFeedbackAsMessage === true || (item.type === "tool" && !nativeMcpConsent(item)));
}

export function rejectApproval(s: Store, item: ApprovalItem, reviewed?: Reviewed): Promise<void> {
  return rejectDecision(item) === "decline" ? sendRejection(s, item, "decline", reviewed) : Promise.resolve();
}

export function stopApprovalTurn(s: Store, item: ApprovalItem, reviewed?: Reviewed): Promise<void> {
  return item.canStopTurn ? sendRejection(s, item, "cancel", reviewed) : Promise.resolve();
}

function sendRejection(s: Store, item: ApprovalItem, decision: "decline" | "cancel", reviewed?: Reviewed): Promise<void> {
  return latched(s, item, decision, async () => {
    if (!unchanged(item, reviewed)) throw stale();
    // The source refuses a decision for a request that is not the one reviewed, for a decline as for an approval.
    await s.approveWith(item.id, decision, expectedOf(item, reviewed));
    clearKeepFocus(s, item.id);
  });
}

/** Sends feedback as part of a supported one-time decline. */
export function rejectWithFeedback(s: Store, item: ApprovalItem, text: string, reviewed?: Reviewed): Promise<void> {
  const feedback = text.trim();
  if (!feedback || !canDeclineWithFeedback(item)) return Promise.resolve();
  return latched(s, item, "feedback", async () => {
    if (!unchanged(item, reviewed)) throw stale();
    await s.approveWith(item.id, "decline", { feedback, ...expectedOf(item, reviewed) });
    clearKeepFocus(s, item.id);
  });
}

/** The request is re-written (new bind or scopes) or resolved while a confirmation is open: cancel it, say so, send nothing. */
export function dropStalePin(s: Store, item: ApprovalItem): void {
  const open = confirmation(s, item);
  if (open && item.state === "pending" && !checkPin(open, item).ok) s.setCard(item.id, { confirm: undefined, notice: CHANGED_NOTICE });
}

/** Opens (or closes) the confirmation of a durable grant. It never sends. */
function open(s: Store, item: ApprovalItem, scope: DurableScope): void {
  const open = confirmation(s, item);
  // The dropdown is done with whichever way the confirmation was asked for (an item, or the keys S and A).
  if (open?.scope === scope) { closeConfirm(s, item); s.setCard(item.id, { menu: false }); }
  else s.setCard(item.id, { confirm: pinOf(item, scope), notice: "", confirmAt: monotonic(), menu: false });
}

/** The session item (and the key S): asks to confirm; sends nothing. */
export function allowSession(s: Store, item: ApprovalItem): void {
  if (approvalChoices(item).session) open(s, item, "session");
}

/** The key A: asks to confirm the narrower offered remembered scope; sends nothing. */
export function allowAlways(s: Store, item: ApprovalItem): void {
  const first = approvalChoices(item).remember[0];
  if (first) open(s, item, first);
}

/** Trust the server's read-only tools: asks to confirm; sends nothing. */
export function allowServerReadonly(s: Store, item: ApprovalItem): void {
  if (approvalChoices(item).serverReadonly && confirmText(item, "server_readonly")) open(s, item, "server_readonly");
}

/**
 * The scopes under the card's one dropdown (本会话都允许 ⌄): every scope the signed request offers and the card can state
 * exactly, wider ones after narrower ones, and only those. Nothing here is added to what the request lists: a scope it
 * does not offer is not an item, and a card with none has no dropdown.
 */
export function allowMenu(item: ApprovalItem): AllowScope[] {
  const choices = approvalChoices(item);
  return [
    ...(choices.session ? ["session" as const] : []),
    ...choices.remember,
    ...(choices.serverReadonly && confirmText(item, "server_readonly") ? ["server_readonly" as const] : []),
  ];
}

/** An item of the dropdown: asks to confirm exactly that scope; sends nothing. */
export function allowScope(s: Store, item: ApprovalItem, scope: AllowScope): void {
  if (!allowMenu(item).includes(scope)) return;
  if (scope === "session") allowSession(s, item);
  else if (scope === "server_readonly") allowServerReadonly(s, item);
  else open(s, item, scope);
}

/** Chooses another scope in the open confirmation, pinned to the request as it is now. */
export function chooseScope(s: Store, item: ApprovalItem, scope: RememberScope): void {
  const pin = confirmation(s, item);
  if (!pin || sending(s, item)) return;
  // A changed offer cancels the confirmation with a notice instead of being re-pinned silently.
  if (!checkPin(pin, current(s, pin.item)).ok) s.setCard(item.id, { confirm: undefined, notice: CHANGED_NOTICE });
  else if (approvalChoices(item).remember.includes(scope)) s.setCard(item.id, { confirm: pinOf(item, scope), notice: "", confirmAt: monotonic() });
}

/**
 * 确认: re-reads the current record; when the request, its bind, the offered scopes or the confirmed scope changed
 * (or it is no longer pending) the confirmation is cancelled with a notice and nothing is sent.
 */
export async function confirmGrant(s: Store, item: ApprovalItem): Promise<void> {
  const pin = confirmation(s, item);
  if (!pin || sending(s, item)) return;
  const now = current(s, pin.item);
  if (!checkPin(pin, now).ok) {
    s.setCard(item.id, { confirm: undefined, notice: CHANGED_NOTICE });
    return;
  }
  // A confirmation that has just opened is not confirmed by the press that may have opened it (a double ⏎ or tap).
  if (monotonic() - s.card<number>(item.id, "confirmAt", 0) < dwell.confirmMs) {
    s.setCard(item.id, { notice: LOOK_FIRST_NOTICE });
    return;
  }
  // A durable grant is never confirmed on a text that is cut: the person has to expand the whole action first.
  if (confirmNeedsExpand(s, now!)) {
    s.setCard(item.id, { notice: EXPAND_FIRST_NOTICE });
    return;
  }
  await send(s, now!, pin.scope, pin);
}

export const LOOK_FIRST_NOTICE = "请先看一下要记住的内容";
export const EXPAND_FIRST_NOTICE = "完整内容较长，请先展开再确认";

/** The open confirmation shows only the start of a long exact action: 确认 (and its key) wait for 展开. */
export function confirmNeedsExpand(s: Store, item: ApprovalItem): boolean {
  const pin = confirmation(s, item);
  const text = pin ? confirmText(item, pin.scope) ?? "" : "";
  return text.length > PREVIEW_CHARS && !s.card<boolean>(item.id, "expanded", false);
}

/** ⌫ / Esc decline on the focused card; while a confirmation is open Esc closes it.
 * Single-key shortcuts for always-allow (`S`/`A`) are intentionally disabled (P1 #3). */
export function approvalKey(s: Store, item: ApprovalItem, key: ApprovalKey, reviewed?: Reviewed): boolean {
  if (s.approvalReadOnly() || s.chatSettingsOpen() || s.findOpen() || item.state !== "pending" || sending(s, item)) return false;
  if (confirmation(s, item)) {
    if (key !== "escape") return false;
    closeConfirm(s, item);
    return true;
  }
  switch (key) {
    case "enter":
    case "session":
    case "always":
      return false;
    case "decline":
    case "escape":
      if (rejectDecision(item) !== "decline") return false;
      void rejectApproval(s, item, reviewed);
      return true;
  }
}
