// What names a machine supplies may look like, and the confirmations of 始终允许 and of revoking a deny or ask rule (§5.10, hard rules 3
// and 4). No UI imports: the page tests are apps/client/McpSettings.test.tsx.
import { describe, expect, test } from "bun:test";
import {
  allowConfirmLabel, allowLines, allowRequest, allowTitle, capRows, clip, dialogHeight, displayName, revokeLines, revokeRequest, revokeTitle,
  revokeWidens, ROW_LIMIT, ruleRows, ruleTitle, ruleWhere, serverLevel, serverMark,
} from "../../apps/client/src/data/mcp-settings";
import type { McpServerSummary } from "../../apps/client/src/data/mcp-inventory";
import { berth, MINI, projectName, servers } from "./fixtures";

const BIDI = "\u202e\u202a\u202b\u202c\u202d\u2066\u2067\u2068\u2069";
const ZERO = "\u200b\u200c\u200d\u2060\ufeff\u200e\u200f\u061c";
const C1 = "\u0085\u009b\u0080";

describe("names a machine supplies are drawn safely", () => {
  test("bidi overrides and isolates, zero-width characters and C1 controls are removed, so a name cannot read as another one", () => {
    expect(displayName(`ber${BIDI}th`)).toBe("berth");
    expect(displayName(`ber${ZERO}th`)).toBe("berth");
    expect(displayName(`ber${C1}th`)).toBe("berth");
    expect(displayName("\u202egnp.exe")).toBe("gnp.exe");
    expect(displayName("a\n\tb")).toBe("a b");
    expect(displayName(`${BIDI}${ZERO}`)).toBe("（未命名）");
    expect(displayName("   ")).toBe("（未命名）");
  });

  test("a long name is cut with an ellipsis in titles and buttons, and kept whole in its body text", () => {
    const long = "x".repeat(256);
    const server: McpServerSummary = { ...berth, id: "srv_long", name: long, tools: [{ id: "t", name: long, risk: "write", setting: "ask" }] };
    const request = allowRequest([server], "srv_long", "t", { id: MINI.id, name: long }, projectName)!;
    expect(request.serverName).toBe(long);
    expect(allowTitle(request).length).toBeLessThan(80);
    expect(allowTitle(request)).toContain("…");
    expect(allowConfirmLabel(request).length).toBeLessThan(40);
    expect(clip(long, 10)).toBe("xxxxxxxxx…");
    expect(clip("short", 10)).toBe("short");
    expect([...clip("文".repeat(50), 20)].length).toBe(20);
    expect(allowLines(request)[0]).toContain(long);
    // The scope line clips the machine's name too.
    expect(allowLines(request)[1].length).toBeLessThan(80);
    // The dialog's height grows with what it holds instead of a fixed estimate.
    expect(dialogHeight(allowTitle(request), allowLines(request))).toBeGreaterThan(dialogHeight("始终允许 a 的 b？", ["短"]));
  });

  test("a hostile name is the cleaned name everywhere: title, button, body, revoke confirmation, rule row, mark", () => {
    const server: McpServerSummary = { ...berth, id: "srv_h", name: "be\u202erth", tools: [{ id: "t", name: "de\u202eploy\u200b", risk: "write", setting: "ask" }],
      rules: [{ id: "rule_h", decision: "deny", scope: "machine", tool: "t" }] };
    const request = allowRequest([server], "srv_h", "t", { id: MINI.id, name: "Mac\u2066 mini" }, projectName)!;
    const everything = [allowTitle(request), allowConfirmLabel(request), ...allowLines(request),
      revokeTitle(revokeRequest([server], "rule_h", MINI, projectName)!), ...revokeLines(revokeRequest([server], "rule_h", MINI, projectName)!),
      ...ruleRows([server]).flatMap(row => ruleTitle(row).map(part => part.text))].join("|");
    expect(everything).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u200b-\u200f]/);
    expect(everything).toContain("berth");
    expect(everything).toContain("deploy");
    expect(serverMark("\u202eab")).toBe("AB");
  });

  test("two servers of one name are told apart by their level, and a project-level one by its project", () => {
    const user: McpServerSummary = { ...berth, id: "srv_a", name: "tools", scope: "user" };
    const project: McpServerSummary = { ...berth, id: "srv_b", name: "tools", scope: "project", project: "prj_pay" };
    const rows = ruleRows([{ ...user, rules: [{ id: "r1", decision: "allow", scope: "machine", tool: "deploy" }] },
      { ...project, rules: [{ id: "r2", decision: "allow", scope: "project", tool: "deploy" }] }], projectName);
    expect(rows.map(row => ruleWhere(row, "Mac mini"))).toEqual(["用户级 · 在 Mac mini 上", "项目级 · pay-gateway"]);
    expect(ruleTitle(rows[0]!)).toEqual(ruleTitle(rows[1]!));
    expect(serverLevel(user, undefined)).toBe("用户级");
    expect(serverLevel(project, "pay-gateway")).toBe("项目级 · pay-gateway");
    expect(serverLevel(project, undefined)).toBe("项目级");
  });
});

describe("a project-level registration is only offered when its project can be named", () => {
  test("始终允许 is not offered for an unnamed project", () => {
    expect(allowRequest(servers, "srv_pw", "navigate", MINI, () => undefined)).toBeUndefined();
    expect(allowRequest(servers, "srv_pw", "navigate", MINI, projectName)?.projectName).toBe("pay-gateway");
  });

  test("revoking a deny or ask rule of an unnamed project is not offered either", () => {
    expect(revokeRequest(servers, "rule_pd", MINI, () => undefined)).toBeUndefined();
    expect(revokeLines(revokeRequest(servers, "rule_pd", MINI, projectName)!)[1]).toBe("范围：项目 pay-gateway");
  });
});

describe("revoking a deny or ask rule asks first", () => {
  test("only an allow rule is one press; deny and ask can widen what runs", () => {
    expect(revokeWidens("allow")).toBe(false);
    expect(revokeWidens("deny")).toBe(true);
    expect(revokeWidens("ask")).toBe(true);
  });

  test("a deny rule's confirmation names the rule, the server, the tool, the scope and what becomes possible", () => {
    const request = revokeRequest(servers, "rule_b", MINI, projectName)!;
    expect(request).toMatchObject({ machineId: MINI.id, rule: "rule_b", decision: "deny", server: "srv_berth", serverName: "berth", scope: "machine" });
    expect(revokeTitle(request)).toBe("撤销“禁止”：berth 的 delete_service？");
    expect(revokeLines(request)).toEqual([
      "规则：禁止 berth 的工具 delete_service",
      "范围：Mac mini 上的所有项目和线程",
      "撤销后它不再被禁止，回到每次询问；如果另有“始终允许”的规则，会按那条规则直接执行，不再询问你",
      "可以随时再把它设为“每次询问”或“禁止”",
    ]);
  });

  test("an ask rule says it lifts the forced prompt; a session rule says it is this session's; a whole-server rule says so", () => {
    const ask: McpServerSummary = { ...berth, rules: [{ id: "rule_ask", decision: "ask", scope: "session", tool: "deploy" }, { id: "rule_srv", decision: "deny", scope: "machine" }] };
    const request = revokeRequest([ask], "rule_ask", MINI, projectName)!;
    expect(revokeLines(request)[1]).toBe("范围：本会话");
    expect(revokeLines(request)[2]).toContain("不再被强制每次询问");
    expect(revokeTitle(request)).toBe("撤销“询问”：berth 的 deploy？");
    expect(revokeTitle(revokeRequest([ask], "rule_srv", MINI, projectName)!)).toBe("撤销“禁止”：berth 的所有工具？");
  });

  test("an allow rule and an unknown rule have no confirmation", () => {
    expect(revokeRequest(servers, "rule_a", MINI, projectName)).toBeUndefined();
    expect(revokeRequest(servers, "rule_zzz", MINI, projectName)).toBeUndefined();
  });

  test("a rule for a tool the inventory no longer lists says so and never shows the id", () => {
    const gone: McpServerSummary = { ...berth, tools: [], rules: [{ id: "rule_g", decision: "deny", scope: "machine", tool: "old_tool" }] };
    const request = revokeRequest([gone], "rule_g", MINI, projectName)!;
    expect(revokeTitle(request)).toBe("撤销“禁止”：berth 的一个工具？");
    expect(JSON.stringify([revokeTitle(request), ...revokeLines(request)])).not.toContain("old_tool");
  });
});

describe("huge inventories", () => {
  test("only the first rows are drawn until the person asks for all of them", () => {
    const rows = Array.from({ length: ROW_LIMIT + 30 }, (_, index) => index);
    expect(capRows(rows, false)).toEqual({ shown: rows.slice(0, ROW_LIMIT), hidden: 30 });
    expect(capRows(rows, true)).toEqual({ shown: rows, hidden: 0 });
    expect(capRows(rows.slice(0, ROW_LIMIT), false).hidden).toBe(0);
    expect(capRows([], false)).toEqual({ shown: [], hidden: 0 });
  });
});
