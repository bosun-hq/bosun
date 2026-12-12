// Settings → 权限与 MCP → MCP 服务器 and 权限规则 (Desktop-MCP, protocol §5.10) bound to the signed MCP commands, on a scripted source
// (testing/McpSettingsApp.tsx):
//   nsh test McpSettings.test.tsx
// The pure rules (which control is offered, bodies, confirmation text, every refusal's wording) are in tests/client-mcp, which CI's
// `bun test` runs; the real signed bodies are checked there too (mcp-signed.test.ts). This file checks the page: what is drawn, what
// is enabled, the exact call each control makes, that nothing changes before the machine's own inventory, and every refusal's line.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { MCP_CONFIRM_WAIT_MS, mcpFailureMessages, unconfirmedNote, waitingNote, type McpFailureKind } from "./src/data/mcp-settings";

const launch = (params: Record<string, string> = {}) =>
  open("./testing/McpSettingsApp.tsx", { platform: "macos", width: 1440, height: 1800, host: { params }, clock: {} });
const sent = (app: App) => app.texts().filter(text => text.startsWith("call ")).map(text => text.slice(5));
const tool = (server: string, name: string, setting: string, extra: Record<string, unknown> = {}, machine = "mac-mini") =>
  JSON.stringify({ op: "mcp_tool_setting", machine, server, tool: name, setting, ...extra });
const revokeCall = (rule: string, machine = "mac-mini") => JSON.stringify({ op: "mcp_rule_revoke", machine, rule });
const seg = (server: string, name: string, value: string) => `id:mcp-set:${server}:${name}:${value}`;
/** One shared, raised thumb now carries the selected background. */
const raised = (app: App, id: string) => {
  const thumb = app.viewStyle(`id:${id}:thumb`);
  if (!thumb || thumb.opacity !== 1) return false;
  const color = thumb.backgroundColor;
  return color !== undefined && !/^#?0{6,8}$|transparent/.test(String(color));
};
const chosen = (app: App, server: string, name: string) =>
  (["ask", "always_allow", "deny"] as const).filter(value => raised(app, `mcp-set:${server}:${name}:${value}`));
const ready = async (params: Record<string, string> = {}) => {
  const app = await launch(params);
  await app.waitFor("id:settings-tab:mcp");
  await app.waitFor("id:mcp-server:srv_berth");
  return app;
};
const SEGMENTS = [seg("srv_berth", "list_services", "ask"), seg("srv_berth", "list_services", "always_allow"), seg("srv_berth", "list_services", "deny")];

test("the machine's servers are listed with their state, level and tools, and the rules with 撤销", async () => {
  const app = await ready();
  for (const title of ["MCP 服务器", "权限规则"]) expect(app.texts()).toContain(title);
  for (const [id, text] of [["srv_berth", "已连接"], ["srv_gh", "需要登录"], ["srv_pw", "连接失败"], ["srv_fs", "已停用"]] as const) {
    expect(app.shows(`id:mcp-status:${id} >> text:${text}`)).toBe(true);
  }
  expect(app.texts()).toContain("用户级 · 5 个工具");
  expect(app.texts()).toContain("用户级 · 0 个工具");
  // A project is named, never shown by its id.
  expect(app.texts()).toContain("项目级 · pay-gateway · 1 个工具");
  expect(app.texts().some(text => text.includes("prj_"))).toBe(false);
  for (const name of ["list_services", "get_logs", "deploy", "delete_service", "mystery", "navigate", "read_file"]) {
    expect(app.texts()).toContain(name);
  }
  expect(app.texts()).toContain("只读");
  expect(app.texts()).toContain("会改动");
  expect(app.texts()).toContain("高风险");
  expect(app.texts()).toContain("未分类");
  for (const label of ["每次询问", "始终允许", "禁止"]) expect(app.texts()).toContain(label);
  // The raised segment is what the machine reports, per tool.
  expect(chosen(app, "srv_berth", "list_services")).toEqual(["always_allow"]);
  expect(chosen(app, "srv_berth", "deploy")).toEqual(["ask"]);
  expect(chosen(app, "srv_berth", "delete_service")).toEqual(["deny"]);
  // Rules: what each decides, in code type for the tool, and where it applies.
  for (const rule of ["rule_list", "rule_logs", "rule_delete", "rule_ro"]) expect(app.shows(`id:mcp-rule:${rule}`)).toBe(true);
  expect(app.texts()).toContain("调用");
  expect(app.texts()).toContain("信任");
  expect(app.texts()).toContain("的所有只读工具");
  expect(app.texts()).toContain("允许");
  expect(app.texts()).toContain("禁止");
  // Each rule says the level of its server before where it applies.
  expect(app.texts().filter(text => text === "用户级 · 在 Mac mini 上").length).toBe(5);
  expect(app.shows("id:mcp-revoke:rule_list")).toBe(true);
  expect(app.texts()).toContain("规则存在机器上，只能由你的设备签名修改；子任务在别的机器上运行时不继承这些规则（权限只收窄）。");
  expect(sent(app)).toEqual([]);
});

test("login, retry, logs, enable and add-server are not drawn: no command exists for them", async () => {
  const app = await ready();
  for (const text of ["登录", "重试", "日志", "启用", "添加服务器", "查看完整日志"]) expect(app.texts()).not.toContain(text);
  expect(app.shows("id:mcp-toggle:srv_gh")).toBe(false);
});

test("a server can be closed and opened; a machine with many tools opens none by default", async () => {
  const app = await ready();
  expect(app.shows("id:mcp-tool:srv_berth:deploy")).toBe(true);
  await app.press("id:mcp-toggle:srv_berth");
  expect(app.shows("id:mcp-tool:srv_berth:deploy")).toBe(false);
  expect(app.shows("id:mcp-rule:rule_list")).toBe(true);
  await app.press("id:mcp-toggle:srv_berth");
  expect(app.shows("id:mcp-tool:srv_berth:deploy")).toBe(true);
  const many = await ready({ many: "1" });
  expect(many.shows("id:mcp-tool:srv_berth:deploy")).toBe(false);
  await many.press("id:mcp-toggle:srv_berth");
  expect(many.shows("id:mcp-tool:srv_berth:deploy")).toBe(true);
});

test("a machine that advertised no MCP inventory shows no MCP section; an empty list says so", async () => {
  const legacy = await launch({ machine: "legacy" });
  await legacy.waitFor("id:settings-tab:mcp");
  expect(legacy.shows("id:mcp-server:srv_berth")).toBe(false);
  expect(legacy.texts()).not.toContain("权限规则");
  const bare = await launch({ machine: "bare" });
  await bare.waitFor("id:mcp-empty");
  expect(bare.texts()).toContain("MCP 服务器");
  expect(bare.texts()).not.toContain("权限规则");
});

test("every control is enabled for a connected, reachable machine this window can sign for", async () => {
  const app = await ready();
  for (const id of [seg("srv_berth", "deploy", "ask"), seg("srv_berth", "deploy", "always_allow"), seg("srv_berth", "deploy", "deny"), "id:mcp-revoke:rule_list"]) {
    expect(app.enabled(id)).toBe(true);
  }
  // An unclassified tool cannot be allowed always (the machine would refuse it); the other two segments work.
  expect(app.enabled(seg("srv_berth", "mystery", "always_allow"))).toBe(false);
  expect(app.enabled(seg("srv_berth", "mystery", "ask"))).toBe(true);
  expect(app.enabled(seg("srv_berth", "mystery", "deny"))).toBe(true);
  // A disabled registration is drawn, its tools cannot be changed.
  for (const value of ["ask", "always_allow", "deny"]) expect(app.enabled(seg("srv_fs", "read_file", value))).toBe(false);
});

test("without a signing client, on a device list that is behind or frozen, or for an offline machine, every control is disabled and values still show", async () => {
  const cases: Record<string, string>[] = [{ ops: "none" }, { conn: "behind" }, { conn: "frozen" }, { machine: "macbook" }];
  for (const params of cases) {
    const app = await launch(params);
    await app.waitFor("id:mcp-server:srv_berth");
    // The connection state arrives after the first paint.
    await app.waitUntil(() => !app.enabled(seg("srv_berth", "deploy", "deny")));
    for (const id of [...SEGMENTS, seg("srv_berth", "deploy", "ask"), "id:mcp-revoke:rule_list", "id:mcp-revoke:rule_delete"]) {
      expect(app.enabled(id)).toBe(false);
    }
    expect(chosen(app, "srv_berth", "list_services")).toEqual(["always_allow"]);
    expect(chosen(app, "srv_berth", "delete_service")).toEqual(["deny"]);
    app.dispose();
  }
});

test("a press on 禁止 signs the setting, and the value follows only the machine's inventory", async () => {
  const app = await ready({ publish: "never" });
  await app.press(seg("srv_berth", "deploy", "deny"));
  await app.waitFor("id:mcp-note:srv_berth:deploy");
  expect(sent(app)).toEqual([tool("srv_berth", "deploy", "deny")]);
  // The machine accepted the command, but its inventory has not changed: the page still shows what the machine reported.
  expect(chosen(app, "srv_berth", "deploy")).toEqual(["ask"]);
  expect(app.texts()).toContain(waitingNote);
  // The row cannot be pressed again while it waits; another row can.
  expect(app.enabled(seg("srv_berth", "deploy", "ask"))).toBe(false);
  expect(app.enabled(seg("srv_berth", "mystery", "deny"))).toBe(true);
  // The machine never confirms: the wait ends and says so, still without showing a new value.
  await app.clock!.runFor(MCP_CONFIRM_WAIT_MS + 1000);
  await app.waitFor(`text:${unconfirmedNote}`);
  expect(chosen(app, "srv_berth", "deploy")).toEqual(["ask"]);
  expect(app.enabled(seg("srv_berth", "deploy", "ask"))).toBe(true);
});

test("the new value appears when the machine publishes it, and the note goes", async () => {
  const app = await ready();
  await app.press(seg("srv_berth", "deploy", "deny"));
  await app.waitUntil(() => chosen(app, "srv_berth", "deploy")[0] === "deny");
  expect(app.shows("id:mcp-note:srv_berth:deploy")).toBe(false);
  // Back to 每次询问 is its own signed command, from the value now shown.
  await app.press(seg("srv_berth", "deploy", "ask"));
  await app.waitUntil(() => chosen(app, "srv_berth", "deploy")[0] === "ask");
  expect(sent(app)).toEqual([tool("srv_berth", "deploy", "deny"), tool("srv_berth", "deploy", "ask")]);
});

test("pressing the segment that is already raised signs nothing", async () => {
  const app = await ready();
  await app.press(seg("srv_berth", "deploy", "ask"));
  await app.press(seg("srv_berth", "delete_service", "deny"));
  expect(sent(app)).toEqual([]);
});

test("始终允许 asks first, names the server, the tool and the scope, and signs nothing until it is confirmed", async () => {
  const app = await ready({ publish: "never" });
  await app.press(seg("srv_berth", "deploy", "always_allow"));
  await app.waitFor("id:mcp-allow-dialog");
  expect(app.texts()).toContain("始终允许 berth 的 deploy？");
  for (const line of [
    "服务器 berth 的工具 deploy 以后不再询问你，直接执行",
    "范围：Mac mini 上的所有项目和线程",
    "它会改动数据",
  ]) expect(app.texts()).toContain(line);
  expect(sent(app)).toEqual([]);
  expect(chosen(app, "srv_berth", "deploy")).toEqual(["ask"]);
  // Cancel signs nothing and changes nothing.
  await app.press("id:mcp-allow-cancel");
  expect(app.shows("id:mcp-allow-dialog")).toBe(false);
  expect(sent(app)).toEqual([]);
  // Confirm signs the risk the person was shown.
  await app.press(seg("srv_berth", "deploy", "always_allow"));
  await app.waitFor("id:mcp-allow-dialog");
  await app.press("id:mcp-allow-confirm");
  await app.waitFor("id:mcp-note:srv_berth:deploy");
  expect(sent(app)).toEqual([tool("srv_berth", "deploy", "always_allow", { expectedRisk: "write" })]);
  expect(app.shows("id:mcp-allow-dialog")).toBe(false);
  // Accepted is not applied: the segment is still the machine's.
  expect(chosen(app, "srv_berth", "deploy")).toEqual(["ask"]);
  expect(app.texts()).toContain(waitingNote);
});

test("a project-level server's confirmation names the project, a destructive tool says so", async () => {
  const app = await ready();
  await app.press(seg("srv_pw", "navigate", "always_allow"));
  await app.waitFor("id:mcp-allow-dialog");
  expect(app.texts()).toContain("始终允许 playwright 的 navigate？");
  expect(app.texts()).toContain("范围：项目 pay-gateway");
  expect(app.texts().some(text => text.includes("prj_"))).toBe(false);
  await app.press("id:mcp-allow-cancel");
  await app.press(seg("srv_berth", "delete_service", "always_allow"));
  await app.waitFor("id:mcp-allow-dialog");
  expect(app.texts()).toContain("它是高风险工具，会删除或不可逆地改动数据");
  expect(sent(app)).toEqual([]);
});

test("a tool whose risk changed while the dialog was open replaces its text with the reason: the old risk never sits beside a confirm button", async () => {
  const app = await ready();
  await app.press(seg("srv_berth", "deploy", "always_allow"));
  await app.waitFor("id:mcp-allow-dialog");
  expect(app.texts()).toContain("它会改动数据");
  // The machine now classifies it as destructive: what was confirmed is not what it is.
  await app.keyboard.press("alt+k");
  await app.waitFor("id:mcp-allow-gone");
  expect(app.texts()).toContain(mcpFailureMessages.risk_changed);
  expect(app.texts()).not.toContain("它会改动数据");
  expect(app.texts().some(text => text.startsWith("服务器 berth 的工具 deploy"))).toBe(false);
  expect(app.shows("id:mcp-allow-confirm")).toBe(false);
  expect(sent(app)).toEqual([]);
  // Closing and asking again shows the tool as it is now.
  await app.press("id:mcp-allow-cancel");
  await app.press(seg("srv_berth", "deploy", "always_allow"));
  await app.waitFor("id:mcp-allow-dialog");
  expect(app.texts()).toContain("它是高风险工具，会删除或不可逆地改动数据");
  expect(app.shows("id:mcp-allow-confirm")).toBe(true);
});

test("a tool that is already always allowed when the person confirms says so, and signs nothing", async () => {
  const app = await ready();
  await app.press(seg("srv_berth", "deploy", "always_allow"));
  await app.waitFor("id:mcp-allow-dialog");
  await app.keyboard.press("alt+a");
  await app.waitUntil(() => chosen(app, "srv_berth", "deploy")[0] === "always_allow");
  await app.press("id:mcp-allow-confirm");
  await app.waitFor("id:mcp-allow-error");
  expect(app.texts()).toContain(mcpFailureMessages.already_set);
  expect(sent(app)).toEqual([]);
});

test("a confirmation opened for one machine does not sign for another that has the same registration ids", async () => {
  const app = await ready();
  await app.press(seg("srv_berth", "deploy", "always_allow"));
  await app.waitFor("id:mcp-allow-dialog");
  // Mac mini goes; the page moves to Studio, whose inventory has the same server and tool ids.
  await app.keyboard.press("alt+m");
  await app.waitUntil(() => !app.shows("id:mcp-allow-dialog"));
  await app.waitUntil(() => app.texts().includes("Studio"));
  expect(sent(app)).toEqual([]);
  expect(app.shows("id:mcp-allow-confirm")).toBe(false);
  // Studio's own deploy tool is untouched and can be asked about afresh, for Studio.
  expect(chosen(app, "srv_berth", "deploy")).toEqual(["ask"]);
  await app.press(seg("srv_berth", "deploy", "always_allow"));
  await app.waitFor("id:mcp-allow-dialog");
  expect(app.texts()).toContain("范围：Studio 上的所有项目和线程");
});

test("撤销 of an allow rule is one press: it signs the rule's id, and the row goes only when the inventory no longer lists it", async () => {
  const app = await ready({ publish: "never" });
  await app.press("id:mcp-revoke:rule_list");
  await app.waitFor("id:mcp-rule-note:rule_list");
  expect(sent(app)).toEqual([revokeCall("rule_list")]);
  expect(app.shows("id:mcp-revoke-dialog")).toBe(false);
  expect(app.shows("id:mcp-rule:rule_list")).toBe(true);
  expect(app.texts()).toContain(waitingNote);
  expect(app.enabled("id:mcp-revoke:rule_list")).toBe(false);
  expect(app.enabled("id:mcp-revoke:rule_logs")).toBe(true);
  // The tool the rule governs shows the machine's setting, not what a revoke is guessed to do to it.
  expect(chosen(app, "srv_berth", "list_services")).toEqual(["always_allow"]);
  const published = await ready();
  await published.press("id:mcp-revoke:rule_logs");
  await published.waitUntil(() => !published.shows("id:mcp-rule:rule_logs"));
  expect(published.shows("id:mcp-rule:rule_list")).toBe(true);
});

test("撤销 of a deny rule asks first: it names the rule, the server, the tool, the scope and what becomes possible, and signs only on confirm", async () => {
  const app = await ready({ publish: "never" });
  await app.press("id:mcp-revoke:rule_delete");
  await app.waitFor("id:mcp-revoke-dialog");
  expect(app.texts()).toContain("撤销“禁止”：berth 的 delete_service？");
  for (const line of [
    "规则：禁止 berth 的工具 delete_service",
    "范围：Mac mini 上的所有项目和线程",
    "撤销后它不再被禁止，回到每次询问；如果另有“始终允许”的规则，会按那条规则直接执行，不再询问你",
  ]) expect(app.texts()).toContain(line);
  expect(sent(app)).toEqual([]);
  // Cancel signs nothing.
  await app.press("id:mcp-revoke-cancel");
  expect(app.shows("id:mcp-revoke-dialog")).toBe(false);
  expect(sent(app)).toEqual([]);
  await app.press("id:mcp-revoke:rule_delete");
  await app.waitFor("id:mcp-revoke-dialog");
  await app.press("id:mcp-revoke-confirm");
  await app.waitFor("id:mcp-rule-note:rule_delete");
  expect(sent(app)).toEqual([revokeCall("rule_delete")]);
  expect(app.shows("id:mcp-revoke-dialog")).toBe(false);
  expect(app.shows("id:mcp-rule:rule_delete")).toBe(true);
  expect(chosen(app, "srv_berth", "delete_service")).toEqual(["deny"]);
});

test("撤销 of an ask rule asks first too, and says the forced prompt goes", async () => {
  const app = await ready();
  await app.press("id:mcp-revoke:rule_ask");
  await app.waitFor("id:mcp-revoke-dialog");
  expect(app.texts()).toContain("撤销“询问”：berth 的 deploy？");
  expect(app.texts().some(text => text.startsWith("撤销后它不再被强制每次询问"))).toBe(true);
  expect(sent(app)).toEqual([]);
  await app.press("id:mcp-revoke-confirm");
  await app.waitUntil(() => !app.shows("id:mcp-rule:rule_ask"));
  expect(sent(app)).toEqual([revokeCall("rule_ask")]);
});

test("a revoke confirmation whose rule changed meanwhile shows the reason and cannot be confirmed", async () => {
  const app = await ready();
  await app.press("id:mcp-revoke:rule_delete");
  await app.waitFor("id:mcp-revoke-dialog");
  // The machine drops the rule while the dialog is open (a newer inventory without it).
  await app.keyboard.press("alt+r");
  await app.waitFor("id:mcp-revoke-gone");
  expect(app.texts()).toContain(mcpFailureMessages.unknown_rule);
  expect(app.shows("id:mcp-revoke-confirm")).toBe(false);
  expect(sent(app)).toEqual([]);
});

test("a project-level registration whose project cannot be named offers neither 始终允许 nor revoking its deny rule", async () => {
  const app = await ready({ orphan: "1" });
  await app.waitFor("id:mcp-server:srv_o");
  expect(app.texts()).toContain("项目级 · 1 个工具");
  expect(app.texts().some(text => text.includes("prj_"))).toBe(false);
  await app.press(seg("srv_o", "go", "always_allow"));
  expect(app.shows("id:mcp-allow-dialog")).toBe(false);
  expect(app.enabled("id:mcp-revoke:rule_o")).toBe(false);
  // 禁止 only narrows and still works.
  expect(app.enabled(seg("srv_o", "go", "deny"))).toBe(true);
  expect(sent(app)).toEqual([]);
});

test("hostile names are drawn cleaned, long ones are cut in titles and buttons, and two servers of one name show their level", async () => {
  const app = await ready({ hostile: "1" });
  await app.waitFor("id:mcp-server:srv_h");
  const hidden = /[\u202a-\u202e\u2066-\u2069\u200b-\u200f]/;
  expect(app.texts().some(text => hidden.test(text))).toBe(false);
  expect(app.texts()).toContain("evil");
  // Two servers named "tools": a user-level and a project-level one, told apart in the rules.
  expect(app.texts()).toContain("用户级 · 在 Mac mini 上");
  expect(app.texts()).toContain("项目级 · pay-gateway");
  expect(app.shows("id:mcp-rule:rule_u")).toBe(true);
  expect(app.shows("id:mcp-rule:rule_p")).toBe(true);
  // The confirmation of a 256-character tool name: the title and the button are cut, the dialog stays whole and can be confirmed.
  await app.press(seg("srv_h", "long", "always_allow"));
  await app.waitFor("id:mcp-allow-dialog");
  expect(app.texts().some(text => text.startsWith("始终允许 evil 的 LLL") && text.endsWith("…？"))).toBe(true);
  expect(app.texts().some(text => text.startsWith("始终允许 LLL") && text.endsWith("…"))).toBe(true);
  expect(app.texts().every(text => [...text].length < 300)).toBe(true);
  expect(app.texts().some(text => text.includes("L".repeat(256)))).toBe(true);
  expect(app.shows("id:mcp-allow-confirm")).toBe(true);
  expect(app.enabled("id:mcp-allow-confirm")).toBe(true);
  expect(app.enabled("id:mcp-allow-cancel")).toBe(true);
});

test("a huge inventory draws its first rows, and shows all of them on request", async () => {
  const app = await ready({ huge: "1" });
  // 65 tools and 64 rules: more than a page opens by default, so the server starts closed; open it.
  await app.press("id:mcp-toggle:srv_berth");
  await app.waitFor("id:mcp-more:srv_berth");
  expect(app.shows("id:mcp-tool:srv_berth:bulk_0")).toBe(true);
  expect(app.shows("id:mcp-tool:srv_berth:bulk_59")).toBe(false);
  await app.press("id:mcp-more:srv_berth");
  expect(app.shows("id:mcp-tool:srv_berth:bulk_59")).toBe(true);
  expect(app.shows("id:mcp-more:srv_berth")).toBe(false);
  expect(app.shows("id:mcp-rule:rule_bulk_59")).toBe(false);
  await app.press("id:mcp-more-rules");
  expect(app.shows("id:mcp-rule:rule_bulk_59")).toBe(true);
  expect(app.shows("id:mcp-more-rules")).toBe(false);
});

test("a second press while a change is in flight is refused by the control, and signs nothing more", async () => {
  const app = await ready({ publish: "never" });
  await app.press(seg("srv_berth", "deploy", "deny"));
  await app.waitFor("id:mcp-note:srv_berth:deploy");
  await expect(app.press(seg("srv_berth", "deploy", "deny"))).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press(seg("srv_berth", "deploy", "always_allow"))).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(sent(app)).toEqual([tool("srv_berth", "deploy", "deny")]);
  // 撤销 likewise.
  await app.press("id:mcp-revoke:rule_list");
  await app.waitFor("id:mcp-rule-note:rule_list");
  await expect(app.press("id:mcp-revoke:rule_list")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(sent(app).length).toBe(2);
});

test("the confirm button cannot be pressed twice while its command is in flight", async () => {
  const app = await ready({ delay: "5000" });
  await app.press(seg("srv_berth", "deploy", "always_allow"));
  await app.waitFor("id:mcp-allow-dialog");
  await app.press("id:mcp-allow-confirm");
  await app.waitUntil(() => sent(app).length === 1);
  await expect(app.press("id:mcp-allow-confirm")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.clock!.runFor(5100);
  await app.waitUntil(() => !app.shows("id:mcp-allow-dialog"));
  expect(sent(app)).toEqual([tool("srv_berth", "deploy", "always_allow", { expectedRisk: "write" })]);
});

test("the keyboard drives the dialog: Escape and Enter on 取消 sign nothing, Enter or Space on the confirm button signs once", async () => {
  // Opened, the dialog's first Tab stop is 取消 and the second is the confirm button.
  const ask = async (app: App) => {
    await app.press(seg("srv_berth", "deploy", "always_allow"));
    await app.waitFor("id:mcp-allow-dialog");
  };
  const app = await ready({ publish: "never" });
  await ask(app);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:mcp-allow-dialog"));
  await ask(app);
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:mcp-allow-dialog"));
  expect(sent(app)).toEqual([]);
  for (const key of ["enter", "space"]) {
    const next = await ready({ publish: "never" });
    await ask(next);
    await next.keyboard.press("tab");
    await next.keyboard.press("tab");
    await next.keyboard.press(key);
    await next.waitUntil(() => sent(next).length === 1);
    expect(sent(next)).toEqual([tool("srv_berth", "deploy", "always_allow", { expectedRisk: "write" })]);
    expect(next.shows("id:mcp-allow-dialog")).toBe(false);
    next.dispose();
  }
});

const REFUSALS: [string, McpFailureKind][] = [
  ["stale_registration", "stale_registration"], ["not_found", "not_found"], ["unknown_rule", "unknown_rule"], ["risk_changed", "risk_changed"],
  ["unclassified_tool", "unclassified_tool"], ["config", "config_failed"], ["unsupported_setting", "unsupported_setting"],
  ["not_client", "not_client"], ["fork", "fork"], ["missing_checkpoint", "missing_checkpoint"], ["wrong_account", "wrong_account"],
  ["expired", "expired"], ["invalid", "invalid"], ["unavailable", "unavailable"], ["busy", "busy"], ["unsupported", "unsupported"],
  ["internal", "internal"], ["list_behind", "list_behind"], ["notsent", "not_sent"], ["disconnected", "disconnected"],
];

test("every refusal of a tool setting shows its own words next to the row, and the value stays the machine's", async () => {
  for (const [reply, kind] of REFUSALS) {
    const app = await ready({ reply });
    await app.press(seg("srv_berth", "deploy", "deny"));
    await app.waitFor("id:mcp-note:srv_berth:deploy");
    expect(app.texts()).toContain(mcpFailureMessages[kind]);
    expect(chosen(app, "srv_berth", "deploy")).toEqual(["ask"]);
    expect(app.texts()).not.toContain(waitingNote);
    app.dispose();
  }
});

test("every refusal of 撤销 shows its own words and the rule stays", async () => {
  for (const [reply, kind] of REFUSALS.slice(0, 4)) {
    const app = await ready({ reply });
    await app.press("id:mcp-revoke:rule_list");
    await app.waitFor("id:mcp-rule-note:rule_list");
    expect(app.texts()).toContain(mcpFailureMessages[kind]);
    expect(app.shows("id:mcp-rule:rule_list")).toBe(true);
    app.dispose();
  }
});

test("a refusal of 始终允许 is shown in the dialog, which can be retried when retrying can help", async () => {
  const app = await ready({ reply: "busy" });
  await app.press(seg("srv_berth", "deploy", "always_allow"));
  await app.waitFor("id:mcp-allow-dialog");
  await app.press("id:mcp-allow-confirm");
  await app.waitFor("id:mcp-allow-error");
  expect(app.texts()).toContain(mcpFailureMessages.busy);
  expect(app.shows("id:mcp-allow-confirm")).toBe(true);
  const refused = await ready({ reply: "unclassified_tool" });
  await refused.press(seg("srv_berth", "deploy", "always_allow"));
  await refused.waitFor("id:mcp-allow-dialog");
  await refused.press("id:mcp-allow-confirm");
  await refused.waitFor("id:mcp-allow-error");
  expect(refused.texts()).toContain(mcpFailureMessages.unclassified_tool);
  expect(refused.shows("id:mcp-allow-confirm")).toBe(false);
  // A fresh dialog does not inherit that refusal: the confirm button is back and no error is shown.
  await refused.press("id:mcp-allow-cancel");
  await refused.press(seg("srv_berth", "deploy", "always_allow"));
  await refused.waitFor("id:mcp-allow-dialog");
  expect(refused.shows("id:mcp-allow-confirm")).toBe(true);
  expect(refused.shows("id:mcp-allow-error")).toBe(false);
  expect(refused.shows("id:mcp-allow-cancel >> text:取消")).toBe(true);
});

test("no signed answer, or an indeterminate one, is uncertain: not success, not a plain failure, and the value is not changed", async () => {
  for (const reply of ["unknown", "indeterminate"]) {
    const app = await ready({ reply });
    await app.press(seg("srv_berth", "deploy", "deny"));
    await app.waitFor("id:mcp-note:srv_berth:deploy");
    expect(app.texts()).toContain(mcpFailureMessages.unknown);
    expect(chosen(app, "srv_berth", "deploy")).toEqual(["ask"]);
    expect(app.texts()).not.toContain(waitingNote);
    // A newer verified inventory settles it: the page then shows what the machine really holds.
    await app.keyboard.press("alt+n");
    await app.waitUntil(() => !app.shows("id:mcp-note:srv_berth:deploy"));
    expect(chosen(app, "srv_berth", "deploy")).toEqual(["ask"]);
    app.dispose();
  }
});

test("switching machines drops the notes of the first", async () => {
  const app = await ready({ reply: "busy" });
  await app.press(seg("srv_berth", "deploy", "deny"));
  await app.waitFor("id:mcp-note:srv_berth:deploy");
  await app.keyboard.press("alt+m");
  await app.waitUntil(() => !app.shows("id:mcp-note:srv_berth:deploy"));
});
