import { ProtocolError } from "./errors.ts";

export const PERMISSION_MODES = ["read_only", "approval_required", "auto_edit", "full_access"] as const;
export const MAX_PERMISSION_RULES = 256;
const effects = ["allow", "ask", "deny"] as const;
const scopes = ["once", "session", "project", "machine", "server_readonly"] as const;

export type PermissionMode = typeof PERMISSION_MODES[number];
export type RuleEffect = typeof effects[number];
export type PermissionApprovalScope = typeof scopes[number];
export type RuleScope = Exclude<PermissionApprovalScope, "once" | "server_readonly">;
export type RulePattern =
  | { kind: "argv_prefix"; argv: string[] }
  | { kind: "path_glob"; glob: string }
  | { kind: "mcp_tool"; server: string; name: string };
export type RuleTarget =
  | { scope: "session"; thread: string; project?: never }
  | { scope: "project"; project: string; thread?: never }
  | { scope: "machine"; project?: never; thread?: never };
export type RuleInput = RuleTarget & { effect: RuleEffect; tool: string; pattern: RulePattern };
export type PermissionRule = RuleInput & {
  id: string;
  revision: number;
  machine: string;
  source: { device: string; at: number };
};
export type RememberedPermissionRule = RuleTarget & {
  kind: "exact";
  id: string;
  revision: 1;
  machine: string;
  source: { device: string; at: number };
};
export type DerivedMcpPermissionRule = {
  scope: "machine"; kind: "server_readonly"; server: string; effect: "allow";
} & Pick<PermissionRule, "id" | "revision" | "machine" | "source">;
export type ManagedPermissionRule = PermissionRule | RememberedPermissionRule | DerivedMcpPermissionRule;
export type PermissionCaps = {
  modes: PermissionMode[];
  scopes: PermissionApprovalScope[];
  rules: boolean;
  cap: PermissionMode;
};
export type PermissionResult =
  | { mode: PermissionMode }
  | { rules: ManagedPermissionRule[]; next: string | null }
  | { rule: PermissionRule }
  | { revoked: string };

export type PermissionCommand =
  | { op: "permission_mode_set"; thread: string; mode: PermissionMode }
  | { op: "permission_rule_list"; cursor?: string }
  | ({ op: "permission_rule_edit" } & RuleInput & (
      { rule?: never; ifRevision?: never } | { rule: string; ifRevision: number }
    ))
  | { op: "permission_rule_revoke"; rule: string; ifRevision: number };

export const PERMISSION_CLIENT_OPS: ReadonlySet<string> = new Set([
  "permission_mode_set", "permission_rule_list", "permission_rule_edit", "permission_rule_revoke",
]);

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function normalizePermissionMode(value: unknown): PermissionMode | undefined {
  return value === "auto" ? "auto_edit" : value === "approval-required" ? "approval_required" : isOneOf(PERMISSION_MODES, value) ? value : undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function hasOnly(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

function isId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}

function isCursor(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRevision(value: unknown): value is number {
  return isCount(value) && value > 0;
}

function isArg(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && !value.includes("\0");
}

function isGlob(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && !/[\\\p{Cc}\p{Cf}]/u.test(value) &&
    !/^[A-Za-z]:/.test(value) && value.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function readPattern(raw: unknown): RulePattern | undefined {
  const value = object(raw);
  if (!value) return;
  const { kind, argv, glob, server, name } = value;
  if (kind === "argv_prefix" && hasOnly(value, "kind", "argv") &&
      Array.isArray(argv) && argv.length > 0 && argv.length <= 32 && argv[0] !== "" && argv.every(isArg)) {
    return { kind, argv };
  }
  if (kind === "path_glob" && hasOnly(value, "kind", "glob") && isGlob(glob)) return { kind, glob };
  if (kind === "mcp_tool" && hasOnly(value, "kind", "server", "name") && isId(server) && isId(name)) {
    return { kind, server, name };
  }
}

function readTarget(value: Record<string, unknown>): RuleTarget | undefined {
  const { scope, thread, project } = value;
  if (scope === "session" && isId(thread) && project === undefined) return { scope, thread };
  if (scope === "project" && isId(project) && thread === undefined) return { scope, project };
  if (scope === "machine" && thread === undefined && project === undefined) return { scope };
}

const fileRuleTools = ["Read", "Glob", "Grep", "LS", "Edit", "MultiEdit", "Write", "NotebookEdit", "Delete", "Rename", "Chmod", "Symlink"];

function matchesTool(tool: string, pattern: RulePattern): boolean {
  switch (pattern.kind) {
    case "argv_prefix": return tool === "Bash";
    case "path_glob": return fileRuleTools.includes(tool);
    case "mcp_tool": return tool === pattern.name;
  }
}

function readRuleInput(value: Record<string, unknown>): RuleInput | undefined {
  const { effect, tool } = value;
  const pattern = readPattern(value.pattern);
  const target = readTarget(value);
  if (isOneOf(effects, effect) && typeof tool === "string" && pattern && matchesTool(tool, pattern) && target) return { ...target, effect, tool, pattern };
}

const ruleInputFields = ["effect", "tool", "pattern", "scope", "project", "thread"];

export function parsePermissionCommand(body: Record<string, unknown>): PermissionCommand {
  const { op, thread, mode, cursor, rule, ifRevision } = body;
  const normalizedMode = normalizePermissionMode(mode);
  if (op === "permission_mode_set" && hasOnly(body, "op", "thread", "mode") &&
      isId(thread) && normalizedMode) return { op, thread, mode: normalizedMode };
  if (op === "permission_rule_list" && hasOnly(body, "op", "cursor")) {
    if (cursor === undefined) return { op };
    if (isCursor(cursor)) return { op, cursor };
  }
  if (op === "permission_rule_edit" && hasOnly(body, "op", "rule", "ifRevision", ...ruleInputFields)) {
    const input = readRuleInput(body);
    if (input && rule === undefined && ifRevision === undefined) return { op, ...input };
    if (input && isId(rule) && isRevision(ifRevision)) return { op, ...input, rule, ifRevision };
  }
  if (op === "permission_rule_revoke" && hasOnly(body, "op", "rule", "ifRevision") &&
      isId(rule) && isRevision(ifRevision)) return { op, rule, ifRevision };
  throw new ProtocolError("invalid", "invalid permission command");
}

function readRule(raw: unknown): PermissionRule | undefined {
  const value = object(raw);
  if (!value || !hasOnly(value, "id", "revision", "machine", "source", ...ruleInputFields)) return;
  const { id, revision, machine } = value;
  const source = object(value.source);
  const input = readRuleInput(value);
  if (input && isId(id) && isRevision(revision) && isId(machine) &&
      source && hasOnly(source, "device", "at") && isId(source.device) && isCount(source.at)) {
    return { ...input, id, revision, machine, source: { device: source.device, at: source.at } };
  }
}

function readRememberedRule(raw: unknown): RememberedPermissionRule | undefined {
  const value = object(raw);
  if (!value || !hasOnly(value, "kind", "id", "revision", "machine", "source", "scope", "project", "thread")) return;
  const { kind, id, revision, machine } = value;
  const target = readTarget(value);
  const source = object(value.source);
  if (kind === "exact" && typeof id === "string" && /^exact_[a-z2-7]{26}$/.test(id) &&
      revision === 1 && isId(machine) && target && source && hasOnly(source, "device", "at") &&
      isId(source.device) && isCount(source.at)) {
    return { ...target, kind, id, revision, machine, source: { device: source.device, at: source.at } };
  }
}

function readDerivedMcpRule(raw: unknown): DerivedMcpPermissionRule | undefined {
  const value = object(raw);
  if (!value || !hasOnly(value, "kind", "scope", "effect", "server", "id", "revision", "machine", "source")) return;
  const { kind, scope, effect, server, id, revision, machine } = value;
  const source = object(value.source);
  if (kind === "server_readonly" && scope === "machine" && effect === "allow" && isId(server) &&
      isId(id) && isRevision(revision) && isId(machine) && source && hasOnly(source, "device", "at") &&
      isId(source.device) && isCount(source.at)) {
    return { kind, scope, effect, server, id, revision, machine, source: { device: source.device, at: source.at } };
  }
}

export function readPermissionResult(raw: unknown): PermissionResult | undefined {
  const value = object(raw);
  if (!value) return;
  if (hasOnly(value, "mode") && isOneOf(PERMISSION_MODES, value.mode)) return { mode: value.mode };
  if (hasOnly(value, "revoked") && isId(value.revoked)) return { revoked: value.revoked };
  if (hasOnly(value, "rule")) {
    const rule = readRule(value.rule);
    if (rule) return { rule };
  }
  if (hasOnly(value, "rules", "next") && Array.isArray(value.rules) && value.rules.length <= 32 &&
      (value.next === null || isCursor(value.next))) {
    const rules: ManagedPermissionRule[] = [];
    for (const entry of value.rules) {
      const rule = readRule(entry) ?? readRememberedRule(entry) ?? readDerivedMcpRule(entry);
      if (!rule) return;
      rules.push(rule);
    }
    return { rules, next: value.next };
  }
}

function uniqueMembers<T extends string>(members: readonly T[], raw: unknown): raw is T[] {
  return Array.isArray(raw) && raw.length <= members.length &&
    new Set(raw).size === raw.length && raw.every(value => isOneOf(members, value));
}

export function readPermissionCaps(raw: unknown): PermissionCaps | undefined {
  const value = object(raw);
  if (!value || !hasOnly(value, "modes", "scopes", "rules", "cap")) return;
  const { modes, scopes: offeredScopes, rules, cap } = value;
  if (uniqueMembers(PERMISSION_MODES, modes) && uniqueMembers(scopes, offeredScopes) &&
      typeof rules === "boolean" && isOneOf(PERMISSION_MODES, cap) &&
      modes.every(mode => PERMISSION_MODES.indexOf(mode) <= PERMISSION_MODES.indexOf(cap))) {
    return { modes, scopes: offeredScopes, rules, cap };
  }
}
