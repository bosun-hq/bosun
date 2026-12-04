import type { Database } from "bun:sqlite";
import { canonicalize, sha256 } from "@bosun/crypto";
import { base32 } from "@bosun/identity";
import { parsePermissionCommand, type CommandEnvelope, type PermissionCommand, type PermissionRule } from "@bosun/protocol";
import type { ApprovalPolicyRule } from "./approval-policy.ts";
import type { OpenedCommand } from "./identity.ts";

export interface ApprovalRuleContext {
  project?: string;
  thread?: string;
  /** Daemon-owned native session identity including generation. */
  session?: string;
}

export type VersionedApprovalRule = PermissionRule;
type RuleMutation = Extract<PermissionCommand, { op: "permission_rule_edit" | "permission_rule_revoke" }>;
type RuleEdit = Extract<RuleMutation, { op: "permission_rule_edit" }>;

function parseMutation(opened: OpenedCommand): RuleMutation | undefined {
  const { ckpt: _checkpoint, ...body } = opened.body;
  try {
    const command = parsePermissionCommand(body);
    if (command.op === "permission_rule_revoke" ||
        (command.op === "permission_rule_edit" && command.pattern.kind !== "mcp_tool")) return command;
  } catch {
    // Malformed signed bodies never create rules.
  }
}

export interface ApprovalPolicyStoreOptions {
  owner: string;
  /** Machine identity openCommand verifies the signature, active device and checkpoint. */
  openCommand(authorization: CommandEnvelope): OpenedCommand;
  openHistoricalCommand?(authorization: CommandEnvelope): OpenedCommand;
  canCreate?(): boolean;
  sessionForThread(thread: string): string | undefined;
  projectIdentity(project: string): string | undefined;
  /** Reject rules the local execution paths cannot mediate. */
  supports(rule: ApprovalPolicyRule): boolean;
  now?: () => number;
}

type RuleRow = {
  id: string;
  rule: string;
  authorization: string;
  binding: string | null;
};

type ApplyResult =
  | { status: "applied"; rule?: VersionedApprovalRule; revoked?: string }
  | { status: "invalid_authorization" | "invalid_target" | "unsupported" | "unknown_rule" | "stale_rule" | "too_large" };

const RULE_PAGE_BYTES = 48 * 1024;
const ruleBytes = (rule: VersionedApprovalRule): number => Buffer.byteLength(JSON.stringify(rule)) + 1;

const SCHEMA = `(
  id TEXT PRIMARY KEY,
  project TEXT,
  thread TEXT,
  rule TEXT NOT NULL,
  authorization TEXT NOT NULL,
  binding TEXT
) STRICT`;

function ruleId(authorization: CommandEnvelope): string {
  const { from, to, id } = authorization;
  return "rule_" + base32(sha256(new TextEncoder().encode(
    "bosun/permission-rule/v0\0" + canonicalize({ from, to, id }),
  ))).slice(0, 26);
}

function sameTarget(left: ApprovalPolicyRule, right: ApprovalPolicyRule): boolean {
  return left.scope === right.scope && left.thread === right.thread && left.project === right.project;
}

function projectRule(opened: OpenedCommand, body: RuleEdit, at: number): VersionedApprovalRule {
  const { op: _op, rule, ifRevision, ...input } = body;
  return {
    ...input,
    id: rule ?? ruleId(opened.envelope),
    revision: (ifRevision ?? 0) + 1,
    machine: opened.envelope.to,
    source: { device: opened.sender.device, at },
  };
}

/**
 * Run apply in the command ledger's transaction. Rules are rechecked against
 * the verified device list and the live project/session binding before use.
 */
export class ApprovalPolicyStore {
  constructor(private readonly db: Database, private readonly options: ApprovalPolicyStoreOptions) {
    db.run("CREATE TABLE IF NOT EXISTS approval_policy_rules " + SCHEMA);
    db.run("CREATE TEMP TABLE IF NOT EXISTS approval_session_rules " + SCHEMA);
  }

  private open(authorization: CommandEnvelope): OpenedCommand | undefined {
    try {
      const opened = this.options.openCommand(authorization);
      if (opened.sender.role === "client" && opened.sender.revokedSeq === undefined &&
        opened.envelope.to === this.options.owner) return opened;
    } catch {
      // A malformed or revoked authorization cannot approve a tool call.
    }
  }

  private binding(rule: ApprovalPolicyRule): string | null | undefined {
    if (rule.scope === "session") return this.options.sessionForThread(rule.thread!);
    if (rule.scope === "project") return this.options.projectIdentity(rule.project!);
    return null;
  }

  private read(row: RuleRow, requireCurrent: boolean, forEnforcement = false): VersionedApprovalRule | undefined {
    try {
      const rule = JSON.parse(row.rule) as VersionedApprovalRule;
      const authorization = JSON.parse(row.authorization) as CommandEnvelope;
      const opened = (!forEnforcement && this.options.openHistoricalCommand?.(authorization)) || this.open(authorization);
      if (!opened || opened.sender.role !== "client" || opened.envelope.to !== this.options.owner) return;
      const body = parseMutation(opened);
      if (rule.id !== row.id || !Number.isSafeInteger(rule.source.at) ||
        !Number.isSafeInteger(rule.revision) || rule.revision < 1) return;
      if (body?.op !== "permission_rule_edit" ||
          canonicalize(projectRule(opened, body, rule.source.at)) !== canonicalize(rule)) return;
      if (requireCurrent && row.binding !== this.binding(rule)) return;
      return rule;
    } catch {
      // A corrupt record has no effect.
    }
  }

  apply(authorization: CommandEnvelope): ApplyResult {
    const opened = this.open(authorization);
    if (!opened) return { status: "invalid_authorization" };
    const command = parseMutation(opened);
    if (!command) return { status: "invalid_authorization" };
    const expected = command.ifRevision;
    if (expected === Number.MAX_SAFE_INTEGER) return { status: "invalid_authorization" };
    const id = command.rule ?? ruleId(opened.envelope);

    return this.db.transaction((): ApplyResult => {
      const existing = this.db.query<RuleRow, [string, string]>(`
        SELECT id, rule, authorization, binding FROM approval_policy_rules WHERE id = ?
        UNION ALL SELECT id, rule, authorization, binding FROM approval_session_rules WHERE id = ?
      `).get(id, id);
      const previous = existing ? this.read(existing, false) : undefined;
      if (expected !== undefined && !existing) return { status: "unknown_rule" };
      if (existing && (!previous || expected !== previous.revision)) return { status: "stale_rule" };

      if (command.op === "permission_rule_revoke") {
        this.db.run("DELETE FROM approval_policy_rules WHERE id = ?", [id]);
        this.db.run("DELETE FROM approval_session_rules WHERE id = ?", [id]);
        return { status: "applied", revoked: id };
      }

      const rule = projectRule(opened, command, (this.options.now ?? Date.now)());
      const binding = this.binding(rule);
      if (binding === undefined || (previous && (!sameTarget(previous, rule) || existing?.binding !== binding))) {
        return { status: "invalid_target" };
      }
      if (!existing && this.options.canCreate?.() === false) return { status: "too_large" };
      if (ruleBytes(rule) > RULE_PAGE_BYTES || !this.options.supports(rule)) return { status: "unsupported" };

      const table = rule.scope === "session" ? "approval_session_rules" : "approval_policy_rules";
      this.db.run(`INSERT INTO ${table} (id, project, thread, rule, authorization, binding)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET rule=excluded.rule, authorization=excluded.authorization`,
      [id, rule.project ?? null, rule.thread ?? null, JSON.stringify(rule), JSON.stringify(authorization), binding]);
      return { status: "applied", rule };
    }).immediate();
  }

  list(context: ApprovalRuleContext): VersionedApprovalRule[] {
    const rows = this.db.query<RuleRow, [string | null, string | null, string | null]>(`
      SELECT id, rule, authorization, binding FROM approval_policy_rules WHERE project IS NULL OR project = ?
      UNION ALL SELECT id, rule, authorization, binding FROM approval_session_rules WHERE thread = ? AND binding = ?
    `).all(context.project ?? null, context.thread ?? null, context.session ?? null);
    return rows.flatMap(row => {
      const rule = this.read(row, true, true);
      return rule ? [rule] : [];
    });
  }

  listManaged(after = ""): { rules: VersionedApprovalRule[]; next: string | null } {
    const rules: VersionedApprovalRule[] = [];
    let bytes = 0;
    const rows = this.db.query<RuleRow, [string, string]>(`
      SELECT id, rule, authorization, binding FROM approval_policy_rules WHERE id > ?
      UNION ALL SELECT id, rule, authorization, binding FROM approval_session_rules WHERE id > ?
      ORDER BY id
    `).iterate(after, after);
    for (const row of rows) {
      const rule = this.read(row, true);
      if (!rule) continue;
      bytes += ruleBytes(rule);
      if (rules.length >= 32 || bytes > RULE_PAGE_BYTES) return { rules, next: rules.at(-1)?.id ?? null };
      rules.push(rule);
    }
    return { rules, next: null };
  }

  expireSession(session: string): void {
    this.db.run("DELETE FROM approval_session_rules WHERE binding = ?", [session]);
  }
}
