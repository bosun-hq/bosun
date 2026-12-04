// What a decided approval says as a receipt row, and the small rules around the card (no UI), on the real store and the
// fake source: "你批准了 {tool}", "…（本会话）", "…（始终 · 此项目）", "你拒绝了 {tool}", "{tool} 的请求已取消", the arrival
// announcement and a held key's auto-repeat. `nsh test ApprovalReceipt.test.ts`.
import { expect, test } from "nsh/test";
import { FakeDataSource } from "./testing/fixtures/fake";
import { createStore, type Store } from "./src/store";
import type { ApprovalItem } from "./src/data/types";
import { approvalAlerts, noteArrival } from "./src/ui/cards/approvalQueue";
import { approvalReceipt, approvalResult, askedSummary, knownDevice, layoutClamps, receiptSentence } from "./src/ui/cards/approvalView";
import { heldKeyGuard } from "./src/ui/cards/heldKey";

const OWN = "dev_me";
/** The source of this client: its device id is `terminalClientId` and it names that device 这台 Mac (as the live source does).
 * `decider` is who the record says decided what this client then sends. */
class Source extends FakeDataSource {
  readonly terminalClientId = OWN;
  decider: string | undefined = OWN;
  override deviceLabel(device: string): string | undefined { return device === OWN ? "这台 Mac" : undefined; }
  override async approve(...args: Parameters<FakeDataSource["approve"]>) {
    await super.approve(...args);
    const inner = this as unknown as { writable(id: string): unknown; items(t: unknown): ApprovalItem[]; replace(t: unknown, item: ApprovalItem): void };
    const thread = inner.writable(args[0]);
    const decided = inner.items(thread).find((i) => i.id === args[1]);
    if (decided?.decision) inner.replace(thread, { ...decided, decision: { ...decided.decision, by: this.decider as string } });
  }
}

const open = async (decider: string | undefined = OWN) => {
  const source = new Source({ connectDelayMs: 0 });
  source.decider = decider;
  const store = createStore(source);
  await store.load();
  await store.select("t-pay");
  return store;
};
const item = (patch: Partial<ApprovalItem>): ApprovalItem => ({
  kind: "approval", id: "a1", who: "Claude Code · Mac mini", cwd: ".", command: "git log --oneline", reason: "", state: "approved", ...patch,
}) as ApprovalItem;
/** This client decides the first waiting request with a machine rule, as `decider` is recorded to have decided it. */
const decideWithRule = async (store: Store, scope: "machine" | "session") => {
  const waiting = store.decidableApprovals()[0]!;
  await store.approveWith(waiting.id, scope === "session" ? "approve_session" : "approve_once", { scope });
  return store.items().find((i): i is ApprovalItem => i.kind === "approval" && i.id === waiting.id)!;
};

test("once, session and remembered approvals read differently", async () => {
  const store = await open();
  const once = approvalReceipt(store, item({ type: "command", decision: { by: OWN, decision: "approve_once" } }));
  expect(once).toMatchObject({ tone: "allowed", lead: "你批准了", chip: "运行 git log --oneline", trail: "" });
  // The signed record's own scope.
  const session = approvalReceipt(store, item({ decision: { by: OWN, decision: "approve_session" } }));
  expect(session.trail).toBe("（本会话）");
  const server = approvalReceipt(store, item({ decision: { by: OWN, decision: "trust_server_readonly" },
    tool: { server: "berth", name: "list_logs", scopeNote: "", writes: false, args: [] }, type: "tool" }));
  expect(server.trail).toBe("（始终 · berth 的只读工具）");
  // A machine rule is not in the record: this client's own note, and only when this device decided it.
  const decided = await decideWithRule(store, "machine");
  expect(approvalReceipt(store, decided)).toMatchObject({ lead: "你批准了", trail: "（始终 · 这台机器）" });
  expect(new Set([once.trail, session.trail, approvalReceipt(store, decided).trail]).size).toBe(3);
});

test("another device decided first, or nobody is named: this client's own scope note is not claimed", async () => {
  // The same request this client sent a machine rule for, but the record says another device decided it.
  const other = await open("dev_other");
  const receipt = approvalReceipt(other, await decideWithRule(other, "machine"));
  expect(receipt.trail).toBe("");
  // Not its own, and not named by its source: the client cannot vouch for it, so no 你.
  expect(receipt.lead).toBe("已批准");
  // A decider that is another device's id is still shown as "another device" in the details, never as this one.
  expect(approvalResult(other, item({ decision: { by: "dev_other", decision: "approve_once" } }))).toBe("由另一台设备批准");
  // A record that names no decider at all: nobody's, so no note and no "by".
  const store = await open();
  const nobody = item({ state: "approved" });
  expect(approvalReceipt(store, nobody)).toMatchObject({ lead: "已批准", trail: "" });
});

test("an imported record, a machine, a look-alike name and an `unknown` decision are neutral and name no device", async () => {
  const store = await open();
  const machine = store.machines()[0]!;
  expect(machine.name).toBeTruthy();
  const imported = item({ decision: { by: "t3", decision: "unknown" } });
  expect(approvalReceipt(store, imported)).toMatchObject({ tone: "allowed", lead: "已批准", trail: "" });
  expect(approvalReceipt(store, item({ state: "declined", decision: { by: "t3", decision: "unknown" } }))).toMatchObject({ tone: "denied", lead: "已拒绝" });
  expect(approvalResult(store, imported)).toBe("未记录由哪台设备决定");
  // A machine id (or its name) is not a device: not 你, and the details never say the machine decided.
  for (const by of [machine.id, machine.name, "这台 Mac", "dev_me_but_not"]) {
    expect(approvalReceipt(store, item({ decision: { by, decision: "approve_once" } }))).toMatchObject({ lead: "已批准", trail: "" });
    expect(knownDevice(store, by)).toBe(false);
  }
  expect(approvalResult(store, item({ decision: { by: machine.id, decision: "approve_once" } }))).toBe("未记录由哪台设备决定");
  // This device's own id, with a decision it can sign, is the only 你; with `unknown` it is not claimed or named as having decided.
  expect(knownDevice(store, OWN)).toBe(true);
  expect(approvalReceipt(store, item({ decision: { by: OWN, decision: "approve_once" } })).lead).toBe("你批准了");
  expect(approvalReceipt(store, item({ decision: { by: OWN, decision: "unknown" } })).lead).toBe("已批准");
  expect(approvalResult(store, item({ decision: { by: OWN, decision: "unknown" } }))).toBe("未记录由哪台设备决定");
});

test("without a device id the label 这台 Mac does not make a decider this device: only what the source names does", async () => {
  class NoId extends FakeDataSource {
    override deviceLabel(device: string): string | undefined { return device === "known" ? "这台 Mac" : undefined; }
  }
  const store = createStore(new NoId({ connectDelayMs: 0 }));
  await store.load();
  expect(store.terminalClientId).toBeUndefined();
  expect(knownDevice(store, "known")).toBe(true);
  expect(knownDevice(store, "这台 Mac")).toBe(false);
  expect(approvalReceipt(store, item({ decision: { by: "这台 Mac", decision: "approve_once" } })).lead).toBe("已批准");
});

test("the accessible name says how much of a long command it leaves out", () => {
  const long = `bun test ${"x".repeat(100)}`;
  expect(askedSummary(item({ type: "command", command: long }))).toMatch(/^运行 bun test x+…（还有 \d+ 个字符未显示）$/);
  expect(askedSummary(item({ type: "command", command: "git status" }))).toBe("运行 git status");
});

test("the details say what each signed decision was: 批准, 拒绝, and 取消 for a cancelled record", async () => {
  const store = await open();
  expect(approvalResult(store, item({ decision: { by: OWN, decision: "approve_once" } }))).toBe("由这台 Mac批准");
  expect(approvalResult(store, item({ state: "declined", decision: { by: OWN, decision: "decline" } }))).toBe("由这台 Mac拒绝");
  expect(approvalResult(store, item({ state: "cancelled", decision: { by: OWN, decision: "cancel" } }))).toBe("由这台 Mac取消");
});

test("a denial, a policy answer and a cancelled request each have their own sentence and tone", async () => {
  const store = await open();
  expect(approvalReceipt(store, item({ state: "declined", decision: { by: OWN, decision: "decline" } })))
    .toMatchObject({ tone: "denied", lead: "你拒绝了" });
  expect(approvalReceipt(store, item({ state: "declined", decision: { by: "policy", decision: "decline" } })))
    .toMatchObject({ tone: "denied", lead: "策略拒绝了" });
  expect(approvalReceipt(store, item({ decision: { by: "policy", decision: "approve_once" } })))
    .toMatchObject({ tone: "allowed", lead: "策略批准了" });
  // Cancelled by an answer, and withdrawn by the runtime with no one answering.
  const cancelled = approvalReceipt(store, item({ state: "cancelled", decision: { by: OWN, decision: "cancel" } }));
  expect(cancelled).toMatchObject({ tone: "cancelled", lead: "", trail: "的请求已取消" });
  const withdrawn = approvalReceipt(store, item({ state: "cancelled", cancellation: "发起审批的运行已结束，请求已撤回" }));
  expect(withdrawn).toMatchObject({ tone: "withdrawn", lead: "", trail: "的请求已取消" });
  expect(receiptSentence(withdrawn)).toBe("运行 git log --oneline 的请求已取消");
  expect(receiptSentence(cancelled)).not.toContain("你");
});

test("the receipt shows the time only when the record carries one", async () => {
  const store = await open();
  expect(approvalReceipt(store, item({})).at).toBe("");
  expect(approvalReceipt(store, item({ decision: { by: OWN, decision: "approve_once", at: new Date(2026, 0, 5, 9, 7).getTime() } })).at).toBe("09:07");
});

test("a command is clamped only when the layout drew less of it than there is", () => {
  const lines = (...texts: string[]) => texts.map((text) => ({ text }));
  const text = "echo one\necho two\necho three";
  // Everything fit in three lines: the line breaks are not drawn characters.
  expect(layoutClamps(lines("echo one", "echo two", "echo three"), text, 3)).toBe(false);
  expect(layoutClamps(lines("echo one\n", "echo two\n", "echo three"), text, 3)).toBe(false);
  // Soft wraps drop a space each; still all of it.
  expect(layoutClamps(lines("bun test packages/protocol", "--timeout 30000 --bail"), "bun test packages/protocol --timeout 30000 --bail", 3)).toBe(false);
  // The host drew three lines of a longer text (it reports the lines it drew): clamped.
  const long = "bun run build --filter=@bosun/protocol --filter=@bosun/relay --force\nbun test packages/protocol --timeout 30000 --bail --coverage\nbun run typecheck --noEmit --pretty false";
  expect(layoutClamps(lines("bun run build --filter=@bosun/protocol", "--filter=@bosun/relay --force", "bun test packages/protocol --timeout…"), long, 3)).toBe(true);
  // More lines than the clamp (a layout that reports them all): clamped.
  expect(layoutClamps(lines("a", "b", "c", "d"), "a b c d", 3)).toBe(true);
});

test("a held key's auto-repeat does not press a control; a fresh press does; the guard lets go by itself", () => {
  let clock = 1000;
  const guard = heldKeyGuard(() => clock);
  expect(guard.allows()).toBe(true);
  guard.down({ repeat: false });
  expect(guard.allows()).toBe(true);
  guard.down({ repeat: true });
  expect(guard.allows()).toBe(false);
  clock += 30;
  guard.down({ repeat: true });
  expect(guard.allows()).toBe(false);
  guard.up();
  expect(guard.allows()).toBe(true);
  // A new key press after an auto-repeat is fresh even when the release was missed.
  guard.down({ repeat: true });
  guard.down({ repeat: false });
  expect(guard.allows()).toBe(true);
  // A key-up that never came (the window lost the focus): after a quiet moment a click is never ignored.
  guard.down({ repeat: true });
  expect(guard.allows()).toBe(false);
  clock += 500;
  expect(guard.allows()).toBe(true);
});

test("arrivals are announced once, together when they come together, and never again for the same request", async () => {
  const said: string[] = [];
  const original = approvalAlerts.announce;
  approvalAlerts.announce = (message) => { said.push(message); };
  try {
    const mine = {} as Store;
    expect(noteArrival(mine, "a1", "运行 git status")).toBe(true);
    await Promise.resolve();
    expect(said).toEqual(["需要你批准：运行 git status"]);
    expect(noteArrival(mine, "a1", "运行 git status")).toBe(false);
    expect(noteArrival(mine, "a2", "编辑 math.ts")).toBe(true);
    expect(noteArrival(mine, "a3", "读取 README.md")).toBe(true);
    await Promise.resolve();
    expect(said).toEqual(["需要你批准：运行 git status", "2 个审批在等你"]);
    // Another store (another window) has its own list.
    expect(noteArrival({} as Store, "a1", "运行 git status")).toBe(true);
  } finally {
    approvalAlerts.announce = original;
  }
});
