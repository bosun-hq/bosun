// The rules every thread composer shares (apps/client/src/threadPicker.ts, nsh-free): what the model sheet offers, selects and refuses,
// the next-turn rule, the runtime change's confirmation, and why a change is not possible. apps/client is ignored by `bun test`,
// so these root tests are what CI runs for the logic; the sheet that draws it is covered by apps/client/MobileComposer.test.tsx.
import { expect, test } from "bun:test";
import type { RuntimeSummary } from "@bosun/identity";
import type { Machine } from "../../apps/client/src/data/types";
import {
  CHANGE_FAILED, confirmationValid, decideSelection, levelOne, levelTwo, newThreadPicker, nextTurnPrefix, offlineReason, pickerLabel,
  pickerParts, runtimeShort, runtimeSwitchGate, SWITCH_BUSY_REASON, SWITCH_PENDING_REASON, switchCopy, threadPicker, withEffort, withFast, type ThreadPickerInput,
} from "../../apps/client/src/threadPicker";
import { chooseModel, mediumEffort, runtimeCatalogs, type ModelChoice, type ModelOption } from "../../apps/client/src/models";

const efforts = ["low", "medium", "high", "xhigh"];
const runtime = (id: RuntimeSummary["id"], models: NonNullable<RuntimeSummary["models"]>, healthy = true): RuntimeSummary =>
  ({ id, version: "1", login: "logged_in", accountCount: 1, healthy, limits: [], models });
const claude = runtime("claude", [
  { id: "opus", label: "Opus 5.5", efforts, defaultEffort: "medium" },
  { id: "sonnet", label: "Sonnet 5.5", efforts: ["low", "medium"], defaultEffort: "medium" },
  { id: "plain", label: "Plain" },
]);
const codex = runtime("codex", [
  { id: "sol", label: "GPT-6.2 Sol", efforts, defaultEffort: "high", fast: true },
  { id: "astra", label: "GPT-6.2 Astra", efforts, defaultEffort: "high", fast: true },
]);
const mac = (over: Partial<Machine> = {}) =>
  ({ id: "m1", name: "Mac mini", online: true, lastSeen: "", runtimes: [claude, codex], ...over }) as Machine;

const input = (over: Partial<ThreadPickerInput> = {}): ThreadPickerInput => ({
  machine: mac(), location: { runtime: "Claude Code", model: "opus" }, settings: {}, running: false, canChange: true, canSwitchRuntime: true, ...over,
});

test("a thread's catalogs, current choice and default effort come from its machine's inventory", () => {
  const p = threadPicker(input({ canSwitchRuntime: false }));
  expect(p.catalogs.map((c) => c.runtime)).toEqual(["Claude Code", "Codex"]);
  expect(p.catalogs.find((c) => c.runtime === "Codex")?.disabled).toBe(true);
  // The model lists efforts and the thread has none acknowledged: the model's own default.
  expect(p.current).toEqual({ runtime: "Claude Code", model: "opus", effort: "medium" });
  expect(p.interactive).toBe(true);
  expect(p.runtimeSwitch).toBe(false);
  expect(p.confirmsRuntime).toBe(true);
});

test("the runtime segment is offered only when the source can switch and the machine has another usable runtime", () => {
  expect(threadPicker(input()).runtimeSwitch).toBe(true);
  expect(threadPicker(input({ canSwitchRuntime: false })).runtimeSwitch).toBe(false);
  expect(threadPicker(input({ canSwitchRuntime: undefined })).runtimeSwitch).toBe(false);
  // Only one runtime installed: nothing to switch to.
  expect(threadPicker(input({ machine: mac({ runtimes: [claude] }) })).runtimeSwitch).toBe(false);
  // The other runtime failed its probe: not a target (it stays out of the switch).
  expect(threadPicker(input({ machine: mac({ runtimes: [claude, { ...codex, healthy: false }] }) })).runtimeSwitch).toBe(false);
  // The thread cannot change settings at all.
  expect(threadPicker(input({ canChange: false })).runtimeSwitch).toBe(false);
});

test("an offline machine blocks the change with one sentence that names it, and says messages still go", () => {
  const p = threadPicker(input({ machine: mac({ online: false }) }));
  expect(p.reason).toBe("Mac mini 离线，上线后才能换模型。消息会在它上线后送达。");
  expect(p.reason).toBe(offlineReason("Mac mini"));
  expect(p.interactive).toBe(false);
  expect(p.runtimeSwitch).toBe(false);
  // Presence not known yet (the relay is down, not the machine): not called offline.
  expect(threadPicker(input({ machine: mac({ online: false, presenceUnknown: true }) })).reason).toBeNull();
  // A thread that cannot change settings is plain text with no reason: there is no control to explain.
  const plain = threadPicker(input({ machine: mac({ online: false }), canChange: false }));
  expect(plain.reason).toBeNull();
  expect(plain.interactive).toBe(false);
});

test("the next turn: an acknowledged change shows as chosen, the running turn keeps what it has, and the label says 下一轮", () => {
  const next: ModelChoice = { runtime: "Claude Code", model: "sonnet", effort: "low" };
  const p = threadPicker(input({ settings: { value: { runtime: "Claude Code", model: "opus", effort: "high" }, nextTurn: next }, running: true }));
  expect(p.current).toEqual({ runtime: "Claude Code", model: "opus", effort: "high" });
  expect(p.shown).toEqual(next);
  expect(nextTurnPrefix(p)).toBe("下一轮 ");
  expect(pickerLabel(p)).toBe("下一轮 Sonnet 5.5 低");
  expect(pickerParts(p)).toEqual({ name: "下一轮 Sonnet 5.5", effort: "低" });
  expect(levelOne(p).footnote).toBe("从下一条消息开始用，正在跑的这一轮不变");
  // Nothing running: no prefix, no footnote (the change is simply what the thread has).
  const idle = threadPicker(input({ settings: { value: next, nextTurn: undefined } }));
  expect(nextTurnPrefix(idle)).toBe("");
  expect(levelOne(idle).footnote).toBeNull();
});

test("level 1: one stop per effort the catalog lists, in its order, and no stop that is not listed", () => {
  const one = levelOne(threadPicker(input()));
  expect(one.efforts.map((e) => e.id)).toEqual(["low", "medium", "high", "xhigh"]);
  expect(one.efforts.map((e) => e.label)).toEqual(["低", "中", "高", "极高"]);
  expect(one.effort).toBe(1);
  expect(one.name).toBe("Opus 5.5");
  expect(one.runtimeLabel).toBe("Claude");
  // A model that lists two efforts has two stops, not four.
  const two = levelOne(threadPicker(input({ settings: { value: { runtime: "Claude Code", model: "sonnet" } } })));
  expect(two.efforts.map((e) => e.id)).toEqual(["low", "medium"]);
  expect(two.effort).toBe(1);
});

test("level 1: no efforts and no fast output leaves nothing in the card; either alone keeps its row", () => {
  const plain = levelOne(threadPicker(input({ settings: { value: { runtime: "Claude Code", model: "plain" } } })));
  expect(plain.efforts).toEqual([]);
  expect(plain.fast).toBeNull();
  expect(plain.empty).toBe(true);
  const fast = levelOne(threadPicker(input({ location: { runtime: "Codex", model: "sol" }, settings: {} })));
  expect(fast.fast).toEqual({ on: false });
  expect(fast.empty).toBe(false);
  const noFast = levelOne(threadPicker(input({ machine: mac({ runtimes: [claude, { ...codex, models: [{ id: "sol", label: "Sol", efforts }] }] }), location: { runtime: "Codex", model: "sol" } })));
  expect(noFast.fast).toBeNull();
  expect(noFast.empty).toBe(false);
  const onlyFast = levelOne(threadPicker(input({ machine: mac({ runtimes: [claude, { ...codex, models: [{ id: "sol", label: "Sol", fast: true }] }] }), location: { runtime: "Codex", model: "sol" } })));
  expect(onlyFast.efforts).toEqual([]);
  expect(onlyFast.fast).toEqual({ on: false });
});

test("the choices a slider stop or the fast switch make keep the model and change one thing", () => {
  const p = threadPicker(input({ location: { runtime: "Codex", model: "sol" } }));
  expect(withEffort(p, "low")).toEqual({ runtime: "Codex", model: "sol", effort: "low" });
  expect(withFast(p, true)).toEqual({ runtime: "Codex", model: "sol", effort: "high", fast: true });
});

test("level 2: one group per runtime, the selected model marked, unusable runtimes omitted even with multiple usable choices", () => {
  // Codex failed its probe, so only the thread's own group lists (no usable second runtime to switch to).
  const lonely = threadPicker(input({ machine: mac({ runtimes: [claude, { ...codex, healthy: false }] }) }));
  expect(levelTwo(lonely).map((g) => g.label)).toEqual(["Claude"]);
  const both = levelTwo(threadPicker(input()));
  expect(both.map((g) => g.label)).toEqual(["Claude", "Codex"]);
  expect(both[0]!.models.map((m) => [m.name, m.selected])).toEqual([["Opus 5.5", true], ["Sonnet 5.5", false], ["Plain", false]]);
  expect(both[0]!.disabled).toBe(false);
  expect(both[1]!.models.every((m) => !m.selected)).toBe(true);
  // A failed runtime stays hidden even when switching is allowed.
  const withDown = levelTwo(threadPicker(input({ machine: mac({ runtimes: [claude, codex, runtime("dsh", [{ id: "x", label: "X" }], false)] }) })));
  const down = withDown.find((g) => g.runtime === "DSH");
  expect(down).toBeUndefined();
});

test("level 2 lists only the thread's own runtime where the runtime cannot be switched", () => {
  const groups = levelTwo(threadPicker(input({ canSwitchRuntime: false })));
  expect(groups.map((g) => g.label)).toEqual(["Claude"]);
});

test("level 2: choosing a model in the thread's runtime keeps its effort when the model lists it; another model takes its own default", () => {
  const p = threadPicker(input({ settings: { value: { runtime: "Claude Code", model: "opus", effort: "xhigh" } } }));
  const sonnet = levelTwo(p)[0]!.models.find((m) => m.id === "sonnet")!;
  // Sonnet lists no xhigh: its default.
  expect(sonnet.choice).toEqual({ runtime: "Claude Code", model: "sonnet", effort: "medium" });
  const opus = levelTwo(p)[0]!.models.find((m) => m.id === "opus")!;
  expect(opus.choice.effort).toBe("xhigh");
});

test("switching the runtime inside a thread takes 中 where the target lists it (the user rule), else the nearest listed stop, never a higher default", () => {
  // Codex lists medium and defaults to high: the switch must not land on high.
  const p = threadPicker(input({ location: { runtime: "Codex", model: "sol" }, settings: { value: { runtime: "Codex", model: "sol", effort: "xhigh" } } }));
  const toClaude = levelTwo(p).find((g) => g.runtime === "Claude Code")!.models.find((m) => m.id === "opus")!;
  expect(toClaude.choice).toEqual({ runtime: "Claude Code", model: "opus", effort: "medium" });
  const back = levelTwo(threadPicker(input())).find((g) => g.runtime === "Codex")!.models.find((m) => m.id === "astra")!;
  expect(back.choice).toEqual({ runtime: "Codex", model: "astra", effort: "medium", fast: false });
  // The same runtime keeps the thread's effort as before.
  const same = levelTwo(threadPicker(input({ settings: { value: { runtime: "Claude Code", model: "opus", effort: "xhigh" } } })))[0]!.models.find((m) => m.id === "opus")!;
  expect(same.choice.effort).toBe("xhigh");
  const model = (ids: string[], defaultEffort?: string): ModelOption => ({ id: "m", name: "M", efforts: ids.map((id) => ({ id, label: id })), ...(defaultEffort && { defaultEffort }) });
  expect(mediumEffort(model(["low", "medium", "high"], "high"))).toBe("medium");
  // No medium: the nearest, the lower one at equal distance, not the target's default.
  expect(mediumEffort(model(["high", "xhigh"], "xhigh"))).toBe("high");
  expect(mediumEffort(model(["low", "high"], "high"))).toBe("low");
  expect(mediumEffort(model(["xhigh", "max"], "max"))).toBe("xhigh");
  expect(mediumEffort(model(["only"], "only"))).toBe("only");
  expect(mediumEffort({ id: "m", name: "M" })).toBeUndefined();
  // A new thread still takes 中 first, a same-runtime model change keeps its rule.
  const catalog = { runtime: "Codex" as const, models: [model(["low", "medium", "high"], "high")] };
  expect(chooseModel(catalog, catalog.models[0]!, { runtime: "Claude Code", model: "x", effort: "xhigh" }, true).effort).toBe("medium");
  expect(chooseModel(catalog, catalog.models[0]!).effort).toBe("medium");
  expect(chooseModel(catalog, catalog.models[0]!, { runtime: "Codex", model: "other", effort: "low" }, true).effort).toBe("low");
});

test("an empty catalog offers the default for new threads and verified runtime switches", () => {
  const empty = runtimeCatalogs(mac({ runtimes: [runtime("claude", []), codex] }), ["Claude Code"]);
  const thread = threadPicker(input({ machine: mac({ runtimes: [runtime("claude", []), codex] }), location: { runtime: "Claude Code" }, canSwitchRuntime: false }));
  expect(levelTwo(thread)[0]!.useDefault).toEqual({ choice: { runtime: "Claude Code" }, allowed: false });
  const fresh = newThreadPicker({ catalogs: empty, choice: { runtime: "Claude Code" }, machineName: "Mac mini" });
  expect(levelTwo(fresh).find((g) => g.runtime === "Claude Code")?.useDefault).toEqual({ choice: { runtime: "Claude Code" }, allowed: true });

  const verified = mac({ runtimes: [claude, { ...runtime("codex", []), healthy: true }] });
  const switchable = threadPicker(input({ machine: verified }));
  const choice = { runtime: "Codex" } as const;
  expect(levelTwo(switchable).find(g => g.runtime === "Codex")?.useDefault).toEqual({ choice, allowed: true });
  const decision = decideSelection(switchable, choice);
  expect(decision.kind).toBe("confirm");
  if (decision.kind !== "confirm") throw new Error("Expected confirmation");
  expect(decision.confirmation.choice).toEqual(choice);
  expect(confirmationValid(decision.confirmation, switchable)).toBe(true);
  expect(confirmationValid(decision.confirmation, threadPicker(input({ canSwitchRuntime: false })))).toBe(false);
  expect(confirmationValid(decision.confirmation, threadPicker(input()))).toBe(false);

  const { healthy: _, ...unprobed } = runtime("codex", []);
  for (const target of [unprobed, { ...runtime("codex", []), login: "logged_out" as const }]) {
    const unverified = threadPicker(input({ machine: mac({ runtimes: [claude, target] }) }));
    const group = levelTwo(unverified).find(g => g.runtime === "Codex");
    if (target.login !== "logged_in") expect(group).toBeUndefined();
    else expect(group?.useDefault?.allowed).toBe(false);
    expect(decideSelection(unverified, choice)).toEqual({ kind: "refuse" });
  }
});

test("model sheets wait for the writer inventory and never substitute hard-coded options", () => {
  const pending = threadPicker(input({ machine: null, discoveryPending: true }));
  expect(levelOne(pending).name).toBe("正在读取模型…");
  expect(pending.loading).toBe(true);
  expect(levelTwo(pending)).toEqual([]);
  const settled = threadPicker(input({ machine: null }));
  expect(settled.loading).toBe(false);
  expect(levelTwo(settled)).toEqual([]);

  const catalogs = runtimeCatalogs(null, ["Codex"], true);
  const newThread = newThreadPicker({ catalogs, choice: { runtime: "Codex" }, machineName: "Mac mini", loading: true });
  expect(levelOne(newThread).name).toBe("正在读取模型…");
  expect(levelTwo(newThread)).toEqual([]);
  expect(decideSelection(newThread, { runtime: "Codex" })).toEqual({ kind: "refuse" });
});

test("selection: same runtime applies, another runtime asks first, anything the catalogs do not offer is refused", () => {
  const p = threadPicker(input());
  expect(decideSelection(p, { runtime: "Claude Code", model: "sonnet", effort: "low" })).toEqual({ kind: "apply" });
  expect(decideSelection(p, { runtime: "Claude Code", model: "nope" })).toEqual({ kind: "refuse" });
  expect(decideSelection(p, { runtime: "Claude Code", model: "opus", effort: "max" })).toEqual({ kind: "refuse" });
  const other = decideSelection(p, { runtime: "Codex", model: "astra", effort: "high", fast: false });
  expect(other.kind).toBe("confirm");
  if (other.kind !== "confirm") return;
  expect(other.confirmation.title).toBe("切换到 Codex?");
  expect(other.confirmation.body).toBe(switchCopy("Codex").body);
  // Only what apps/bosund/src/session-context.ts hands over: recent text and summaries within a bound, nothing about the full history.
  expect(other.confirmation.body).not.toContain("上下文会交给");
  expect(other.confirmation.newModel).toBe("GPT-6.2 Astra · 高");
  expect(other.confirmation.newName).toBe("GPT-6.2 Astra");
  expect(other.confirmation.from).toBe("Claude Code");
  // Without a switch the other runtime is refused, not silently applied.
  expect(decideSelection(threadPicker(input({ canSwitchRuntime: false })), { runtime: "Codex", model: "astra" })).toEqual({ kind: "refuse" });
  // A machine that cannot take a change refuses everything.
  expect(decideSelection(threadPicker(input({ machine: mac({ online: false }) })), { runtime: "Claude Code", model: "sonnet" })).toEqual({ kind: "refuse" });
});

test("the confirmation says what the desktop's dialog says, and no handoff row is invented", () => {
  expect(switchCopy("Claude Code")).toEqual({ title: "切换到 Claude Code?", body: "Claude Code 会从下一条消息接手，收到对话文字和工作区状态的摘要（有长度上限），包括改过的文件名、未完成的计划步骤、命令的退出状态和工具名称。思考过程、工具输出和附件不会交过去。" });
  // True for a first switch (a bounded excerpt) and for a return to a runtime with a saved session (only what it missed): never "new session",
  // and nothing about cancelled requests (the switch is not offered while anything waits). The summaries really cross (session-context.ts).
  const { body } = switchCopy("Codex");
  expect(body).not.toContain("新的");
  expect(body).not.toContain("审批");
  for (const part of ["改过的文件名", "未完成的计划步骤", "命令的退出状态", "工具名称", "有长度上限", "思考过程、工具输出和附件不会交过去"]) expect(body).toContain(part);
  const p = threadPicker(input());
  const decision = decideSelection(p, { runtime: "Codex", model: "sol", effort: "high", fast: false });
  expect(decision.kind === "confirm" && Object.keys(decision.confirmation).sort()).toEqual(["body", "choice", "from", "machine", "newModel", "newName", "title"]);
});

test("a confirmation is stale once the machine, the thread's runtime or the catalog changed", () => {
  const p = threadPicker(input());
  const decision = decideSelection(p, { runtime: "Codex", model: "astra", effort: "high", fast: false });
  if (decision.kind !== "confirm") throw new Error("expected a confirmation");
  const c = decision.confirmation;
  expect(confirmationValid(c, p)).toBe(true);
  expect(confirmationValid(c, threadPicker(input({ machine: mac({ name: "Other" }) })))).toBe(false);
  expect(confirmationValid(c, threadPicker(input({ location: { runtime: "Codex", model: "sol" } })))).toBe(false);
  expect(confirmationValid(c, threadPicker(input({ machine: mac({ runtimes: [claude, { ...codex, models: [{ id: "sol", label: "Sol" }] }] }) })))).toBe(false);
  expect(confirmationValid(c, threadPicker(input({ canSwitchRuntime: false })))).toBe(false);
});

test("the one gate takes 换 agent out of every host, and a busy thread says why in one line", () => {
  expect(runtimeSwitchGate.enabled).toBe(true);
  expect(threadPicker(input()).runtimeSwitch).toBe(true);
  // Not idle: not offered, with the reason (only where it could have been offered).
  const busy = threadPicker(input({ canSwitchRuntime: false, switchBusy: true }));
  expect(busy.runtimeSwitch).toBe(false);
  expect(busy.switchReason).toBe(SWITCH_BUSY_REASON);
  expect(SWITCH_BUSY_REASON).toBe("这一轮结束后才能换 agent。");
  // Right after an accepted switch (the header has not shown it yet) another one would carry the old epoch: not offered, and it says why.
  const pending = threadPicker(input({ canSwitchRuntime: false, switchBusy: false, switchPending: true }));
  expect(pending.runtimeSwitch).toBe(false);
  expect(pending.switchReason).toBe(SWITCH_PENDING_REASON);
  expect(threadPicker(input({ canSwitchRuntime: false, switchBusy: true, switchPending: true })).switchReason).toBe(SWITCH_PENDING_REASON);
  expect(threadPicker(input({ canSwitchRuntime: false, switchBusy: false })).switchReason).toBeNull();
  expect(threadPicker(input({ canSwitchRuntime: false, switchBusy: true, machine: mac({ runtimes: [claude] }) })).switchReason).toBeNull();
  expect(threadPicker(input({ canSwitchRuntime: false, switchBusy: true, machine: mac({ online: false }) })).switchReason).toBeNull();
  runtimeSwitchGate.enabled = false;
  try {
    for (const flags of [{ canSwitchRuntime: true }, { canSwitchRuntime: false, switchBusy: true }]) {
      const off = threadPicker(input(flags));
      expect(off.runtimeSwitch).toBe(false);
      expect(off.switchReason).toBeNull();
      expect(levelTwo(off).map((g) => g.label)).toEqual(["Claude"]);
      expect(decideSelection(off, { runtime: "Codex", model: "astra", effort: "high", fast: false })).toEqual({ kind: "refuse" });
    }
  } finally {
    runtimeSwitchGate.enabled = true;
  }
});

test("a failed change says so and the picker's choice is unchanged", () => {
  expect(CHANGE_FAILED).toBe("无法切换模型，请重试。当前设置未改变。");
});

test("a new thread's picker lists every runtime of the project and takes another runtime without asking", () => {
  const catalogs = runtimeCatalogs(mac(), ["Claude Code", "Codex"]);
  const p = newThreadPicker({ catalogs, choice: { runtime: "Claude Code", model: "opus" }, machineName: "Mac mini" });
  expect(p.confirmsRuntime).toBe(false);
  expect(p.runtimeSwitch).toBe(true);
  expect(levelTwo(p).map((g) => g.label)).toEqual(["Claude", "Codex"]);
  expect(decideSelection(p, { runtime: "Codex", model: "astra", effort: "high", fast: false })).toEqual({ kind: "apply" });
  // A runtime the project cannot start is listed with a reason and cannot be chosen.
  const limited = newThreadPicker({ catalogs: catalogs.map((c) => c.runtime === "Codex" ? { ...c, disabled: true } : c), choice: { runtime: "Claude Code", model: "opus" }, machineName: "Mac mini" });
  expect(levelTwo(limited).find((g) => g.runtime === "Codex")?.reason).toBe("Codex 在这台机器上不可用");
  expect(decideSelection(limited, { runtime: "Codex", model: "astra", effort: "high", fast: false })).toEqual({ kind: "refuse" });
});

test("runtime names are the boards' product names", () => {
  expect(runtimeShort("Claude Code")).toBe("Claude");
  expect(runtimeShort("Codex")).toBe("Codex");
});

test("signed thread effort is preserved when inventory is empty or stale, and fast-output selection stays allowed", () => {
  const signed: ModelChoice = { runtime: "Claude Code", model: "opus", effort: "low", fast: false };
  const empty = threadPicker(input({ machine: mac({ runtimes: [] }), settings: { value: signed } }));
  expect(empty.current).toEqual(signed);
  expect(pickerLabel(empty)).toBe("选择模型");
  expect(pickerParts(empty)).toEqual({ name: "选择模型" });
  expect(levelOne(empty).runtimeLabel).toBe("");
  const loggedOut = threadPicker(input({ machine: mac({ runtimes: [{ ...claude, login: "logged_out" }, codex] }), settings: { value: signed } }));
  expect(loggedOut.current).toEqual(signed);
  expect(pickerLabel(loggedOut)).toBe("选择模型");
  expect(levelTwo(loggedOut).map(x => x.runtime)).toEqual(["Codex"]);

  const staleMachine = mac({ runtimes: [runtime("claude", [{ id: "opus", label: "Opus 5.5", efforts: ["medium", "high"], defaultEffort: "medium", fast: true }])] });
  const stale = threadPicker(input({ machine: staleMachine, settings: { value: signed } }));
  expect(stale.current).toEqual(signed);
  expect(stale.shown).toEqual(signed);
  expect(pickerLabel(stale)).toBe("Opus 5.5 低");
  expect(pickerParts(stale)).toEqual({ name: "Opus 5.5", effort: "低" });
  expect(levelOne(stale).effort).toBe(-1);
  // Toggling fast output validates without requiring the stale effort to remain in the catalog.
  expect(decideSelection(stale, withFast(stale, true))).toEqual({ kind: "refuse" });
  expect(decideSelection(stale, withFast(stale, true), "fast")).toEqual({ kind: "apply" });

  const noFast = threadPicker(input({
    machine: mac({ runtimes: [runtime("claude", [{ id: "opus", label: "Opus 5.5", efforts: ["medium", "high"], defaultEffort: "medium" }])] }),
    settings: { value: signed },
  }));
  expect(decideSelection(noFast, withFast(noFast, true), "fast")).toEqual({ kind: "refuse" });
});

test("quota exhaustion and account blocks keep a healthy Codex runtime selectable in pickers", () => {
  const cases = [
    [{ window: "weekly" as const, remaining: 0, resetAt: Date.parse("2026-12-04T00:38:00+09:00"), limited: true }],
    [{ window: "unknown" as const, remaining: null, resetAt: null, observedAt: Date.parse("2026-11-30T10:51:37+09:00"), limited: true }],
  ];
  for (const limits of cases) {
    const machine = mac({ runtimes: [claude, { ...codex, healthy: true, limits }] });
    const catalogs = runtimeCatalogs(machine, ["Claude Code", "Codex"]);
    const created = newThreadPicker({ catalogs, choice: { runtime: "Claude Code", model: "opus" }, machineName: machine.name });
    expect(levelTwo(created).find((g) => g.runtime === "Codex")?.reason).toBeNull();
    expect(decideSelection(created, { runtime: "Codex", model: "astra", effort: "high", fast: false })).toEqual({ kind: "apply" });
    const existing = threadPicker(input({ machine }));
    expect(existing.runtimeSwitch).toBe(true);
    expect(decideSelection(existing, { runtime: "Codex", model: "astra", effort: "high", fast: false }).kind).toBe("confirm");
  }
});
