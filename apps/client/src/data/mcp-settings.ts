// Settings → 机器 → MCP: what the page may offer for one machine's MCP servers and what a refused change says (protocol §5.10, Desktop-MCP).
// Pure TypeScript with no UI imports, so `bun test` covers it from tests/client-mcp.
//
// The rules are the machine page's (data/machine-settings.ts), applied to the MCP commands:
//  - Everything shown is read from the machine's verified inventory (`mcpServers`). A command the machine accepted changes nothing on
//    screen: the verified inventory it publishes next does. There is no optimistic value.
//  - A control is enabled only when the machine advertised the inventory, this window can sign the command, the account connection is up
//    (a frozen or behind device list is not "connected") and the machine is reachable. Otherwise it is drawn disabled.
//  - 始终允许 widens what runs without asking. It is only ever a person's own press on a confirmation that names the server, the tool and
//    the scope, and it carries the risk the person saw (`expectedRisk`), so a tool that changed meanwhile is refused, not allowed.
//  - A refusal says what actually happened. A reply that never came is `unknown`, never success and never a plain failure.
import { editFailure, editFailureMessages, machineReachable, type EditFailureKind } from "./machine-settings";
import type { McpRisk, McpRuleSummary, McpServerSummary, McpToolSetting, McpToolSummary } from "./mcp-inventory";
import type { Machine } from "./types";

export type McpSettingValue = McpToolSummary["setting"];

/** The board's three segments, in its order. */
export const settingOptions: { value: McpSettingValue; label: string }[] = [
  { value: "ask", label: "每次询问" },
  { value: "always_allow", label: "始终允许" },
  { value: "deny", label: "禁止" },
];

/** What the tool does, from the machine's trusted classification (§5.10). */
export const riskLabels: Record<McpRisk, string> = {
  read: "只读",
  write: "会改动",
  destructive: "高风险",
  unclassified: "未分类",
};

export const statusBadges: Record<McpServerSummary["status"], { text: string; tone: "success" | "info" | "danger" | "neutral" }> = {
  connected: { text: "已连接", tone: "success" },
  needs_auth: { text: "需要登录", tone: "info" },
  failed: { text: "连接失败", tone: "danger" },
  disabled: { text: "已停用", tone: "neutral" },
};

export const decisionLabels: Record<McpRuleSummary["decision"], string> = { allow: "允许", deny: "禁止", ask: "询问" };
export const decisionTones: Record<McpRuleSummary["decision"], "success" | "danger" | "neutral"> = { allow: "success", deny: "danger", ask: "neutral" };

/** The board's line under the rules: why they are kept on the machine and why a delegated task never widens them. */
export const rulesFooter = "规则存在机器上，只能由你的设备签名修改；子任务在别的机器上运行时不继承这些规则（权限只收窄）。";
/** The board's line under the server list. Only what the contract says: bosund writes the change back, and tokens stay on the machine. */
export const serversFooter = "配置读自这台机器的 MCP 设置，改动由 bosund 写回。令牌只存在这台机器上。";

// ---- Which controls are offered -------------------------------------------------------------------------------------------

/** What this window can do, independent of any one machine. */
export type McpAbilities = {
  /** The account connection is up with a usable device list (not behind, not frozen, not reconnecting). */
  connected: boolean;
  /** The signed client commands this window has. */
  signs: { tool: boolean; revoke: boolean };
};

export type McpControls = {
  /** The verified inventory, when the machine advertised it. Absent: the page shows no MCP section at all. */
  servers?: readonly McpServerSummary[];
  /** `mcp_tool_setting` can be sent now (still subject to the server not being disabled, see `toolWritable`). */
  toolEnabled: boolean;
  /** `mcp_rule_revoke` can be sent now. */
  revokeEnabled: boolean;
};

export function mcpControls(machine: Machine, abilities: McpAbilities): McpControls {
  const servers = machine.mcpServers;
  const writable = abilities.connected && machineReachable(machine) && servers !== undefined;
  return {
    ...(servers && { servers }),
    toolEnabled: writable && abilities.signs.tool,
    revokeEnabled: writable && abilities.signs.revoke,
  };
}

/** A disabled registration is refused with `stale_registration`, so its tools are drawn but not changeable. */
export const toolWritable = (server: Pick<McpServerSummary, "status">): boolean => server.status !== "disabled";

/** An unclassified tool cannot be allowed always (`unclassified_tool`): that segment is not offered. */
export const settingOffered = (tool: Pick<McpToolSummary, "risk">, value: McpSettingValue): boolean =>
  value !== "always_allow" || tool.risk !== "unclassified";

/** The closed `mcp_tool_setting` payload for a pick; always_allow carries the risk the person saw. Undefined for an unclassified tool. */
export function toolSetting(tool: Pick<McpToolSummary, "risk">, value: McpSettingValue): McpToolSetting | undefined {
  if (value !== "always_allow") return { setting: value };
  return tool.risk === "unclassified" ? undefined : { setting: value, expectedRisk: tool.risk };
}

export const findServer = (servers: readonly McpServerSummary[] | undefined, id: string): McpServerSummary | undefined =>
  servers?.find(server => server.id === id);

export const findTool = (servers: readonly McpServerSummary[] | undefined, server: string, tool: string): McpToolSummary | undefined =>
  findServer(servers, server)?.tools.find(entry => entry.id === tool);

// ---- Names ----------------------------------------------------------------------------------------------------------------

/** Bidirectional controls and isolates, zero-width and invisible characters, C0 and C1 controls, line and paragraph separators. */
const HIDDEN = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb]", "gu");

/**
 * A name a machine supplied, made safe to draw: nothing that reorders text, hides it or acts as a control survives, so a name cannot
 * read as another one. The machine's name is data; it never becomes more than text.
 */
export function displayName(name: string): string {
  const clean = name.replace(/[\t\n\r\f\v\u2028\u2029]/g, " ").replace(HIDDEN, "").replace(/\s+/g, " ").trim();
  return clean || "（未命名）";
}

/** A name for a title, a button or an accessibility label: cut at `max` characters with an ellipsis. The full name stays in its row. */
export function clip(name: string, max: number): string {
  const characters = [...name];
  return characters.length <= max ? name : `${characters.slice(0, Math.max(1, max - 1)).join("")}…`;
}

// ---- Rows -----------------------------------------------------------------------------------------------------------------

/** "用户级", "项目级 · pay-gateway". A project is named, never shown by id; unnamed it is only "项目级". */
export function serverLevel(server: Pick<McpServerSummary, "scope">, projectName: string | undefined): string {
  return server.scope === "user" ? "用户级" : projectName ? `项目级 · ${clip(projectName, 40)}` : "项目级";
}

/** "用户级 · 6 个工具", "项目级 · pay-gateway · 6 个工具". */
export function serverSummary(server: McpServerSummary, projectName: string | undefined): string {
  return `${serverLevel(server, projectName)} · ${server.tools.length} 个工具`;
}

/** The mark in front of a server: its first letter or two, from its name. */
export function serverMark(name: string): string {
  const letters = [...displayName(name)].filter(char => /[\p{L}\p{N}]/u.test(char));
  return (letters.slice(0, 2).join("") || "·").toUpperCase();
}

/** A machine with few tools opens every server; a large one opens none, so the page does not draw hundreds of rows by default. */
export const OPEN_LIMIT = 24;
export const openByDefault = (servers: readonly McpServerSummary[]): boolean =>
  servers.reduce((sum, server) => sum + server.tools.length, 0) <= OPEN_LIMIT;

/** At most this many tools of one server, and this many rules, are drawn until the person asks for all of them. */
export const ROW_LIMIT = 50;
export function capRows<T>(rows: readonly T[], all: boolean): { shown: readonly T[]; hidden: number } {
  return all || rows.length <= ROW_LIMIT ? { shown: rows, hidden: 0 } : { shown: rows.slice(0, ROW_LIMIT), hidden: rows.length - ROW_LIMIT };
}

export type McpRuleRow = {
  id: string;
  server: { id: string; name: string; scope: McpServerSummary["scope"]; project?: string; level: string };
  decision: McpRuleSummary["decision"];
  scope: McpRuleSummary["scope"];
  /** The tool a rule names. `name` is absent when the inventory no longer lists it: the row says so, it never shows the id as a name. */
  tool?: { id: string; name?: string };
};

/** Every rule of every server, in the machine's order, with the names made safe to draw and each server's level. */
export function ruleRows(servers: readonly McpServerSummary[], projectName: (project: string) => string | undefined = () => undefined): McpRuleRow[] {
  return servers.flatMap(server => (server.rules ?? []).map((rule): McpRuleRow => {
    const named = rule.tool === undefined ? undefined : server.tools.find(tool => tool.id === rule.tool)?.name;
    return {
      id: rule.id,
      server: {
        id: server.id, name: displayName(server.name), scope: server.scope, level: serverLevel(server, server.scope === "project" ? projectName(server.project) : undefined),
        ...(server.scope === "project" && { project: server.project }),
      },
      decision: rule.decision, scope: rule.scope,
      ...(rule.tool !== undefined && { tool: { id: rule.tool, ...(named !== undefined && { name: displayName(named) }) } }),
    };
  }));
}

export type RuleText = { text: string; mono?: true };

/** "调用 berth 的 deploy": the tool in code type, the pieces apart (the row spaces them; a space at the end of a piece is not drawn). */
export function ruleTitle(row: McpRuleRow): RuleText[] {
  if (row.tool?.name !== undefined) return [{ text: "调用" }, { text: row.server.name, mono: true }, { text: "的" }, { text: row.tool.name, mono: true }];
  if (row.tool) return [{ text: "调用" }, { text: row.server.name, mono: true }, { text: "的一个工具（已不在清单中）" }];
  if (row.scope === "server_readonly") return [{ text: "信任" }, { text: row.server.name, mono: true }, { text: "的所有只读工具" }];
  return [{ text: "服务器" }, { text: row.server.name, mono: true }, { text: "的规则" }];
}

/** Where the rule applies, after the server's level, which already names a project: two servers of one name are told apart by it. */
export function ruleWhere(row: McpRuleRow, machineName: string): string {
  const scope = row.scope === "session" ? "本会话" : row.scope === "project" ? undefined : `在 ${clip(displayName(machineName), 40)} 上`;
  return scope === undefined ? row.server.level : `${row.server.level} · ${scope}`;
}

export const ruleLabel = (row: McpRuleRow): string => decisionLabels[row.decision];

export function ruleExists(servers: readonly McpServerSummary[] | undefined, rule: string): boolean {
  return !!servers?.some(server => server.rules?.some(entry => entry.id === rule));
}

export function findRule(servers: readonly McpServerSummary[] | undefined, rule: string): { server: McpServerSummary; rule: McpRuleSummary } | undefined {
  for (const server of servers ?? []) {
    const found = server.rules?.find(entry => entry.id === rule);
    if (found) return { server, rule: found };
  }
}

// ---- Confirmations --------------------------------------------------------------------------------------------------------

type Machine_ = { id: string; name: string };

/** The scope line of a confirmation. Undefined when a project-level registration's project cannot be named: nothing is offered then. */
function scopeLine(scope: McpServerSummary["scope"], machine: string, projectName: string | undefined): string | undefined {
  if (scope === "user") return `范围：${clip(machine, 40)} 上的所有项目和线程`;
  return projectName ? `范围：项目 ${clip(projectName, 60)}` : undefined;
}

export type AllowRequest = {
  /** The machine this confirmation was opened for: it signs for that one only. */
  machineId: string;
  /** The registration, tool and risk the person saw when they pressed. The command carries exactly these. */
  server: string;
  tool: string;
  risk: Exclude<McpRisk, "unclassified">;
  serverName: string;
  toolName: string;
  scope: "user" | "project";
  machineName: string;
  projectName?: string;
};

/**
 * Pressing 始终允许 on a tool as it is now. Undefined when it cannot be allowed: unclassified, gone, or a project-level registration
 * whose project cannot be named (the confirmation could not say where it applies).
 */
export function allowRequest(servers: readonly McpServerSummary[] | undefined, server: string, tool: string, machine: Machine_,
  projectName: (project: string) => string | undefined): AllowRequest | undefined {
  const entry = findServer(servers, server);
  const found = entry?.tools.find(candidate => candidate.id === tool);
  if (!entry || !found || found.risk === "unclassified") return;
  const name = entry.scope === "project" ? projectName(entry.project) : undefined;
  if (entry.scope === "project" && name === undefined) return;
  return {
    machineId: machine.id, server, tool, risk: found.risk, serverName: displayName(entry.name), toolName: displayName(found.name),
    scope: entry.scope, machineName: displayName(machine.name), ...(name !== undefined && { projectName: displayName(name) }),
  };
}

export const allowTitle = (request: AllowRequest): string => `始终允许 ${clip(request.serverName, 24)} 的 ${clip(request.toolName, 32)}？`;

/** What the confirmation says it does: which server, which tool, where, and what kind of tool it is. */
export function allowLines(request: AllowRequest): string[] {
  const where = scopeLine(request.scope, request.machineName, request.projectName) ?? "范围：这个服务器所属的项目";
  const what = request.risk === "read" ? "它是只读工具"
    : request.risk === "write" ? "它会改动数据" : "它是高风险工具，会删除或不可逆地改动数据";
  return [
    `服务器 ${request.serverName} 的工具 ${request.toolName} 以后不再询问你，直接执行`,
    where,
    what,
    "只对这一个工具生效。可以随时改回“每次询问”或“禁止”，也可以在权限规则里撤销",
  ];
}

export const allowConfirmLabel = (request: AllowRequest): string => `始终允许 ${clip(request.toolName, 24)}`;

/** A rule that can lift a block: only `deny` and `ask` rules need the confirmation, because revoking them can widen what runs. */
export const revokeWidens = (decision: McpRuleSummary["decision"]): decision is "deny" | "ask" => decision !== "allow";

export type RevokeRequest = {
  machineId: string;
  machineName: string;
  rule: string;
  decision: "deny" | "ask";
  server: string;
  serverName: string;
  scope: McpRuleSummary["scope"];
  /** The tool the rule names, as the inventory lists it. Absent: a rule for the whole server. */
  tool?: { id: string; name?: string };
  projectName?: string;
};

/**
 * Pressing 撤销 on a deny or ask rule. Undefined when nothing can be confirmed: the rule is not in the inventory, it is an allow (which
 * only narrows and is one press), or it belongs to a project-level registration whose project cannot be named.
 */
export function revokeRequest(servers: readonly McpServerSummary[] | undefined, rule: string, machine: Machine_,
  projectName: (project: string) => string | undefined): RevokeRequest | undefined {
  const found = findRule(servers, rule);
  if (!found || !revokeWidens(found.rule.decision)) return;
  const name = found.server.scope === "project" ? projectName(found.server.project) : undefined;
  if (found.server.scope === "project" && name === undefined) return;
  const tool = found.rule.tool === undefined ? undefined : found.server.tools.find(entry => entry.id === found.rule.tool);
  return {
    machineId: machine.id, machineName: displayName(machine.name), rule, decision: found.rule.decision, server: found.server.id,
    serverName: displayName(found.server.name), scope: found.rule.scope,
    ...(found.rule.tool !== undefined && { tool: { id: found.rule.tool, ...(tool && { name: displayName(tool.name) }) } }),
    ...(name !== undefined && { projectName: displayName(name) }),
  };
}

const revokeTarget = (request: RevokeRequest): string =>
  request.tool ? `${clip(request.serverName, 24)} 的${request.tool.name === undefined ? "一个工具" : ` ${clip(request.tool.name, 32)}`}` : `${clip(request.serverName, 24)} 的所有工具`;

export const revokeTitle = (request: RevokeRequest): string =>
  `撤销“${decisionLabels[request.decision]}”：${revokeTarget(request)}？`;

/** What the confirmation says it does: which rule, where it applies, and what becomes possible once it is gone. */
export function revokeLines(request: RevokeRequest): string[] {
  const target = request.tool
    ? `${request.serverName} 的${request.tool.name === undefined ? "一个工具（已不在清单中）" : `工具 ${request.tool.name}`}`
    : `服务器 ${request.serverName} 的所有工具`;
  const where = request.scope === "session" ? "范围：本会话"
    : request.scope === "project" ? `范围：项目 ${request.projectName ?? ""}`.trim()
    : `范围：${request.machineName} 上的所有项目和线程`;
  const becomes = request.decision === "deny"
    ? "撤销后它不再被禁止，回到每次询问；如果另有“始终允许”的规则，会按那条规则直接执行，不再询问你"
    : "撤销后它不再被强制每次询问；如果另有“始终允许”的规则，会按那条规则直接执行，不再询问你";
  return [`规则：${decisionLabels[request.decision]} ${target}`, where, becomes, "可以随时再把它设为“每次询问”或“禁止”"];
}

export const revokeConfirmLabel = "撤销这条规则";

/** A rough height for a dialog whose text wraps, so the modal is centred for what it holds. */
export function dialogHeight(title: string, lines: readonly string[]): number {
  const wrapped = (text: string, perLine: number) => Math.max(1, Math.ceil([...text].length / perLine));
  return 170 + wrapped(title, 16) * 26 + lines.reduce((sum, line) => sum + wrapped(line, 24) * 22 + 8, 0);
}

// ---- What a change is waiting for -----------------------------------------------------------------------------------------

/** A tool setting is confirmed when the verified inventory shows the requested value, or no longer has the tool to show. */
export function toolSettled(servers: readonly McpServerSummary[] | undefined, server: string, tool: string, setting: McpSettingValue): boolean {
  if (!findServer(servers, server)) return true;
  const found = findTool(servers, server, tool);
  return !found || found.setting === setting;
}

/** A revoke is confirmed when no verified record of that rule is left. */
export const ruleRevoked = (servers: readonly McpServerSummary[] | undefined, rule: string): boolean => !ruleExists(servers, rule);

/** How long a change waits for the machine's next inventory before the row says the machine has not confirmed. */
export const MCP_CONFIRM_WAIT_MS = 30_000;

export const waitingNote = "等待机器确认…";
export const unconfirmedNote = "机器还没有确认，显示的仍是它上次报告的设置。";

// ---- Refusals -------------------------------------------------------------------------------------------------------------

/** How a signed MCP change ended when it did not apply: the common kinds of the machine page plus the MCP reasons of §5.10. */
export type McpFailureKind = Exclude<EditFailureKind, "stale" | "bad_name"> |
  "stale_registration" | "not_found" | "unknown_rule" | "risk_changed" | "unclassified_tool" | "config_failed" | "unsupported_setting" |
  // Refused here before anything was signed (see ./mcp-guards.ts).
  "not_available" | "in_progress" | "already_set" | "needs_confirmation" | "rule_changed";

const MCP_REASONS: Record<string, McpFailureKind> = {
  stale_registration: "stale_registration", not_found: "not_found", unknown_rule: "unknown_rule", risk_changed: "risk_changed",
  unclassified_tool: "unclassified_tool", mcp_config_update_failed: "config_failed", unsupported_setting: "unsupported_setting",
};

const { bad_name: _name, ...commonMessages } = editFailureMessages;

export const mcpFailureMessages: Record<McpFailureKind, string> = {
  ...commonMessages,
  invalid: "机器认为这个请求无效，没有改动。服务器或工具可能已经变了，等它同步后再试。",
  expired: "命令已过期，没有改动，请重试。",
  unsupported: "这台机器不支持这个设置。",
  stale_registration: "这个服务器的登记已经变了或已停用，没有改动。设置会在机器同步后显示最新状态。",
  not_found: "机器上已经找不到这个工具，没有改动。",
  unknown_rule: "这条规则已经不存在，没有改动。",
  risk_changed: "这个工具的风险等级在你确认之后变了，没有改动。请按最新的风险等级重新确认。",
  unclassified_tool: "这个工具还没有分类，不能设为始终允许，没有改动。",
  config_failed: "机器没能把这个设置写入 MCP 配置，仍保持原来的设置或更严的设置。",
  unsupported_setting: "这个服务器不支持在这里设置权限，没有改动。",
  not_available: "现在不能发送：没有连接到账号服务，或这台机器不在线。没有改动。",
  in_progress: "上一次修改还在处理，等它结束再试。没有改动。",
  already_set: "这个工具已经是这个设置，没有改动。",
  needs_confirmation: "撤销“禁止”或“询问”规则要先确认，没有改动。",
  rule_changed: "这条规则在你确认之后变了，没有改动。请重新确认。",
};

type Thrown = { code?: unknown; result?: { outcome?: unknown; reason?: unknown } };

/**
 * Maps what a signed MCP command threw. A signed reply is a definite answer from the machine; without one, only the codes the client
 * raises before anything is sent are "not sent", and everything else, the wait running out included, is `unknown`: the machine may
 * have applied the change.
 */
export function mcpFailure(error: unknown): McpFailureKind {
  const { code, result } = (typeof error === "object" && error !== null ? error : {}) as Thrown;
  const reason = result && typeof result === "object" && result.outcome === "rejected" ? result.reason : code;
  if (typeof reason === "string" && Object.hasOwn(MCP_REASONS, reason)) return MCP_REASONS[reason]!;
  // An `invalid` with no signed reply is the client refusing a reply that did not parse (or, for ids the page itself read from the
  // verified inventory, nothing else): the command was delivered, so what happened to it is not known.
  if (!result && code === "invalid") return "unknown";
  const kind = editFailure(error);
  // `stale_revision` and the rename rule belong to other commands: neither is a reason an MCP command has.
  return kind.kind === "stale" || kind.kind === "bad_name" ? "failed" : kind.kind;
}
