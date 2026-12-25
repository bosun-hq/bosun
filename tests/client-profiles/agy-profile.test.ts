// The Antigravity execution profile as the client sees it (apps/client/src/data/native-profiles.ts and the modules that read it):
// when Antigravity is offered and why not, the consent sheet, a thread's chip, explainer and adoption, the mode it runs in, its
// approval cards and its notices. Pure TypeScript; all data is synthetic.
import { describe, expect, test } from "bun:test";
import type { RuntimeSummary } from "@bosun/identity";
import type { RecordBody } from "@bosun/protocol";
import {
  adoptionConfirmation, adoptionOutcomeText, agyRowBlock, agyStatement, consentSheet, profileName, profileOffer,
  runtimeWireId, switchProfile, threadProfileChip, threadProfileExplainer, threadProfileOf,
} from "../../apps/client/src/data/native-profiles";
import { threadCreateBody } from "../../apps/client/src/commands/thread-creation";
import { dispatchTargets } from "../../apps/client/src/data/dispatch-targets";
import { runtimeCatalogs, withProfileOffers } from "../../apps/client/src/models";
import { levelTwo, threadPicker } from "../../apps/client/src/threadPicker";
import { runtimeNames, runtimeTitle } from "../../apps/client/src/data/runtime-labels";
import { runtimeLabel } from "../../apps/client/src/data/runtime-identity";
import { timelineItem } from "../../apps/client/src/data/record-view";
import { presentNotice } from "../../apps/client/src/data/notice-codes";
import { allowMenu } from "../../apps/client/src/ui/cards/approvalChoices";
import { runtimeSection } from "../../apps/client/src/ui/mobile/settings/settingsModel";
import type { ApprovalItem, Machine } from "../../apps/client/src/data/types";

const AGY = "agy_native_default";
const runtime = (id: RuntimeSummary["id"], extra: Partial<RuntimeSummary> = {}): RuntimeSummary =>
  ({ id, version: "1.5.25", login: "logged_in", accountCount: 1, healthy: true, limits: [], ...extra });
const machine = (runtimes: RuntimeSummary[], extra: Partial<Machine> = {}): Machine =>
  ({ id: "dev_a", name: "Mac mini", online: true, lastSeen: "刚刚", runtimes, ...extra });
const ready = () => machine([runtime("claude"), runtime("agy", { profiles: [AGY] })]);
/** A build state from a writer newer or older than this client: read as a plain string. */
const state = (value: string) => ({ buildState: value }) as unknown as Partial<RuntimeSummary>;

describe("labels", () => {
  test("agy uses the Antigravity name on V1 choices and retains its execution profile", () => {
    expect(runtimeNames.agy).toBe("Antigravity");
    expect(runtimeLabel("agy")).toBe("Antigravity");
    expect(runtimeWireId("Antigravity")).toBe("agy");
    expect(runtimeTitle("Antigravity")).toBe("Antigravity");
    expect(runtimeTitle("DSH")).toBe("DSH");
    expect(profileName(AGY)).toBe("Antigravity 执行配置");
  });
});

describe("offering Antigravity", () => {
  test("offered only when the CLI can run and the writer lists the profile; otherwise one line says why", () => {
    expect(profileOffer(ready(), "agy")).toEqual({ offered: true, profile: AGY });
    expect(profileOffer(machine([runtime("claude")]), "agy"))
      .toEqual({ offered: false, reason: "Mac mini 上没有安装 Antigravity CLI。" });
    expect(profileOffer(machine([runtime("agy", { login: "logged_out", accountCount: 0 })]), "agy"))
      .toEqual({ offered: false, reason: "Mac mini 上的 Antigravity CLI 未登录，登录后再用。" });
    const outdated = profileOffer(machine([runtime("agy", { healthy: false, ...state("outdated") })]), "agy");
    expect(outdated).toEqual({ offered: false, reason: "Mac mini 上的 Antigravity CLI 版本过旧（需要 1.5.25 或更新），在终端运行 agy update 后再用。" });
    for (const stopped of ["quarantined", "quarantine_unsaved"]) {
      const offer = profileOffer(machine([runtime("agy", { healthy: false, ...state(stopped) })]), "agy");
      expect(offer).toMatchObject({ offered: false });
      expect(offer && !offer.offered && offer.reason).toBe("Antigravity 报告的操作与批准的不同，或者询问过的操作未经批准就完成、被拒绝后到回合结束时仍被报告为运行中。Mac mini 上的 Bosun 已停用这个版本的 Antigravity CLI，直到 CLI 换成其他版本，或 Bosun 的新版本解除这次停用。");
    }
    // A state this client does not know reads as unavailable, never as runnable.
    expect(profileOffer(machine([runtime("agy", { profiles: [AGY], ...state("something_new") })]), "agy"))
      .toEqual({ offered: false, reason: "Mac mini 上的 Antigravity CLI 现在不能使用。" });
    expect(profileOffer(machine([runtime("agy", { healthy: false })]), "agy"))
      .toEqual({ offered: false, reason: "Mac mini 上的 Antigravity CLI 现在不能使用。" });
    // Runnable, but the writer does not list the profile.
    expect(profileOffer(machine([runtime("agy")], { taskProfileChildren: true }), "agy"))
      .toEqual({ offered: false, reason: "Mac mini 已关闭 Antigravity 执行配置，现在不能用 Antigravity。" });
  });

  test("the pickers hide a blocked Antigravity until it is ready", () => {
    const host = machine([runtime("claude"), runtime("agy", { healthy: false, ...state("outdated") })]);
    const catalogs = withProfileOffers(runtimeCatalogs(host, ["Claude Code"]), host);
    expect(catalogs.find(c => c.runtime === "Antigravity")).toBeUndefined();
    expect(withProfileOffers(runtimeCatalogs(ready(), ["Claude Code", "Antigravity"]), ready()).find(c => c.runtime === "Antigravity")?.disabled)
      .toBe(false);
    // Not reported at all: not listed, as for every other runtime.
    const bare = machine([runtime("claude")]);
    expect(withProfileOffers(runtimeCatalogs(bare, ["Claude Code"]), bare).map(c => c.runtime)).toEqual(["Claude Code"]);
  });

  test("the phone lists Antigravity under its V1 name", () => {
    const picker = threadPicker({
      machine: ready(), location: { machineId: "dev_a", runtime: "Claude Code" }, settings: { current: { runtime: "Claude Code" } },
      canChange: true, canSwitchRuntime: true, running: false,
    } as never);
    expect(levelTwo(picker).map(group => group.label)).toEqual(["Claude", "Antigravity"]);
  });

  test("a quarantined Antigravity stays disabled as a subtask target even if its profile is reported", () => {
    const row = runtime("agy", { profiles: [AGY], ...state("quarantined") });
    const target = machine([row], { taskProfileChildren: true });
    const [offer] = dispatchTargets({
      source: "dev_source", writer: { taskProfileChildren: true }, machines: [target],
      projects: [{ id: "prj_fixture", machineId: target.id, name: "Preview" }],
    });
    expect(offer).toMatchObject({ disabledReason: "没有可用的运行器",
      runtimes: [{ id: "agy", disabledReason: agyRowBlock(row, target.name) }] });
    expect(offer?.runtimes[0]?.disabledReason).toContain("已停用这个版本");
    expect(offer?.runtimes[0]).not.toHaveProperty("note");
  });
});

describe("consent", () => {
  test("the sheet says what Antigravity does on its own, what is approved, what Bosun's check can find, the absence of a sandbox, where data goes, and that it is experimental", () => {
    const lines = agyStatement("Mac mini");
    expect(lines).toEqual([
      "Antigravity 自己决定哪些操作需要你批准，Bosun 不检查它不经询问就运行的操作。例如修改文件（包括项目以外的文件）、它认为安全的命令、读取项目里的文件、网页搜索、它的规划步骤和它自己的子智能体，都可能不经询问就运行。",
      "它询问时，每个操作都需要你在自己的设备上签名批准，一次只对一个操作有效。Bosun 会显示你要批准的内容。",
      "如果 Antigravity 报告某个操作与你批准的不一致，或者某个它询问过的操作没有得到批准就完成了、被拒绝后到回合结束时仍被报告为运行中，Bosun 会停用这个版本。Bosun 只能依据 Antigravity 的报告判断，发现时操作可能已经发生。",
      "Bosun 不为它设置沙箱或其他限制。它在 Mac mini 上以你账号的全部权限运行。",
      "你的提示词和项目内容会发送到 Antigravity 的模型和搜索服务，包括它提供的非 Google 模型。它的对话记录由 CLI 保存在 Bosun 之外，Bosun 无法删除。",
      "Antigravity 是实验性的。",
    ]);
    const sheet = consentSheet(AGY, "Mac mini", { kind: "create", project: "pay-core" });
    expect(sheet).toMatchObject({ title: "使用 Antigravity", confirm: "使用 Antigravity", cancel: "取消", lines });
    expect(sheet.intro).toBe("在 Mac mini 上用 Antigravity 新建线程（项目：pay-core），线程会记录 Antigravity 执行配置。");
    expect(sheet.footer).toContain("每次选择 Antigravity 时");
    expect(consentSheet(AGY, "Mac mini", { kind: "scratch" }).intro).toBe("在 Mac mini 上用 Antigravity 新建临时线程，线程会记录 Antigravity 执行配置。");
  });

  test("a switch to Antigravity shows the sheet and signs the profile, or says why it cannot", () => {
    const offered = switchProfile(ready(), "Antigravity", "修复登录", "Claude Code");
    expect(offered && "sheet" in offered && offered.profile).toBe(AGY);
    expect(offered && "sheet" in offered && offered.sheet.intro).toBe("把线程“修复登录”从 Claude Code 换成 Antigravity（在 Mac mini 上），线程会记录 Antigravity 执行配置。");
    expect(switchProfile(machine([runtime("claude")]), "Antigravity", "t", "Claude Code")).toEqual({ blocked: "Mac mini 上没有安装 Antigravity CLI。" });
    expect(switchProfile(null, "Antigravity", "t", "Claude Code")).toEqual({ blocked: "还不知道这台机器是否支持 Antigravity 执行配置。" });
  });

  test("thread_create carries the profile for agy and refuses it for any other runtime", () => {
    expect(threadCreateBody({ machineId: "dev_a", runtime: "agy", projectId: null, profile: AGY }, { thread: "thr_1", nonce: "n" }))
      .toMatchObject({ op: "thread_create", runtime: "agy", profile: AGY, mode: "approval_required" });
    expect(() => threadCreateBody({ machineId: "dev_a", runtime: "dsh", projectId: null, profile: AGY }, { thread: "thr_1", nonce: "n" })).toThrow();
  });
});

describe("a thread's profile", () => {
  test("a valid header shows the chip and the statement; a missing one has no legacy exception", () => {
    const valid = threadProfileOf({ runtime: "agy", runtimeEpoch: 2, profile: { id: AGY, runtimeEpoch: 2 } });
    expect(valid).toEqual({ kind: "valid", profile: AGY });
    expect(threadProfileChip(valid)).toEqual({ text: "Antigravity 执行配置", tone: "neutral" });
    const explained = threadProfileExplainer(valid, { machine: "Mac mini", offer: undefined, writable: true })!;
    expect(explained.lines[0]).toBe("这个线程在 Antigravity 执行配置下运行，是你在新建或换成 Antigravity 时签名同意的。");
    expect(explained.lines.slice(1)).toEqual(agyStatement("Mac mini"));

    const missing = threadProfileOf({ runtime: "agy", runtimeEpoch: 0 });
    expect(missing).toEqual({ kind: "missing", runtime: "agy", recorded: false });
    expect(threadProfileChip(missing)).toEqual({ text: "Antigravity · 未记录执行配置", tone: "warning" });
    const marker = threadProfileExplainer(missing, { machine: "Mac mini", offer: { offered: true, profile: AGY }, writable: true })!;
    expect(marker.lines[0]).toBe("这个线程没有记录 Antigravity 执行配置。在记录执行配置或换成其他运行时之前，它不会运行 Antigravity，发出的消息会留在队列里。");
    expect(marker.lines.join("")).not.toContain("DSH");
    expect(marker.adopt).toBe("记录执行配置…");
  });

  test("the adoption confirmation names the Antigravity profile and its statement", () => {
    const confirmation = adoptionConfirmation({ thread: "修复登录", machine: "Mac mini", runtime: "Antigravity", recorded: true, queued: 0 });
    expect(confirmation.meaning).toBe("Antigravity 执行配置意味着：");
    expect(confirmation.statement).toEqual(agyStatement("Mac mini"));
    expect(confirmation.lines.join("")).toContain("在 Antigravity 执行配置下运行");
    expect(confirmation.lines.join("")).not.toContain("DSH");
    expect(adoptionConfirmation({ thread: "t", machine: "m", runtime: "DSH", recorded: false, queued: 0 }).meaning).toBe("DSH 执行配置意味着：");
    expect(adoptionOutcomeText("runtime_unavailable", "Antigravity")).toBe("这台机器现在不能运行 Antigravity 执行配置（已关闭或不可用），这次没有记录。");
    expect(adoptionOutcomeText("unsupported_target", "Antigravity")).toContain("Antigravity 执行配置");
  });
});

describe("settings rows", () => {
  test("settings show only the three V1 runtimes, including missing and quarantined Antigravity", () => {
    const missing = runtimeSection(machine([runtime("claude"), runtime("dsh", { profiles: ["dsh_native_default"] })]), 0);
    expect(missing.map(row => row.id)).toEqual(["claude", "codex", "agy"]);
    expect(missing[2]).toMatchObject({ name: "Antigravity", installed: false });
    const rows = runtimeSection(machine([runtime("agy", { healthy: false, ...state("quarantined") })]), 0);
    expect(rows.map(row => row.id)).toEqual(["claude", "codex", "agy"]);
    expect(rows[2]).toMatchObject({ name: "Antigravity", installed: true });
    expect(rows[2]).not.toHaveProperty("tag");
    expect(rows[2]!.blocked).toBe("Antigravity 报告的操作与批准的不同，或者询问过的操作未经批准就完成、被拒绝后到回合结束时仍被报告为运行中。这台机器上的 Bosun 已停用这个版本的 Antigravity CLI，直到 CLI 换成其他版本，或 Bosun 的新版本解除这次停用。");
    expect(agyRowBlock(runtime("agy"), "")).toBeUndefined();
  });
});

describe("approval cards", () => {
  const card = (data: Record<string, unknown>) => timelineItem({
    item: "itm_a", kind: "approval_request", status: "waiting", ts: 1, native: { provider: "agy", thread: "s1", item: "call_1" }, data,
  } as unknown as RecordBody) as ApprovalItem;
  const longQuery = `synthetic query ${"x".repeat(600)}`;
  const generic = () => card({
    request: "apr_1", bind: "b1", type: "tool", choices: ["approve_once", "decline", "cancel"], scope: ["once", "session", "machine"],
    action: { server: "agy", name: "Search the web", input: {
      toolCallId: "call_1", title: "Search the web", kind: "fetch", name: "search_web",
      rawInput: { query: longQuery, options: { region: "synthetic", lines: ["a", "b"] } }, locations: [{ path: "/work/pay-core/README.md" }],
    } },
  });

  test("a generic call shows what it is and its whole input, and offers nothing beyond once", () => {
    const item = generic();
    expect(item).toMatchObject({ type: "tool", onceOnly: true, offeredScopes: ["once"], scopes: [], rejectDecision: "decline", canStopTurn: true });
    expect(item.command).toBe("Antigravity · Search the web");
    expect(item.command).not.toContain("MCP");
    expect(item.tool).toMatchObject({ server: "agy", label: "Antigravity · Search the web", scopeNote: "Antigravity 的请求 · 只能批准这一次" });
    expect(item).toMatchObject({ mediated: true, exact: { title: "Antigravity · Search the web", note: "Antigravity 的请求 · 只能批准这一次" } });
    expect(item.exact!.sections.map(section => section.title)).toEqual(["", "调用输入", "位置"]);
    const rows = Object.fromEntries(item.tool!.args);
    expect(rows).toMatchObject({ 工具: "\"search_web\"", 类型: "\"fetch\"", 标题: "\"Search the web\"", "调用 ID": "\"call_1\"",
      请求名称: "\"Search the web\"", "locations[0].path": "\"/work/pay-core/README.md\"" });
    // The whole value, never clipped, every nested field under its own path: the approval is for exactly that input.
    expect(JSON.parse(rows["rawInput.query"]!)).toBe(longQuery);
    expect(rows).toMatchObject({ "rawInput.options.region": "\"synthetic\"", "rawInput.options.lines[0]": "\"a\"", "rawInput.options.lines[1]": "\"b\"" });
    expect(JSON.parse(item.raw!)).toMatchObject({ toolCallId: "call_1", rawInput: { query: longQuery } });
    expect(allowMenu(item)).toEqual([]);
  });

  test("a multi-line command keeps its lines; an invisible character is shown as an escape", () => {
    const item = card({
      request: "apr_2", bind: "b2", type: "tool", choices: ["approve_once", "decline", "cancel"], scope: ["once"], actionKind: "command",
      action: { server: "agy", name: "Run command", input: { toolCallId: "call_2", title: "Run command", kind: "execute",
        rawInput: { CommandLine: "cd synthetic\n‮make test" } } },
    });
    expect(Object.fromEntries(item.tool!.args)["rawInput.CommandLine"]).toBe("\"cd synthetic\\n\\u202emake test\"");
    expect(item.actionKind).toBe("command");
  });

  test("a typed command or file change from Antigravity is shown exactly, once only", () => {
    const command = card({ request: "apr_3", bind: "b3", type: "command", command: "make test", cwd: "/display/only", choices: ["approve_once", "decline", "cancel"],
      scope: ["once", "session"], action: { command: ["make", "test"], cwd: "." } });
    expect(command).toMatchObject({ recordType: "command", onceOnly: true, offeredScopes: ["once"], scopes: [], mediated: true,
      exact: { title: "Antigravity · 命令", note: "Antigravity 的请求 · 只能批准这一次" } });
    // Each argument on its own: ["make test"] and ["make", "test"] never read the same.
    expect(command.exact!.sections.flatMap(section => section.rows.map(row => [row.label, row.value]))).toEqual([
      [[{ text: "目录" }], [{ text: "\"", mark: "value" }, { text: "." }, { text: "\"", mark: "value" }]],
      [[{ text: "action.command[0]" }], [{ text: "\"", mark: "value" }, { text: "make" }, { text: "\"", mark: "value" }]],
      [[{ text: "action.command[1]" }], [{ text: "\"", mark: "value" }, { text: "test" }, { text: "\"", mark: "value" }]],
    ]);
    // The directory shown is the one the action binds, never the record's display copy.
    expect(JSON.stringify(command.exact)).not.toContain("/display/only");
    expect(allowMenu(command)).toEqual([]);
    const edit = card({ request: "apr_4", bind: "b4", type: "file_change", cwd: "/work/pay-core", choices: ["approve_once", "decline", "cancel"],
      scope: ["once"], changes: [{ path: "/work/pay-core/a.txt", kind: "update", diff: "@@ -1 +1 @@\n-old\n+new \n" }], action: {} });
    expect(edit.exact?.title).toBe("Antigravity · 文件改动");
    const changes = edit.exact!.sections.find(section => section.title === "改动")!.rows;
    expect(changes.map(row => row.label[0]!.text)).toEqual(["changes[0].path", "changes[0].kind", "changes[0].diff"]);
    // The diff is a quoted literal: the trailing space inside the quotes, each line break written out and drawn as a break.
    expect(changes[2]!.value).toEqual([
      { text: "\"", mark: "value" }, { text: "@@ -1 +1 @@" }, { text: "\\n", mark: "escape" }, { text: "\n", mark: "break" }, { text: "-old" },
      { text: "\\n", mark: "escape" }, { text: "\n", mark: "break" }, { text: "+new " }, { text: "\\n", mark: "escape" }, { text: "\n", mark: "break" },
      { text: "\"", mark: "value" },
    ]);
  });
});

describe("notices", () => {
  test("each Antigravity code has fixed copy that never repeats the record's text", () => {
    const cards = ["agy_permission_unavailable", "agy_mode_changed", "agy_rules_changed", "agy_unmediated_action", "agy_quarantined"];
    for (const code of cards) {
      const shown = presentNotice({ code, level: "warning", text: "UNTRUSTED" });
      expect(shown.form).toBe("card");
      expect(`${shown.title}${shown.body}`).not.toContain("UNTRUSTED");
    }
    // What Antigravity reported, never stated as fact; stopped for this Bosun on this machine until the CLI or Bosun changes version.
    expect(presentNotice({ code: "agy_unmediated_action" })).toMatchObject({ tone: "danger", title: "Antigravity 报告了未经批准的操作",
      body: "它报告的操作与批准的不同，或者询问过的操作未经批准就完成、被拒绝后到回合结束时仍被报告为运行中。这台机器上的 Bosun 已停用这个版本的 Antigravity CLI，直到 CLI 换成其他版本，或 Bosun 的新版本解除这次停用。" });
    expect(presentNotice({ code: "agy_quarantined" })).toMatchObject({ tone: "danger", title: "这个版本的 Antigravity CLI 已停用",
      body: "Antigravity 在另一个线程中报告的操作与批准的不同，或者询问过的操作未经批准就完成、被拒绝后到回合结束时仍被报告为运行中。这台机器上的 Bosun 已停用这个版本，直到 CLI 换成其他版本，或 Bosun 的新版本解除这次停用。" });
    expect(presentNotice({ code: "agy_permission_unavailable" }).body).toBe("已取消这次请求，没有授予任何权限。");
    expect(presentNotice({ code: "agy_config_changed", level: "info" }))
      .toMatchObject({ form: "line", title: "Antigravity 自行改了模型或思考强度，下一条消息前会改回线程的设置" });
  });
});
