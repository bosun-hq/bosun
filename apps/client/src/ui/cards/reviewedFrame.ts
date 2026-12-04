// What a person has had time to see of an approval. A card that has just appeared (opened by 显示, the next in a queue
// after a decision, a re-ordered list) and a request (or its bind) that is re-written both start a dwell: for dwell.reviewMs
// the card holds the request and bind it was last seen with as the reviewed ones and its decision controls are off (dimmed,
// disabled for assistive technology; no line says why: a line that comes and goes under the buttons would itself move them,
// the list being bottom-aligned, at the very moment they come back). A press in that window refuses (nothing is signed), and
// a key that lands on a control the moment it appears finds it off. Only after the dwell does the request count as seen. Used by the desktop card, the subagent row and
// the iPhone card and row.
// The same frame holds the card's press protection (../decisionGuard.ts, ../press-guard.ts): the buttons are also off while
// the card has just moved (a layout shift, a scroll), and a press decides only when its press-down was on that button of this
// request.
import { cleanup, effect, signal } from "nsh";
import type { ApprovalItem } from "../../data/types";
import { decisionGuard } from "../decisionGuard";
import { dwell, type Reviewed } from "./approvalChoices";

export const LOOK_FIRST = "请先看一下";
export const CHANGED_JUST_NOW = "请求刚刚变化，请重新查看";

/** The request a card's buttons are for: its id, request and bind. */
export const approvalGuardKey = (item: ApprovalItem): string => `${item.id}|${item.request ?? ""}|${item.approvalBind ?? ""}`;

export function reviewedFrame(item: () => ApprovalItem) {
  const guard = decisionGuard({ key: () => approvalGuardKey(item()), delayMs: () => dwell.reviewMs });
  const read = (): Reviewed => ({ request: item().request ?? "", bind: item().approvalBind ?? "" });
  let seen = read();
  let latest = seen;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The card's first delay belongs to the guard (which a re-created card takes over from its predecessor); only a re-written request is this frame's.
  const reason = signal<"" | "changed">("");
  const settle = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      seen = latest;
      reason.set("");
    }, dwell.reviewMs);
  };
  effect(() => {
    const now = read();
    if (now.request === latest.request && now.bind === latest.bind) return;
    latest = now;
    reason.set("changed");
    settle();
  });
  cleanup(() => clearTimeout(timer));
  return {
    get: () => seen,
    /** The decision controls are off: just appeared, re-written, or moved. */
    settling: () => reason() !== "" || guard.locked(),
    /** The handlers of one decision button (../decisionGuard.ts). */
    press: guard.press,
    rowRef: guard.rowRef,
    onLayout: guard.onLayout,
    rearm: guard.rearm,
    /** Why the buttons are off, in words (for tests; never drawn). */
    cue: () => reason() === "changed" ? CHANGED_JUST_NOW : guard.reason() === "mount" ? LOOK_FIRST : "",
  };
}
