// Draft client-side shapes of the approval-mode system (modes, rules, scoped approvals). The contract and
// the policy engine are being written by the daemon side; until its TypeScript types land, the UI codes
// against these shapes and shows a piece only when the machine advertises it (`PermissionCaps`). Replace
// this file's types with the contract's when they merge; keep the names the UI imports.
import type { MachineId } from "./types";

/** 只读 / 需审批 / 自动编辑 / 完全放行, strictest first. Modes only narrow (AGENTS.md hard rule 4). */
export type PermissionMode = "read_only" | "approval_required" | "auto_edit" | "full_access";

export const PERMISSION_MODES: readonly PermissionMode[] = ["read_only", "approval_required", "auto_edit", "full_access"];

export const MODE_LABEL: Record<PermissionMode, string> = {
  read_only: "只读",
  approval_required: "需审批",
  auto_edit: "自动编辑",
  full_access: "完全放行",
};

export const MODE_RANK: Record<PermissionMode, number> = { read_only: 0, approval_required: 1, auto_edit: 2, full_access: 3 };

/** The strictest of the given modes: the effective mode under several caps. */
export function strictestMode(...modes: (PermissionMode | undefined)[]): PermissionMode {
  const known = modes.filter((m): m is PermissionMode => m !== undefined && m in MODE_RANK);
  return known.reduce((a, b) => (MODE_RANK[b] < MODE_RANK[a] ? b : a), "full_access" as PermissionMode);
}

export const isPermissionMode = (value: unknown): value is PermissionMode =>
  typeof value === "string" && Object.hasOwn(MODE_RANK, value);

export type RuleEffect = "allow" | "ask" | "deny";

/** Where a rule applies (docs/protocol.md §5.3, PR #401). "session" rules vanish with the session. */
export type RuleScope = "session" | "project" | "machine";

/** What an approval can be remembered as: once, a rule scope, or (MCP only) a server's read-only tools. */
export type ApprovalScope = "once" | RuleScope | "server_readonly";

/** A rule's pattern. Matching is exact on tokens: a command prefix never matches shell text. */
export type RulePattern =
  | { kind: "argv_prefix"; argv: string[] }
  | { kind: "path_glob"; glob: string }
  | { kind: "mcp_tool"; server: string; name: string };

export type RuleTarget =
  | { scope: "session"; thread: string }
  | { scope: "project"; project: string }
  | { scope: "machine" };

export type RuleInput = RuleTarget & { effect: RuleEffect; tool: string; pattern: RulePattern };

export type PermissionRule = RuleInput & {
  id: string;
  /** Edits and revokes name the exact revision they replace (`stale_rule` otherwise). */
  revision: number;
  machine: MachineId;
  /** Which client device created it, and when (ms). */
  source: { device: string; at: number };
};

/** An approval remembered for exactly the action it was given for. Created only by a signed approval, so it
 * has no pattern to show and no edit. */
export type RememberedPermissionRule = RuleTarget & {
  kind: "exact"; id: string; revision: 1; machine: MachineId; source: { device: string; at: number };
};

/** "Trust this server's read-only tools" (§5.10): derived by the writer, listed and revoked by its own id.
 * A client can never create or edit it. */
export type DerivedMcpPermissionRule = {
  scope: "machine"; kind: "server_readonly"; server: string; effect: "allow";
} & Pick<PermissionRule, "id" | "revision" | "machine" | "source">;

/** What the rule list returns: patterned rules, remembered exact approvals and derived MCP trust. */
export type ManagedPermissionRule = PermissionRule | RememberedPermissionRule | DerivedMcpPermissionRule;

/** Patterned rules are the only ones with an effect, a pattern and an edit. */
export const isPatternedRule = (rule: ManagedPermissionRule): rule is PermissionRule => !("kind" in rule);

/** What a rule does: remembered approvals and derived MCP trust always allow. */
export const ruleEffect = (rule: ManagedPermissionRule): RuleEffect => isPatternedRule(rule) ? rule.effect : "allow";

/** What a writer advertises per runtime in encrypted discovery (`permissionCaps`). Omitted modes and
 * scopes are not offered; `rules: false` means managed rules cannot be enforced there. */
export interface PermissionCaps {
  modes: readonly PermissionMode[];
  scopes: readonly ApprovalScope[];
  rules: boolean;
  /** The highest mode any thread on this machine may run in. */
  cap: PermissionMode;
}

/** Reads and changes permission state through signed commands (permission_mode_set, permission_rule_list /
 * _edit / _revoke). Optional on a DataSource: absent means this build or machine offers none of it and the
 * UI hides it. The new-thread default mode is an account setting (`settings.chat.defaultPermissionMode`),
 * not a machine one. */
export interface PermissionSource {
  /** What the machine advertises for a runtime; null when unknown (fails closed). */
  caps(machine: MachineId, runtime: string): PermissionCaps | null;
  /** Pages of 32 with an opaque cursor, only the requesting account's management view. */
  rules(machine: MachineId, cursor?: string): Promise<{ rules: readonly ManagedPermissionRule[]; next: string | null }>;
  /** Creates a rule (no `rule`) or replaces the named revision. A broader allow is an explicit edit. */
  editRule(machine: MachineId, input: RuleInput, replace?: { rule: string; revision: number }): Promise<PermissionRule>;
  revoke(machine: MachineId, rule: string, revision: number): Promise<void>;
  /** Idle threads only: `busy` while a run, pending approval or dispatch is in progress. */
  setMode(machine: MachineId, thread: string, mode: PermissionMode): Promise<PermissionMode>;
  subscribe(listener: () => void): () => void;
}

/** The text a person reads for a rule's pattern: Claude Code's syntax. */
export function patternText(rule: { tool: string; pattern: RulePattern }): string {
  const { pattern } = rule;
  if (pattern.kind === "argv_prefix") return `${rule.tool}(${pattern.argv.join(" ")}:*)`;
  if (pattern.kind === "path_glob") return `${rule.tool === "Read" ? "读取" : "编辑"} ${pattern.glob}`;
  return `${pattern.server}.${pattern.name}`;
}

/** The text a person reads for any rule kind. */
export function ruleText(rule: ManagedPermissionRule): string {
  if (isPatternedRule(rule)) return patternText(rule);
  return rule.kind === "exact" ? "精确批准" : `${rule.server} 的只读工具`;
}

/** Whether a runtime on a machine advertises a given piece; null caps (unknown) fail closed. */
export const offers = {
  mode: (caps: PermissionCaps | null, mode: PermissionMode) => !!caps && caps.modes.includes(mode) && MODE_RANK[mode] <= MODE_RANK[caps.cap],
  scope: (caps: PermissionCaps | null, scope: ApprovalScope) => !!caps && caps.scopes.includes(scope),
  rules: (caps: PermissionCaps | null) => !!caps?.rules,
};
