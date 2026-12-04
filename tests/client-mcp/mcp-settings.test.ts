// Settings → 机器 → MCP (Desktop-MCP, protocol §5.10): which controls are offered for a machine, the bodies and confirmations they
// produce, what a change waits for, and what every refusal says. The module has no UI imports and apps/client is ignored by `bun test`
// (bunfig.toml), so this file lives here, where CI collects it. The page tests are in apps/client/McpSettings.test.tsx.
import { describe, expect, test } from "bun:test";
import {
  allowConfirmLabel, allowLines, allowRequest, allowTitle, capRows, clip, dialogHeight, displayName, findTool, mcpControls, mcpFailure,
  mcpFailureMessages, MCP_CONFIRM_WAIT_MS, openByDefault, OPEN_LIMIT, revokeLines, revokeRequest, revokeTitle, revokeWidens, ROW_LIMIT, ruleExists,
  ruleRevoked, ruleRows, ruleTitle, ruleWhere, serverLevel, serverMark, serverSummary, settingOffered, settingOptions, statusBadges, toolSettled,
  toolSetting, toolWritable, type McpAbilities, type McpFailureKind,
} from "../../apps/client/src/data/mcp-settings";
import type { McpServerSummary } from "../../apps/client/src/data/mcp-inventory";
import type { Machine } from "../../apps/client/src/data/types";

const berth: McpServerSummary = {
  id: "srv_berth", name: "berth", scope: "user", status: "connected",
  tools: [
    { id: "list_services", name: "list_services", risk: "read", setting: "always_allow" },
    { id: "deploy", name: "deploy", risk: "write", setting: "ask" },
    { id: "delete_service", name: "delete_service", risk: "destructive", setting: "deny" },
    { id: "mystery", name: "mystery", risk: "unclassified", setting: "ask" },
  ],
  rules: [
    { id: "rule_a", decision: "allow", scope: "machine", tool: "list_services" },
    { id: "rule_b", decision: "deny", scope: "machine", tool: "delete_service" },
    { id: "rule_c", decision: "allow", scope: "server_readonly" },
    { id: "rule_d", decision: "allow", scope: "session", tool: "deploy" },
  ],
};
const playwright: McpServerSummary = {
  id: "srv_pw", name: "playwright", scope: "project", project: "prj_pay", status: "failed",
  tools: [{ id: "navigate", name: "navigate", risk: "write", setting: "ask" }],
};
const github: McpServerSummary = { id: "srv_gh", name: "github", scope: "user", status: "needs_auth", tools: [] };
const filesystem: McpServerSummary = { id: "srv_fs", name: "filesystem", scope: "user", status: "disabled", tools: [{ id: "read_file", name: "read_file", risk: "read", setting: "ask" }] };
const servers = [berth, playwright, github, filesystem] as const;

const machine = (over: Partial<Machine> = {}): Machine => ({
  id: "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Mac mini", online: true, lastSeen: "刚刚", presenceUnknown: false, inventorySeq: 3,
  mcpServers: servers, ...over,
});
const abilities = (over: Partial<McpAbilities> = {}): McpAbilities => ({ connected: true, signs: { tool: true, revoke: true }, ...over });
const projectName = (id: string) => id === "prj_pay" ? "pay-gateway" : undefined;
const mini = { id: "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Mac mini" };

describe("which controls are offered", () => {
  test("a machine that advertised its servers, on a live connection, has the controls enabled", () => {
    expect(mcpControls(machine(), abilities())).toMatchObject({ toolEnabled: true, revokeEnabled: true, servers });
  });

  test("a machine that did not advertise mcpServers offers nothing: no servers, nothing enabled", () => {
    const controls = mcpControls(machine({ mcpServers: undefined }), abilities());
    expect(controls.servers).toBeUndefined();
    expect(controls.toolEnabled).toBe(false);
    expect(controls.revokeEnabled).toBe(false);
  });

  test("without a live account connection (behind, frozen, reconnecting) nothing that signs is enabled, the last verified servers still are known", () => {
    const controls = mcpControls(machine(), abilities({ connected: false }));
    expect(controls).toMatchObject({ toolEnabled: false, revokeEnabled: false });
    expect(controls.servers).toBe(servers);
  });

  test("an offline or presence-unknown machine takes no change", () => {
    for (const over of [{ online: false }, { presenceUnknown: true }]) {
      expect(mcpControls(machine(over), abilities())).toMatchObject({ toolEnabled: false, revokeEnabled: false });
    }
  });

  test("each command is enabled only when this window can sign it", () => {
    expect(mcpControls(machine(), abilities({ signs: { tool: false, revoke: true } }))).toMatchObject({ toolEnabled: false, revokeEnabled: true });
    expect(mcpControls(machine(), abilities({ signs: { tool: true, revoke: false } }))).toMatchObject({ toolEnabled: true, revokeEnabled: false });
  });

  test("a disabled registration is drawn but its tools cannot be changed (stale_registration)", () => {
    expect(toolWritable(filesystem)).toBe(false);
    expect(toolWritable(berth)).toBe(true);
    expect(toolWritable(github)).toBe(true);
  });

  test("an unclassified tool offers every segment but 始终允许", () => {
    const [unclassified, classified] = [berth.tools[3]!, berth.tools[1]!];
    expect(settingOptions.map(option => settingOffered(unclassified, option.value))).toEqual([true, false, true]);
    expect(settingOptions.map(option => settingOffered(classified, option.value))).toEqual([true, true, true]);
  });
});

describe("the segments and the bodies they sign", () => {
  test("the board's three segments, in its order and words", () => {
    expect(settingOptions).toEqual([
      { value: "ask", label: "每次询问" }, { value: "always_allow", label: "始终允许" }, { value: "deny", label: "禁止" },
    ]);
  });

  test("ask and deny sign only the setting; 始终允许 signs the risk that was shown", () => {
    expect(toolSetting({ risk: "write" }, "ask")).toEqual({ setting: "ask" });
    expect(toolSetting({ risk: "destructive" }, "deny")).toEqual({ setting: "deny" });
    expect(toolSetting({ risk: "read" }, "always_allow")).toEqual({ setting: "always_allow", expectedRisk: "read" });
    expect(toolSetting({ risk: "write" }, "always_allow")).toEqual({ setting: "always_allow", expectedRisk: "write" });
    expect(toolSetting({ risk: "destructive" }, "always_allow")).toEqual({ setting: "always_allow", expectedRisk: "destructive" });
  });

  test("an unclassified tool has no 始终允许 body at all", () => {
    expect(toolSetting({ risk: "unclassified" }, "always_allow")).toBeUndefined();
  });

  test("tools are found by registration and id; a replaced registration finds nothing", () => {
    expect(findTool(servers, "srv_berth", "deploy")?.risk).toBe("write");
    expect(findTool(servers, "srv_berth_old", "deploy")).toBeUndefined();
    expect(findTool(servers, "srv_berth", "gone")).toBeUndefined();
    expect(findTool(undefined, "srv_berth", "deploy")).toBeUndefined();
  });
});

describe("the 始终允许 confirmation names the server, the tool and the scope", () => {
  test("a user-level server: the machine, all its projects and threads", () => {
    const request = allowRequest(servers, "srv_berth", "deploy", mini, projectName)!;
    expect(request).toMatchObject({ machineId: mini.id, server: "srv_berth", tool: "deploy", risk: "write", serverName: "berth", toolName: "deploy", scope: "user", machineName: "Mac mini" });
    expect(allowTitle(request)).toBe("始终允许 berth 的 deploy？");
    expect(allowConfirmLabel(request)).toBe("始终允许 deploy");
    expect(allowLines(request)).toEqual([
      "服务器 berth 的工具 deploy 以后不再询问你，直接执行",
      "范围：Mac mini 上的所有项目和线程",
      "它会改动数据",
      "只对这一个工具生效。可以随时改回“每次询问”或“禁止”，也可以在权限规则里撤销",
    ]);
  });

  test("a project-level server: that project by name, never its id", () => {
    const request = allowRequest(servers, "srv_pw", "navigate", mini, projectName)!;
    expect(request.scope).toBe("project");
    expect(allowLines(request)[1]).toBe("范围：项目 pay-gateway");
  });

  test("a project-level server whose project cannot be named is not offered: the confirmation could not say where it applies", () => {
    expect(allowRequest(servers, "srv_pw", "navigate", mini, () => undefined)).toBeUndefined();
  });

  test("the risk line says what a destructive or read tool does", () => {
    expect(allowLines(allowRequest(servers, "srv_berth", "delete_service", mini, projectName)!)[2]).toBe("它是高风险工具，会删除或不可逆地改动数据");
    expect(allowLines(allowRequest(servers, "srv_berth", "list_services", mini, projectName)!)[2]).toBe("它是只读工具");
  });

  test("nothing to confirm for an unclassified tool, a replaced registration or a tool that is gone", () => {
    expect(allowRequest(servers, "srv_berth", "mystery", mini, projectName)).toBeUndefined();
    expect(allowRequest(servers, "srv_old", "deploy", mini, projectName)).toBeUndefined();
    expect(allowRequest(servers, "srv_berth", "gone", mini, projectName)).toBeUndefined();
    expect(allowRequest(undefined, "srv_berth", "deploy", mini, projectName)).toBeUndefined();
  });
});

describe("rows", () => {
  test("a server says its level, its project by name and its tool count", () => {
    expect(serverSummary(berth, undefined)).toBe("用户级 · 4 个工具");
    expect(serverSummary(playwright, "pay-gateway")).toBe("项目级 · pay-gateway · 1 个工具");
    expect(serverSummary(playwright, undefined)).toBe("项目级 · 1 个工具");
    expect(serverSummary(github, undefined)).toBe("用户级 · 0 个工具");
  });

  test("the four states of the board, as badges", () => {
    expect(statusBadges).toEqual({
      connected: { text: "已连接", tone: "success" }, needs_auth: { text: "需要登录", tone: "info" },
      failed: { text: "连接失败", tone: "danger" }, disabled: { text: "已停用", tone: "neutral" },
    });
  });

  test("the mark is the first letters of the name", () => {
    expect(serverMark("berth")).toBe("BE");
    expect(serverMark("  github ")).toBe("GI");
    expect(serverMark("x")).toBe("X");
    expect(serverMark("文件系统")).toBe("文件");
    expect(serverMark("--")).toBe("·");
  });

  test("a machine with few tools opens every server; a large one opens none", () => {
    expect(openByDefault(servers)).toBe(true);
    const many: McpServerSummary = { ...berth, tools: Array.from({ length: OPEN_LIMIT + 1 }, (_, index) => ({ id: `t${index}`, name: `t${index}`, risk: "read", setting: "ask" })) };
    expect(openByDefault([many])).toBe(false);
    expect(openByDefault([])).toBe(true);
  });

  test("rules are flattened in the machine's order, with the tool's name, and the server named", () => {
    const rows = ruleRows(servers);
    expect(rows.map(row => row.id)).toEqual(["rule_a", "rule_b", "rule_c", "rule_d"]);
    expect(rows[0]).toMatchObject({ decision: "allow", scope: "machine", tool: { id: "list_services", name: "list_services" }, server: { id: "srv_berth", name: "berth" } });
    expect(ruleRows([github])).toEqual([]);
  });

  test("a rule reads as what it lets or stops, and says where it applies", () => {
    const [allowTool, denyTool, readonly, session] = ruleRows(servers);
    expect(ruleTitle(allowTool!)).toEqual([{ text: "调用" }, { text: "berth", mono: true }, { text: "的" }, { text: "list_services", mono: true }]);
    expect(ruleTitle(denyTool!).map(part => part.text).join(" ")).toBe("调用 berth 的 delete_service");
    expect(ruleTitle(readonly!).map(part => part.text).join(" ")).toBe("信任 berth 的所有只读工具");
    expect(ruleWhere(allowTool!, "Mac mini")).toBe("用户级 · 在 Mac mini 上");
    expect(ruleWhere(session!, "Mac mini")).toBe("用户级 · 本会话");
    // A project-level server's level already names the project; a project-scope rule adds nothing to it.
    const project = ruleRows([{ ...playwright, rules: [{ id: "rule_p", decision: "allow", scope: "project", tool: "navigate" }] }], projectName)[0]!;
    expect(ruleWhere(project, "Mac mini")).toBe("项目级 · pay-gateway");
    expect(ruleWhere(ruleRows([{ ...playwright, rules: [{ id: "rule_p", decision: "allow", scope: "project" }] }])[0]!, "Mac mini")).toBe("项目级");
  });

  test("a rule whose tool the inventory no longer lists says so; the id is never shown as a name", () => {
    const row = ruleRows([{ ...berth, tools: [], rules: [{ id: "rule_x", decision: "allow", scope: "machine", tool: "old_tool" }] }])[0]!;
    expect(row.tool).toEqual({ id: "old_tool" });
    expect(ruleTitle(row).map(part => part.text).join(" ")).toBe("调用 berth 的一个工具（已不在清单中）");
    expect(JSON.stringify(ruleTitle(row))).not.toContain("old_tool");
  });

  test("a rule is there while the verified inventory lists it", () => {
    expect(ruleExists(servers, "rule_a")).toBe(true);
    expect(ruleExists(servers, "rule_zzz")).toBe(false);
    expect(ruleExists(undefined, "rule_a")).toBe(false);
  });
});

describe("what a change waits for", () => {
  test("a tool setting is confirmed only by the inventory showing the requested value", () => {
    expect(toolSettled(servers, "srv_berth", "deploy", "ask")).toBe(true);
    expect(toolSettled(servers, "srv_berth", "deploy", "deny")).toBe(false);
    expect(toolSettled(servers, "srv_berth", "deploy", "always_allow")).toBe(false);
    expect(toolSettled(servers, "srv_berth", "list_services", "always_allow")).toBe(true);
  });

  test("a tool or registration that is no longer in the inventory has nothing left to wait for", () => {
    expect(toolSettled(servers, "srv_berth", "gone", "deny")).toBe(true);
    expect(toolSettled(servers, "srv_old", "deploy", "deny")).toBe(true);
    expect(toolSettled(undefined, "srv_berth", "deploy", "deny")).toBe(true);
  });

  test("a revoke is confirmed only when no verified record of the rule is left", () => {
    expect(ruleRevoked(servers, "rule_a")).toBe(false);
    expect(ruleRevoked([{ ...berth, rules: berth.rules!.filter(rule => rule.id !== "rule_a") }], "rule_a")).toBe(true);
  });

  test("the wait is half a minute, like the machine page's", () => {
    expect(MCP_CONFIRM_WAIT_MS).toBe(30_000);
  });
});

describe("refusals", () => {
  const signed = (reason: string) => Object.assign(new Error(reason), { code: reason, result: { outcome: "rejected", reason } });

  test("every MCP reason of §5.10 has its own kind and its own words", () => {
    const cases: [string, McpFailureKind][] = [
      ["stale_registration", "stale_registration"], ["not_found", "not_found"], ["unknown_rule", "unknown_rule"], ["risk_changed", "risk_changed"],
      ["unclassified_tool", "unclassified_tool"], ["mcp_config_update_failed", "config_failed"], ["unsupported_setting", "unsupported_setting"],
    ];
    for (const [reason, kind] of cases) expect(mcpFailure(signed(reason))).toBe(kind);
    const words = cases.map(([, kind]) => mcpFailureMessages[kind]);
    expect(new Set(words).size).toBe(cases.length);
  });

  test("the common refusals of a signed command keep the machine page's kinds", () => {
    const cases: [string, McpFailureKind][] = [
      ["not_client", "not_client"], ["fork", "fork"], ["missing_checkpoint", "missing_checkpoint"], ["list_behind", "list_behind"],
      ["wrong_account", "wrong_account"], ["expired", "expired"], ["invalid", "invalid"], ["unavailable", "unavailable"], ["busy", "busy"],
      ["unsupported_op", "unsupported"], ["internal_error", "internal"],
    ];
    for (const [reason, kind] of cases) expect(mcpFailure(signed(reason))).toBe(kind);
  });

  test("a refusal that is not an MCP reason (a stale revision, an unknown word) is a plain failure, not another command's wording", () => {
    expect(mcpFailure(signed("stale_revision"))).toBe("failed");
    expect(mcpFailure(signed("something_new"))).toBe("failed");
  });

  test("an indeterminate result, the wait running out and a reply the client could not read are all uncertain", () => {
    expect(mcpFailure(Object.assign(new Error("delivery_unknown"), { code: "delivery_unknown", result: { outcome: "indeterminate", reason: "delivery_unknown" } }))).toBe("unknown");
    expect(mcpFailure(Object.assign(new Error("expired"), { code: "expired" }))).toBe("unknown");
    expect(mcpFailure(Object.assign(new Error("invalid"), { code: "invalid" }))).toBe("unknown");
    expect(mcpFailure(new Error("socket reset"))).toBe("unknown");
    expect(mcpFailure(undefined)).toBe("unknown");
  });

  test("only what the client raised before anything left is 'not sent'", () => {
    for (const code of ["not_sent", "mailbox_full", "closed", "too_large"]) expect(mcpFailure(Object.assign(new Error(code), { code }))).toBe("not_sent");
    expect(mcpFailure(Object.assign(new Error("unavailable"), { code: "unavailable" }))).toBe("disconnected");
    expect(mcpFailure(Object.assign(new Error("fork"), { code: "fork" }))).toBe("fork");
    expect(mcpFailure(Object.assign(new Error("list_behind"), { code: "list_behind" }))).toBe("list_behind");
  });

  test("the uncertain wording says not to take it as saved; no wording claims a success", () => {
    expect(mcpFailureMessages.unknown).toContain("不确定");
    expect(mcpFailureMessages.unknown).toContain("不要当作已保存");
    for (const text of Object.values(mcpFailureMessages)) expect(text).not.toMatch(/^已(保存|更新|撤销|设置)/);
  });

  test("a refusal about a tool or rule never leaks a token, a code or an id into its words", () => {
    for (const text of Object.values(mcpFailureMessages)) {
      expect(text).not.toMatch(/(srv|rule|prj|dev)_/);
      expect(text).not.toMatch(/token|令牌值|code=/i);
    }
  });
});
