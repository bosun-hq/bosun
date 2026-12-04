// What a press on an approval can and cannot do, at the store (no UI): a press only ever sends the client-signed decision
// through `store.approveWith`; a request re-written after the person saw it is refused; the lock after a press ends by
// itself (also when another thread is open); showing a waiting request never sends anything.
//   nsh test ApprovalSafety.test.ts
import { expect, test } from "nsh/test";
import { FakeDataSource } from "./testing/fixtures/fake";
import { createStore, type Store } from "./src/store";
import type { ApprovalItem } from "./src/data/types";
import { forgetGuards } from "./src/ui/decisionGuard";
import { approvalKey, approveOnce, closeConfirm, confirmation, dwell, NOT_CONFIRMED_NOTICE, pressed, rejectApproval, rejectWithFeedback, sending, timing } from "./src/ui/cards/approvalChoices";
import { reviewedFrame } from "./src/ui/cards/reviewedFrame";
import { CHANGED_NOTICE } from "./src/data/approval-confirm";

/** The decisions that reached the source; `hold` takes them without the record changing (the writer took it, the record has not caught up). */
class Source extends FakeDataSource {
  sent: string[] = [];
  /** The request and bind each decision was bound to: "item:bind" (a decision with no expected binding is "item:-"). */
  bound: string[] = [];
  hold = false;
  /** The writer re-writes a pending request: another bind. */
  rewrite(item: string, patch: Partial<ApprovalItem>) {
    const inner = this as unknown as { writable(id: string): unknown; items(t: unknown): ApprovalItem[]; replace(t: unknown, item: ApprovalItem): void };
    const thread = inner.writable("t-pay");
    const current = inner.items(thread).find((i) => i.id === item);
    if (current) inner.replace(thread, { ...current, ...patch });
  }
  override async approve(...args: Parameters<FakeDataSource["approve"]>) {
    this.sent.push(`${args[1]}:${args[2]}:${args[3]?.scope ?? "-"}`);
    this.bound.push(`${args[1]}:${args[3]?.expectedBinding?.bind ?? "-"}`);
    if (this.hold) return;
    return super.approve(...args);
  }
}

const until = async (cond: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const start = async (thread = "t-pay") => {
  const source = new Source({ connectDelayMs: 0 });
  const store = createStore(source);
  await store.load();
  await store.select(thread);
  await until(() => store.decidableApprovals().length > 0);
  return { source, store };
};
const first = (store: Store): ApprovalItem => store.decidableApprovals()[0]!;
const notice = (store: Store, id: string) => store.card<string>(id, "notice", "");

test("a press sends the signed decision through the store call, once, with scope once", async () => {
  const { source, store } = await start();
  const item = first(store);
  await approveOnce(store, item);
  expect(source.sent).toEqual([`${item.id}:approve_once:once`]);
});

test("a bare ⏎ never sends 批准一次; ⌫ reaches the same store call with the decline decision", async () => {
  const { source, store } = await start();
  const item = first(store);
  expect(approvalKey(store, item, "enter")).toBe(false);
  expect(source.sent).toEqual([]);
  expect(approvalKey(store, item, "decline")).toBe(true);
  await until(() => source.sent.length === 1);
  expect(source.sent).toEqual([`${item.id}:decline:-`]);
});

test("a request re-written after the person saw it is refused: nothing is signed, the card says it changed", async () => {
  const { source, store } = await start();
  const item = first(store);
  await approveOnce(store, item, { request: "apr_old", bind: "bind_old" });
  expect(source.sent).toEqual([]);
  expect(notice(store, item.id)).toBe(CHANGED_NOTICE);
  expect(sending(store, item)).toBe(false);
  // What they saw is what is signed: the current request and bind go through.
  await approveOnce(store, item, { request: item.request ?? "", bind: item.approvalBind ?? "" });
  expect(source.sent).toEqual([`${item.id}:approve_once:once`]);
});

test("a decision the record does not answer locks the card, then unlocks it with an honest notice", async () => {
  const { source, store } = await start();
  const old = timing.landingMs;
  timing.landingMs = 60;
  try {
    source.hold = true;
    const item = first(store);
    await approveOnce(store, item);
    expect(sending(store, item)).toBe(true);
    expect(pressed(store, item)).toBe("approve");
    // Locked: a second press and the keys send nothing.
    await approveOnce(store, item);
    approvalKey(store, item, "decline");
    expect(source.sent).toHaveLength(1);
    await until(() => !sending(store, item) && notice(store, item.id) !== "");
    expect(notice(store, item.id)).toBe(NOT_CONFIRMED_NOTICE);
    expect(notice(store, item.id)).toContain("先发出的决定可能仍会生效");
  } finally {
    timing.landingMs = old;
  }
});

test("the lock ends by itself when another thread was open meanwhile", async () => {
  const { source, store } = await start();
  const old = timing.landingMs;
  timing.landingMs = 60;
  try {
    source.hold = true;
    const item = first(store);
    await approveOnce(store, item);
    expect(sending(store, item)).toBe(true);
    await store.select("t-deploy");
    await new Promise((resolve) => setTimeout(resolve, 120));
    await store.select("t-pay");
    await until(() => store.decidableApprovals().some((i) => i.id === item.id));
    expect(sending(store, item)).toBe(false);
    expect(store.card<boolean>(item.id, "landing", false)).toBe(false);
    expect(source.sent).toHaveLength(1);
  } finally {
    timing.landingMs = old;
  }
});

test("a send keeps what the keyboard focus is doing instead of leaving dead key state", async () => {
  const { store } = await start();
  const item = first(store);
  store.setCard(item.id, { focused: true, focusKind: "approve", menu: true });
  await approveOnce(store, item);
  expect(store.card<boolean>(item.id, "focused", false)).toBe(true);
  expect(store.card<string>(item.id, "focusKind", "")).toBe("approve");
  expect(store.card<boolean>(item.id, "menu", false)).toBe(false);
});

// The iPhone card (ui/mobile/cards/ApprovalCard.tsx) sends through the same latched calls as the desktop card: its 批准一次 of a
// subagent's approval and its decline with words used to bypass them.
test("a double tap signs once, and a failure shows its reason and unlocks, for both the approval and the words", async () => {
  const { source, store } = await start();
  const item = first(store);
  let fail = true;
  const original = source.approve.bind(source);
  source.approve = async (...args) => {
    source.sent.push(`${args[1]}:${args[2]}:${args[3]?.scope ?? "-"}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (fail) throw Object.assign(new Error("boom"), { code: "internal_error" });
    return original(...args);
  };
  await Promise.all([approveOnce(store, item), approveOnce(store, item)]);
  expect(source.sent).toHaveLength(1);
  expect(notice(store, item.id)).toBe("没能发送：boom");
  expect(sending(store, item)).toBe(false);
  // Unlocked: the words go through the same path and the same unlock.
  await rejectWithFeedback(store, item, "先部署到 staging");
  expect(source.sent).toHaveLength(2);
  expect(notice(store, item.id)).toBe("没能发送：boom");
  expect(sending(store, item)).toBe(false);
});

test("what a press signs is what the person had time to see: a request re-written a moment before is refused, on every decision path", async () => {
  const { source, store } = await start();
  const old = dwell.reviewMs;
  dwell.reviewMs = 40;
  try {
    const item = first(store);
    const frame = reviewedFrame(() => first(store));
    const before = frame.get();
    source.rewrite(item.id, { approvalBind: "bind_rewritten", request: item.request ?? "apr_x" });
    await until(() => frame.settling());
    const rewritten = first(store);
    expect(rewritten.approvalBind).toBe("bind_rewritten");
    // Within the dwell the card still holds what was seen: approve, decline and decline with words all refuse.
    await approveOnce(store, rewritten, frame.get());
    expect(notice(store, item.id)).toBe(CHANGED_NOTICE);
    await rejectApproval(store, rewritten, frame.get());
    await rejectWithFeedback(store, rewritten, "先部署到 staging", frame.get());
    expect(approvalKey(store, rewritten, "decline", frame.get())).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(source.sent).toEqual([]);
    expect(frame.get()).toEqual(before);
    // After the dwell the new request counts as seen and is what is signed.
    await until(() => !frame.settling());
    expect(frame.get().bind).toBe("bind_rewritten");
    await approveOnce(store, first(store), frame.get());
    expect(source.sent).toEqual([`${item.id}:approve_once:once`]);
  } finally {
    dwell.reviewMs = old;
  }
});

test("the unlock timer of an earlier press does not end the lock of a later one", async () => {
  const { source, store } = await start();
  const old = timing.landingMs;
  timing.landingMs = 120;
  try {
    source.hold = true;
    const item = first(store);
    await approveOnce(store, item);
    expect(sending(store, item)).toBe(true);
    // Unlocked by hand and pressed again 70 ms in: the first press's timer (at 120 ms) must not end this lock (to 190 ms).
    await new Promise((resolve) => setTimeout(resolve, 70));
    store.setCard(item.id, { landing: false });
    await approveOnce(store, item);
    expect(source.sent).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(sending(store, item)).toBe(true);
    await until(() => !sending(store, item), 1_000);
  } finally {
    timing.landingMs = old;
  }
});

test("closing a confirmation leaves no key state on the buttons that went with it", async () => {
  const { store } = await start();
  const item = first(store);
  store.setCard(item.id, { focusKind: "cancel", focused: false, confirm: { request: "r", bind: "b" } });
  closeConfirm(store, item);
  expect(store.card<string>(item.id, "focusKind", "x")).toBe("");
  expect(store.card<boolean>(item.id, "focused", true)).toBe(false);
});

test("declines carry the reviewed request and bind as their expected binding, like an approval", async () => {
  for (const words of [false, true]) {
    const { source, store } = await start();
    const item0 = first(store);
    source.rewrite(item0.id, { request: "apr_p", approvalBind: "bind_p" });
    await until(() => first(store).approvalBind === "bind_p");
    const item = first(store);
    const reviewed = { request: "apr_p", bind: "bind_p" };
    if (words) await rejectWithFeedback(store, item, "先部署到 staging", reviewed);
    else await rejectApproval(store, item, reviewed);
    expect(source.bound).toEqual([`${item.id}:bind_p`]);
  }
});

test("a card that has just appeared holds its controls for the dwell, with the reason", async () => {
  forgetGuards();
  const { store } = await start();
  const old = dwell.reviewMs;
  dwell.reviewMs = 30;
  try {
    const frame = reviewedFrame(() => first(store));
    expect(frame.settling()).toBe(true);
    expect(frame.cue()).toBe("请先看一下");
    await until(() => !frame.settling());
    expect(frame.cue()).toBe("");
  } finally {
    dwell.reviewMs = old;
  }
});

test("S and A single-key shortcuts are disabled for always-allow scopes (P1 #3)", async () => {
  const { source, store } = await start();
  const id = first(store).id;
  // Even when a request offers session and project scopes, single keys S/A must NEVER trigger always-allow.
  source.rewrite(id, {
    request: "apr_menu", approvalBind: "bind_menu", type: "command", command: "bun test", target: { kind: "command", command: "bun test" },
    offeredScopes: ["once", "session", "project"] as never,
  });
  await until(() => first(store).approvalBind === "bind_menu");
  store.setCard(id, { menu: true });
  expect(approvalKey(store, first(store), "session")).toBe(false);
  expect(confirmation(store, first(store))).toBeUndefined();
  expect(approvalKey(store, first(store), "always")).toBe(false);
  expect(confirmation(store, first(store))).toBeUndefined();
  expect(source.sent).toEqual([]);
});
