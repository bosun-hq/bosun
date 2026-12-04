import type { Database } from "bun:sqlite";
import { canonicalBytes, sha256 } from "@bosun/crypto";
import { b64u, MAX_PERMISSION_RULES, type ManagedMcpPermissionRule, type McpPermissionRule, type McpRuleEffect, type McpRuleTarget, type CommandEnvelope } from "@bosun/protocol";
import { computeBind, sameBind } from "../adapters/bind.ts";
import { CommandError } from "../commands.ts";
import type { IdentityProvider } from "../identity.ts";

export type McpRisk = "read" | "write" | "destructive" | "unclassified";
export type McpRuleScope = "session" | "project" | "machine" | "server_readonly";
export type McpApprovalScope = "once" | McpRuleScope;
type Decision = McpRuleEffect;

export interface McpApprovalContext {
  server: string;
  registration: string;
  tool: string;
  risk: McpRisk;
  args: unknown;
  scopes: readonly McpApprovalScope[];
  choices: readonly string[];
  native: unknown;
  runtimeGen: string;
  thread: string;
  request: string;
  session?: string;
  project?: string;
  workspace?: string;
}

export function mcpApprovalNative(context: McpApprovalContext) {
  return { request: context.native, thread: context.thread, session: context.session ?? null,
    ...(context.project && context.workspace && { project: context.project,
      workspace: b64u(sha256(canonicalBytes(context.workspace))) }) };
}

export function computeMcpApprovalBind(context: McpApprovalContext): string {
  return computeBind({
    request: context.request,
    type: "tool",
    action: {
      server: context.server,
      registration: context.registration,
      name: context.tool,
      risk: context.risk,
      input: context.args,
    },
    choices: context.choices,
    scope: context.scopes,
    native: mcpApprovalNative(context),
    runtimeGen: context.runtimeGen,
  });
}

interface Rule {
  id: string;
  server: string;
  tool?: string;
  risk: McpRisk;
  session?: string;
  decision: Decision;
  thread?: string;
  runtimeGen?: string;
  project?: string;
  workspace?: string;
  scope: McpRuleScope;
}

interface Evidence {
  envelope: CommandEnvelope;
  risk: McpRisk;
  context?: McpApprovalContext;
  revision?: number;
  at?: number;
  target?: McpRuleTarget;
  binding?: McpRuleBinding;
}

interface Row {
  id: string;
  server: string;
  tool: string;
  kind: "approval" | "setting" | "classification" | "permission";
  evidence: string;
}

export function isMcpRisk(value: unknown): value is McpRisk {
  return value === "read" || value === "write" || value === "destructive" || value === "unclassified";
}

function evidenceId(envelope: CommandEnvelope): string {
  return "mcp_" + b64u(sha256(canonicalBytes([envelope.to, envelope.from, envelope.id])));
}

export interface McpRuleBinding {
  thread?: string;
  session?: string;
  runtimeGen?: string;
  project?: string;
  workspace?: string;
}

export class McpRules {
  constructor(
    private readonly db: Database,
    private readonly identity: Pick<IdentityProvider, "authenticateCommand" | "list">,
    private readonly canCreate?: () => boolean,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_authorization (
        id TEXT PRIMARY KEY,
        server TEXT NOT NULL,
        tool TEXT NOT NULL,
        kind TEXT NOT NULL,
        evidence TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mcp_authorization_server_tool ON mcp_authorization(server, tool, kind);
      CREATE UNIQUE INDEX IF NOT EXISTS mcp_authorization_setting ON mcp_authorization(server, tool, kind)
        WHERE kind IN ('setting', 'classification');
    `);
  }

  private verified(envelope: CommandEnvelope, historical = false) {
    const opened = this.identity.authenticateCommand(envelope, historical);
    if (historical) {
      this.identity.list.requireKnown(opened.sender.device, "client");
      const checkpoint = opened.body.ckpt as { seq?: number } | undefined;
      if (opened.sender.revokedSeq !== undefined &&
          (typeof checkpoint?.seq !== "number" || checkpoint.seq >= opened.sender.revokedSeq)) throw new CommandError("invalid");
    } else {
      this.identity.list.approver(opened.sender.device);
    }
    this.identity.list.acceptCheckpoint(opened.body.ckpt);
    return opened;
  }

  private write(row: Omit<Row, "evidence">, evidence: Evidence): void {
    this.db.query("INSERT INTO mcp_authorization(id, server, tool, kind, evidence) VALUES (?, ?, ?, ?, ?)").run(
      row.id, row.server, row.tool, row.kind, JSON.stringify(evidence),
    );
  }

  private withdraw(server: string, tool: string, kind: "setting" | "classification"): void {
    this.db.query("DELETE FROM mcp_authorization WHERE server = ? AND tool = ? AND kind = ?").run(server, tool, kind);
  }

  private row(id: string): Row | null {
    return this.db.query<Row, [string]>("SELECT * FROM mcp_authorization WHERE id = ?").get(id);
  }

  private checkCapacity(): void {
    // The shared budget can reclaim retired sessions before counting this store.
    if (this.canCreate?.() === false) throw new CommandError("too_large");
    const count = this.db.query<{ count: number }, []>(
      "SELECT count(*) AS count FROM mcp_authorization WHERE kind != 'classification'",
    ).get()!.count;
    if (count >= MAX_PERMISSION_RULES) throw new CommandError("too_large");
  }

  expireSession(thread: string, runtimeGen: string): void {
    this.pruneRetiredSessions((candidate, generation) => candidate === thread && generation === runtimeGen);
  }

  pruneRetiredSessions(isRetired: (thread: string, runtimeGen: string) => boolean): void {
    const candidates = this.db.query<Row, []>(`SELECT * FROM mcp_authorization
      WHERE kind != 'classification' AND CASE WHEN json_valid(evidence) THEN
        kind = 'approval' OR json_extract(evidence, '$.target.scope') = 'session' END`);
    const remove = this.db.query("DELETE FROM mcp_authorization WHERE id = ?");
    this.db.transaction(() => {
      for (const row of candidates.all()) {
        // A signed approval's selected scope may differ from the scopes offered by the session.
        const rule = this.rule(row, true);
        if (rule?.scope === "session" && rule.thread && rule.session && rule.runtimeGen &&
            isRetired(rule.thread, rule.runtimeGen)) remove.run(rule.id);
      }
    })();
  }

  set(server: string, tool: string, risk: McpRisk, envelope: CommandEnvelope,
    target: McpRuleTarget = { scope: "machine" }, binding: McpRuleBinding = {}, at = Date.now()): void {
    const { body } = this.verified(envelope);
    if (body.op !== "mcp_tool_setting" || body.server !== server || body.tool !== tool) throw new CommandError("invalid");
    const { setting, expectedRisk } = body;
    if (setting !== "ask" && setting !== "always_allow" && setting !== "deny") throw new CommandError("invalid");
    if (setting === "always_allow") {
      if (risk === "unclassified") throw new CommandError("unclassified_tool");
      if (expectedRisk !== risk) throw new CommandError("risk_changed");
    }
    this.db.transaction(() => {
      const previous = this.db.query<Row, [string, string]>(
        "SELECT * FROM mcp_authorization WHERE server = ? AND tool = ? AND kind = 'setting'",
      ).get(server, tool);
      if (!previous) this.checkCapacity();
      const revision = previous ? this.revision(previous) + 1 : 1;
      const id = previous?.id ?? "mcp_" + b64u(sha256(canonicalBytes(["mcp-tool-setting", envelope.to, server, tool])));
      this.withdraw(server, tool, "setting");
      this.write({ id, server, tool, kind: "setting" }, { envelope, risk, revision, at, target, binding });
    })();
  }

  classify(server: string, tool: string, envelope: CommandEnvelope, metadataRisk: McpRisk = "unclassified"): void {
    const { body } = this.verified(envelope);
    if (body.op !== "mcp_tool_classify" || body.server !== server || body.tool !== tool || !isMcpRisk(body.risk)) {
      throw new CommandError("invalid");
    }
    const risk = body.risk;
    this.db.transaction(() => {
      this.withdraw(server, tool, "classification");
      const currentRisk = risk === "unclassified" ? metadataRisk : risk;
      this.removeStaleToolRules(this.rules(server), name => name === tool ? currentRisk : undefined);
      if (risk !== "unclassified") {
        this.write({ id: evidenceId(envelope), server, tool, kind: "classification" }, { envelope, risk });
      }
    })();
  }

  effectiveRisk(server: string, tool: string, metadataRisk: McpRisk): McpRisk {
    const row = this.db.query<Row, [string, string]>(
      "SELECT * FROM mcp_authorization WHERE server = ? AND tool = ? AND kind = 'classification'",
    ).get(server, tool);
    if (!row) return metadataRisk;
    try {
      const { body } = this.readEvidence(row);
      if (body.op === "mcp_tool_classify" && body.server === server && body.tool === tool &&
          isMcpRisk(body.risk) && body.risk !== "unclassified") return body.risk;
    } catch { /* An unusable override grants no authority. */ }
    return metadataRisk;
  }

  private approval(context: McpApprovalContext, body: Record<string, unknown>, legacy = false): Omit<Rule, "id" | "server"> | undefined {
    if (body.op !== "approve" || body.thread !== context.thread || body.request !== context.request ||
        typeof body.bind !== "string" || !sameBind(body.bind, computeMcpApprovalBind(context))) {
      throw new CommandError("bind_mismatch");
    }
    const scope = body.scope ?? "once";
    if ((scope !== "once" && scope !== "session" && scope !== "project" && scope !== "machine" && scope !== "server_readonly") ||
        !context.scopes.includes(scope)) throw new CommandError("scope_not_offered");
    const choice = body.decision;
    if ((choice !== "approve_once" && choice !== "approve_session" && choice !== "decline" && choice !== "cancel") ||
        !context.choices.includes(choice)) throw new CommandError("choice_not_offered");
    if (scope === "once" || choice === "cancel" || (choice === "decline" && !legacy)) return undefined;
    if (scope === "session" && !context.session) throw new CommandError("scope_not_offered");
    if (scope === "project" && (!context.project || !context.workspace)) throw new CommandError("scope_not_offered");
    if (scope === "server_readonly" && (context.risk !== "read" || (choice === "decline" && !legacy))) throw new CommandError("scope_not_offered");
    const decision = choice === "decline" ? "deny" : "allow";
    if (decision === "allow" && context.risk === "unclassified") throw new CommandError("unclassified_tool");
    return {
      ...(scope !== "server_readonly" && { tool: context.tool }),
      ...(scope === "session" && { session: context.session, thread: context.thread, runtimeGen: context.runtimeGen }),
      ...(scope === "project" && { project: context.project, workspace: context.workspace }),
      risk: context.risk, decision, scope,
    };
  }

  verifyApproval(context: McpApprovalContext, envelope: CommandEnvelope): string | undefined {
    return this.approval(context, this.verified(envelope).body) ? evidenceId(envelope) : undefined;
  }

  approve(context: McpApprovalContext, envelope: CommandEnvelope, at = Date.now()): string | undefined {
    const { body } = this.verified(envelope);
    if (!this.approval(context, body)) return;
    const id = evidenceId(envelope);
    this.db.transaction(() => {
      this.checkCapacity();
      this.write({ id, server: context.registration, tool: context.tool, kind: "approval" },
        { envelope, risk: context.risk, context, at });
    })();
    return id;
  }

  revoke(envelope: CommandEnvelope): string {
    const { body } = this.verified(envelope);
    if ((body.op !== "mcp_rule_revoke" && body.op !== "permission_rule_revoke") || typeof body.rule !== "string") {
      throw new CommandError("invalid");
    }
    const row = this.row(body.rule);
    if (!row || row.kind === "classification") throw new CommandError("unknown_rule");
    if (body.op === "permission_rule_revoke" && body.ifRevision !== this.revision(row)) throw new CommandError("stale_rule");
    this.db.query("DELETE FROM mcp_authorization WHERE id = ?").run(row.id);
    return row.id;
  }

  private revision(row: Row): number {
    return (JSON.parse(row.evidence) as Evidence).revision ?? 1;
  }

  edit(
    server: string, tool: string, risk: McpRisk, effect: McpRuleEffect, target: McpRuleTarget,
    binding: McpRuleBinding, envelope: CommandEnvelope, at: number, registrationTarget?: McpRuleTarget,
  ): McpPermissionRule {
    const { body } = this.verified(envelope);
    const previous = typeof body.rule === "string" ? this.row(body.rule) : null;
    if (body.rule !== undefined && !previous) throw new CommandError("unknown_rule");
    if (previous) {
      if (this.revision(previous) !== body.ifRevision) throw new CommandError("stale_rule");
      if (previous.kind !== "permission" && previous.kind !== "setting") throw new CommandError("invalid");
      const known = this.rule(previous, true, registrationTarget);
      if (!known || previous.server !== server || previous.tool !== tool ||
          JSON.stringify(this.target(known)) !== JSON.stringify(target)) throw new CommandError("invalid");
      if (target.scope === "session" && (known.session !== binding.session || known.runtimeGen !== binding.runtimeGen)) {
        throw new CommandError("stale_rule");
      }
    }
    const id = previous?.id ?? evidenceId(envelope);
    const revision = previous ? this.revision(previous) + 1 : 1;
    const row = { id, server, tool, kind: previous?.kind === "setting" ? "setting" : "permission" } as const;
    this.db.transaction(() => {
      if (previous) this.db.query("DELETE FROM mcp_authorization WHERE id = ?").run(id);
      else this.checkCapacity();
      this.write(row, { envelope, risk, revision, at, target, binding });
    })();
    return { ...target, id, revision, machine: envelope.to, source: { device: envelope.from, at },
      tool, effect, pattern: { kind: "mcp_tool", server, name: tool } };
  }

  private readEvidence(row: Row, historical = false) {
    const evidence = JSON.parse(row.evidence) as Evidence;
    const { body, envelope } = this.verified(evidence.envelope, historical);
    if (row.id !== evidenceId(envelope) && evidence.revision === undefined) throw new CommandError("invalid");
    return { body, evidence };
  }

  private rule(row: Row, historical = false, registrationTarget?: McpRuleTarget): Rule | undefined {
    try {
      const { body, evidence } = this.readEvidence(row, historical);
      const { context, risk } = evidence;
      if (!isMcpRisk(risk)) return;
      if (row.kind === "approval" && context?.registration === row.server && context.tool === row.tool && context.risk === risk) {
        const rule = this.approval(context, body, evidence.at === undefined);
        return rule && { id: row.id, server: row.server, ...rule };
      }
      const target = evidence.target ?? registrationTarget ?? { scope: "machine" };
      if (body.op === "permission_rule_edit") {
        const pattern = body.pattern as { kind?: unknown; server?: unknown; name?: unknown } | undefined;
        if (pattern?.kind !== "mcp_tool" || pattern.server !== row.server || pattern.name !== row.tool ||
            body.tool !== row.tool || body.scope !== target.scope ||
            body.project !== (target.scope === "project" ? target.project : undefined) ||
            body.thread !== (target.scope === "session" ? target.thread : undefined) ||
            (body.rule ?? evidenceId(evidence.envelope)) !== row.id || (body.ifRevision as number | undefined ?? 0) + 1 !== evidence.revision ||
            (body.effect !== "allow" && body.effect !== "ask" && body.effect !== "deny")) return;
        return { ...target, ...evidence.binding, id: row.id, server: row.server, tool: row.tool, risk, decision: body.effect };
      }
      if (registrationTarget && evidence.target && JSON.stringify(registrationTarget) !== JSON.stringify(evidence.target)) return;
      if (row.kind !== "setting" || body.op !== "mcp_tool_setting" || body.server !== row.server || body.tool !== row.tool) return;
      if (body.setting === "always_allow" && (risk === "unclassified" || body.expectedRisk !== risk)) return;
      if (body.setting !== "always_allow" && body.setting !== "deny" && body.setting !== "ask") return;
      return { ...target, ...evidence.binding, id: row.id, server: row.server, tool: row.tool, risk,
        decision: body.setting === "always_allow" ? "allow" : body.setting };
    } catch { /* A malformed, invalid or revoked authorization never applies. */ }
  }

  private target(rule: Rule): McpRuleTarget {
    if (rule.scope === "project" && rule.project) return { scope: "project", project: rule.project };
    if (rule.scope === "session" && rule.thread) return { scope: "session", thread: rule.thread };
    return { scope: "machine" };
  }

  list(cursor: string | undefined, targetFor: (server: string) => McpRuleTarget | undefined,
    sessionLive: (rule: McpRuleBinding) => boolean): { rules: ManagedMcpPermissionRule[]; next: string | null } {
    const rules: ManagedMcpPermissionRule[] = [];
    let bytes = 2;
    const rows = this.db.query<Row, [string]>(
      "SELECT * FROM mcp_authorization WHERE kind != 'classification' AND id > ? ORDER BY id",
    ).all(cursor ?? "");
    for (const row of rows) {
      const rule = this.rule(row, true, targetFor(row.server));
      if (!rule || (rule.scope === "session" && !sessionLive(rule)) ||
          (rule.scope === "server_readonly" && rule.decision !== "allow")) continue;
      const { evidence } = this.readEvidence(row, true);
      const common = { id: row.id, revision: evidence.revision ?? 1, machine: evidence.envelope.to,
        source: { device: evidence.envelope.from, at: evidence.at ?? 0 } };
      const entry: ManagedMcpPermissionRule = rule.tool === undefined
        ? { ...common, scope: "machine", kind: "server_readonly", server: rule.server, effect: "allow" }
        : { ...common, ...this.target(rule), effect: rule.decision, tool: rule.tool,
          pattern: { kind: "mcp_tool", server: rule.server, name: rule.tool } };
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (rules.length === 32 || bytes > 48 * 1024) return { rules, next: rules.at(-1)!.id };
      rules.push(entry);
    }
    return { rules, next: null };
  }

  private rules(server: string, target?: McpRuleTarget): Rule[] {
    return this.db.query<Row, [string]>(
      "SELECT * FROM mcp_authorization WHERE server = ? AND kind IN ('approval', 'setting', 'permission') ORDER BY id",
    ).all(server).flatMap(row => {
      const rule = this.rule(row, false, target);
      return rule ? [rule] : [];
    });
  }

  /** Once a trusted classification changes, a later return to the old risk cannot revive a rule. */
  private removeStaleToolRules(rules: Rule[], liveRisk: (tool: string) => McpRisk | undefined): Rule[] {
    const stale: string[] = [];
    const current = rules.filter(rule => {
      if (rule.tool === undefined) return true;
      const risk = liveRisk(rule.tool);
      if (risk === undefined || rule.risk === risk) return true;
      stale.push(rule.id);
      return false;
    });
    if (stale.length) {
      const remove = this.db.query("DELETE FROM mcp_authorization WHERE id = ?");
      this.db.transaction(() => {
        for (const id of stale) remove.run(id);
      })();
    }
    return current;
  }

  decision(server: string, tool: string, risk: McpRisk, session?: string, allowWithinCap = false, binding: McpRuleBinding = {}, target?: McpRuleTarget): Decision {
    const current = this.removeStaleToolRules(this.rules(server, target), name => name === tool ? risk : undefined);
    const applicable = current.filter(rule =>
      (rule.tool === undefined || rule.tool === tool) &&
      (rule.scope !== "session" || (rule.session === session && rule.thread === binding.thread && rule.runtimeGen === binding.runtimeGen)) &&
      (rule.scope !== "project" || (rule.project === binding.project && (!rule.workspace || rule.workspace === binding.workspace))) &&
      rule.risk === risk);
    if (applicable.some(rule => rule.decision === "deny")) return "deny";
    if (applicable.some(rule => rule.decision === "ask")) return "ask";
    if (allowWithinCap && risk !== "unclassified" && applicable.some(rule => rule.decision === "allow")) return "allow";
    return "ask";
  }

  inventory(server: string, liveRisk: (tool: string) => McpRisk | undefined, isLiveSession: (session: string) => boolean = () => false, target?: McpRuleTarget) {
    return this.removeStaleToolRules(this.rules(server, target), liveRisk)
      .filter(rule => (rule.tool === undefined || liveRisk(rule.tool) !== undefined) &&
        (rule.session === undefined || isLiveSession(rule.session)))
      .slice(0, 256)
      .map(({ id, decision, scope, tool }) => ({ id, decision, scope, ...(tool !== undefined && { tool }) }));
  }
}
