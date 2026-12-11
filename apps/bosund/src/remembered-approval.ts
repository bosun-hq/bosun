import type { Database } from "bun:sqlite";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { canonicalBytes, sha256 } from "@bosun/crypto";
import { base32 } from "@bosun/identity";
import { b64u, type CommandEnvelope, type RememberedPermissionRule } from "@bosun/protocol";
import { computeBind, sameBind, type BindInput } from "./adapters/bind.ts";
import { classifyApprovalPath } from "./approval-path-policy.ts";
import { projectRelativeApprovalPath } from "./approval-policy.ts";
import type { OpenedCommand } from "./identity.ts";
import { CLAUDE } from "./runtimes/claude.ts";

export interface RememberedApprovalContext {
  thread: string;
  project: string;
  projectRegistration?: string;
  workspace: string;
  runtime: string;
  session?: string;
  runtimeGen: string;
  child?: boolean;
}

export type RememberedApprovalAction = Pick<BindInput, "type" | "action"> & {
  /** Set only after checking the executable, cwd, environment and absence of shell indirection. */
  verifiedCommand?: true;
};
type PriorBinding = Omit<BindInput, "action">;
type RememberedScope = "session" | "project" | "machine";

export interface RememberedApprovalStoreOptions {
  owner: string;
  openCommand(authorization: CommandEnvelope): OpenedCommand;
  openHistoricalCommand?(authorization: CommandEnvelope): OpenedCommand;
  canCreate?(): boolean;
  projectRegistration?(project: string): string | undefined;
  sessionForThread?(thread: string): string | undefined;
  now?: () => number;
}

interface RememberedRow {
  id: string;
  proof: string;
  authorization: string;
  scope: RememberedScope;
  context: string | null;
}

interface ManagementContext {
  project: string;
  projectRegistration?: string;
  workspace: string;
  workspaceId: string;
  at: number;
  bind: string;
}
const SCHEMA = `(
  id TEXT PRIMARY KEY,
  action_key TEXT NOT NULL,
  session_key TEXT,
  scope TEXT NOT NULL,
  proof TEXT NOT NULL,
  authorization TEXT NOT NULL,
  context TEXT
) STRICT`;

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function workspaceIdentity(path: string): string | undefined {
  if (!isAbsolute(path)) return;
  try {
    if (realpathSync(path) !== path) return;
    const stat = statSync(path, { bigint: true });
    if (stat.isDirectory()) return `${stat.dev}:${stat.ino}`;
  } catch {
    return;
  }
}

const SAFE_CLAUDE_READ_TOOLS: ReadonlySet<string> = new Set(["Read", "LS", "Glob", "Grep"]);

const DISALLOWED_REMEMBER_EXECUTABLES: ReadonlySet<string> = new Set([
  // Shells
  "sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", "rbash", "ash", "mksh", "pwsh", "nu",
  // Wrappers / launchers / privilege / execution indirection
  "env", "nohup", "nice", "ionice", "timeout", "stdbuf", "setsid",
  "sudo", "su", "doas", "arch", "caffeinate", "xargs", "script", "busybox", "eval", "exec",
  // Arbitrary-code interpreters
  "python", "python3", "node", "bun", "perl", "ruby", "php", "awk", "osascript",
]);

const DISALLOWED_REMEMBER_PATTERNS: readonly RegExp[] = [
  /^(?:ba|z|da|k|c|tc|r|a|mk)sh[\d.]*$/,
  /^sh[\d.]*$/,
  /^python[\d.]*$/,
  /^node[\d.]*$/,
  /^perl[\d.]*$/,
  /^ruby[\d.]*$/,
  /^php[\d.]*$/,
  /^[gm]?awk[\d.]*$/,
];

function isDisallowedExecutableName(name: string): boolean {
  const lower = name.toLowerCase();
  return DISALLOWED_REMEMBER_EXECUTABLES.has(lower) || DISALLOWED_REMEMBER_PATTERNS.some((re) => re.test(lower));
}

function isInsideDir(targetPath: string, dirPath: string): boolean {
  const rel = relative(dirPath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function disallowedExecutableDirs(workspaceReal: string): string[] {
  const dirs = [workspaceReal, "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"];
  const osTmp = tmpdir();
  if (osTmp) {
    dirs.push(osTmp);
    try { dirs.push(realpathSync(osTmp)); } catch { /* ignore */ }
  }
  return dirs;
}

/**
 * Verifies that an absolute argv[0] executable is safe to remember:
 * - Resolvable via realpathSync to an existing regular file (fail-closed).
 * - Neither the invoked basename nor the resolved realpath basename is a shell, wrapper, or interpreter.
 * - Neither the invoked path nor its resolved realpath lives inside the workspace or writable temp dirs.
 */
export function isRememberableExecutable(executable: string, workspace: string): boolean {
  if (!executable || !isAbsolute(executable) || executable.includes("\0")) return false;
  let workspaceReal: string;
  let resolved: string;
  try {
    workspaceReal = realpathSync(workspace);
    resolved = realpathSync(executable);
    if (!statSync(resolved).isFile()) return false;
  } catch {
    return false;
  }
  if (isDisallowedExecutableName(basename(executable)) || isDisallowedExecutableName(basename(resolved))) {
    return false;
  }
  const normalized = resolve(executable);
  for (const dir of disallowedExecutableDirs(workspaceReal)) {
    if (isInsideDir(resolved, dir) || isInsideDir(normalized, dir)) return false;
  }
  return true;
}

/**
 * Adapters call this only for a complete native action on a mediated execution
 * path. File actions require a physical, confined path and bound patch digest.
 * Built-in read-only tools require a confined non-protected target within the
 * workspace. Network and permission amendments use their own approval mechanism.
 */
export function canRememberApproval(context: RememberedApprovalContext, input: RememberedApprovalAction): boolean {
  if (context.child || !workspaceIdentity(context.workspace)) return false;
  const action = object(input.action);
  if (!action) return false;
  if (input.type === "file_change") {
    if (action.grantRoot !== context.workspace || !Array.isArray(action.changes) || !action.changes.length) return false;
    return action.changes.every(entry => {
      const change = object(entry);
      if (!change || typeof change.path !== "string" || typeof change.diffSha256 !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(change.diffSha256)) return false;
      const projectPath = projectRelativeApprovalPath(context.workspace, change.path);
      return projectPath !== undefined && resolve(context.workspace, change.path) === join(context.workspace, projectPath);
    });
  }
  if (input.type === "tool") {
    if (action.server !== CLAUDE.id || typeof action.name !== "string" || !SAFE_CLAUDE_READ_TOOLS.has(action.name)) {
      return false;
    }
    const toolInput = object(action.input);
    if (!toolInput) return false;
    const targetPath = action.name === "Read" ? toolInput.file_path : toolInput.path;
    if (targetPath === undefined) return action.name !== "Read";
    if (typeof targetPath !== "string" || !targetPath || targetPath.includes("\0")) return false;
    if (targetPath === context.workspace) return action.name !== "Read";
    const classified = classifyApprovalPath(context.workspace, targetPath);
    return classified.resolved === true && !classified.outsideProject && !classified.protectedPath &&
      classified.canonical !== undefined &&
      resolve(context.workspace, targetPath) === join(context.workspace, classified.canonical);
  }
  if (input.type !== "command" || !input.verifiedCommand || action.cwd !== context.workspace) return false;
  const command = action.command;
  return Array.isArray(command) && typeof command[0] === "string" && isAbsolute(command[0]) &&
    command.every(arg => typeof arg === "string" && !arg.includes("\0")) &&
    isRememberableExecutable(command[0], context.workspace) &&
    action.env == null && action.environmentId == null && action.additionalPermissions == null && action.network == null &&
    action.policyAmendment == null && action.networkPolicyAmendments == null;
}

function digest(value: unknown): string {
  return b64u(sha256(canonicalBytes(value)));
}

function actionKey(context: RememberedApprovalContext, input: RememberedApprovalAction): string | undefined {
  const workspaceId = workspaceIdentity(context.workspace);
  if (!workspaceId) return;
  return digest({
    domain: "bosun/exact-approval-action/v0",
    project: context.project, ...(context.projectRegistration !== undefined && { projectRegistration: context.projectRegistration }),
    workspace: context.workspace, workspaceId, runtime: context.runtime,
    type: input.type, action: input.action,
  });
}

function sessionKey(context: RememberedApprovalContext): string | null {
  if (!context.session) return null;
  return digest({
    domain: "bosun/exact-approval-session/v0",
    thread: context.thread, runtime: context.runtime, session: context.session, runtimeGen: context.runtimeGen,
  });
}

function matchesNativeSession(context: RememberedApprovalContext, proof: PriorBinding): boolean {
  const native = object(proof.native);
  return proof.runtimeGen === context.runtimeGen && native?.provider === context.runtime &&
    typeof context.session === "string" && context.session === native.thread;
}

function signedScope(opened: OpenedCommand, proof: PriorBinding, bind: string, thread?: string): RememberedScope | undefined {
  const { body } = opened;
  if (body.op !== "approve" || typeof body.thread !== "string" ||
    (thread !== undefined && thread !== body.thread) || body.request !== proof.request ||
    body.planHash !== undefined || typeof body.bind !== "string" || typeof body.scope !== "string" ||
    typeof body.decision !== "string" || !proof.scope.includes(body.scope) || !proof.choices.includes(body.decision) ||
    !sameBind(body.bind, bind)) return;
  if (body.scope === "session" && body.decision === "approve_session") return "session";
  if ((body.scope === "project" || body.scope === "machine") && body.decision === "approve_once") return body.scope;
}

function ruleId({ from, to, id }: CommandEnvelope): string {
  return "exact_" + base32(sha256(canonicalBytes({
    domain: "bosun/exact-approval-rule/v0", from, to, id,
  }))).slice(0, 26);
}

/**
 * Keeps the original sealed approval and its binding metadata. The historical
 * command, inputs and patch are absent from this database: reuse supplies the
 * full current action and recomputes the original signed bind against it.
 */
export class RememberedApprovalStore {
  constructor(private readonly db: Database, private readonly options: RememberedApprovalStoreOptions) {
    db.run("CREATE TABLE IF NOT EXISTS approval_exact_machine_rules " + SCHEMA);
    if (!db.query<{ name: string }, []>("PRAGMA table_info(approval_exact_machine_rules)").all()
      .some(column => column.name === "context")) {
      db.run("ALTER TABLE approval_exact_machine_rules ADD COLUMN context TEXT");
    }
    db.run("CREATE TEMP TABLE IF NOT EXISTS approval_exact_session_rules " + SCHEMA);
    db.run("CREATE INDEX IF NOT EXISTS approval_exact_machine_action ON approval_exact_machine_rules(action_key)");
    db.run("CREATE INDEX IF NOT EXISTS approval_exact_session_action ON approval_exact_session_rules(action_key, session_key)");
  }

  private open(authorization: CommandEnvelope): OpenedCommand | undefined {
    try {
      const opened = this.options.openCommand(authorization);
      if (opened.envelope.to === this.options.owner && opened.sender.role === "client" &&
        opened.sender.revokedSeq === undefined) return opened;
    } catch {
      // Invalid and revoked authorizations cannot approve a call.
    }
  }

  /**
   * The caller supplies the live binding from the adapter's current pending
   * request and must fence it against replacement before resolving the call.
   */
  remember(authorization: CommandEnvelope, context: RememberedApprovalContext, binding: BindInput & RememberedApprovalAction): string | undefined {
    if (!canRememberApproval(context, binding) || !matchesNativeSession(context, binding)) return;
    const opened = this.open(authorization);
    if (!opened) return;
    const bind = computeBind(binding);
    const scope = signedScope(opened, binding, bind, context.thread);
    if (!scope) return;

    if (this.options.canCreate?.() === false) return;
    const id = ruleId(opened.envelope);
    const { request, type, choices, scope: offered, native, runtimeGen } = binding;
    const proof: PriorBinding = { request, type, choices, scope: offered, native, runtimeGen };
    const key = actionKey(context, binding);
    const workspaceId = workspaceIdentity(context.workspace);
    if (!key || !workspaceId) return;
    const { project, projectRegistration, workspace } = context;
    const metadata: ManagementContext = {
      project, workspace, workspaceId, at: (this.options.now ?? Date.now)(), bind,
      ...(projectRegistration !== undefined && { projectRegistration }),
    };
    const table = scope === "session" ? "approval_exact_session_rules" : "approval_exact_machine_rules";
    this.db.run(`INSERT INTO ${table} (id, action_key, session_key, scope, proof, authorization, context)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`, [
      id, key, scope === "session" ? sessionKey(context) : null,
      scope, JSON.stringify(proof), JSON.stringify(authorization), JSON.stringify(metadata),
    ]);
    return id;
  }

  match(context: RememberedApprovalContext, candidate: RememberedApprovalAction): string | undefined {
    if (!canRememberApproval(context, candidate)) return;
    const key = actionKey(context, candidate);
    if (!key) return;
    const rows = this.db.query<RememberedRow, [string, string, string | null]>(`
      SELECT id, proof, authorization, scope, context FROM approval_exact_machine_rules WHERE action_key = ?
      UNION ALL SELECT id, proof, authorization, scope, context FROM approval_exact_session_rules
        WHERE action_key = ? AND session_key = ?
    `).all(key, key, sessionKey(context));
    for (const row of rows) {
      try {
        const proof = JSON.parse(row.proof) as PriorBinding;
        if (proof.type !== candidate.type || object(proof.native)?.provider !== context.runtime ||
          (row.scope === "session" && !matchesNativeSession(context, proof))) continue;
        const opened = this.open(JSON.parse(row.authorization));
        if (opened && ruleId(opened.envelope) === row.id &&
          signedScope(opened, proof, computeBind({ ...proof, action: candidate.action }),
            row.scope === "session" ? context.thread : undefined) === row.scope) return row.id;
      } catch {
        // Corrupt rows have no authority.
      }
    }
  }

  listManaged(after = "", limit = 32): { rules: RememberedPermissionRule[]; next: string | null } {
    const rules: RememberedPermissionRule[] = [];
    limit = Math.max(1, Math.min(32, limit));
    const rows = this.db.query<RememberedRow, [string, string]>(`
      SELECT id, proof, authorization, scope, context FROM approval_exact_machine_rules WHERE id > ?
      UNION ALL SELECT id, proof, authorization, scope, context FROM approval_exact_session_rules WHERE id > ?
      ORDER BY id
    `).all(after, after);
    for (const row of rows) {
      const rule = this.managementRule(row);
      if (!rule) continue;
      if (rules.length >= limit) return { rules, next: rules.at(-1)?.id ?? null };
      rules.push(rule);
    }
    return { rules, next: null };
  }

  private managementRule(row: RememberedRow): RememberedPermissionRule | undefined {
    if (!row.context) return;
    try {
      const context = JSON.parse(row.context) as ManagementContext;
      const proof = JSON.parse(row.proof) as PriorBinding;
      const envelope = JSON.parse(row.authorization) as CommandEnvelope;
      const opened = this.options.openHistoricalCommand?.(envelope) ?? this.open(envelope);
      if (!opened || opened.sender.role !== "client" || opened.envelope.to !== this.options.owner || ruleId(opened.envelope) !== row.id || !Number.isSafeInteger(context.at) ||
          signedScope(opened, proof, context.bind) !== row.scope ||
          workspaceIdentity(context.workspace) !== context.workspaceId) return;
      if (this.options.projectRegistration &&
          (!context.projectRegistration || this.options.projectRegistration(context.project) !== context.projectRegistration)) return;
      const thread = opened.body.thread as string;
      if (row.scope === "session" && this.options.sessionForThread &&
          this.options.sessionForThread(thread) !== proof.runtimeGen) return;
      const descriptor = {
        kind: "exact", id: row.id, revision: 1, machine: this.options.owner,
        source: { device: opened.sender.device, at: context.at },
      } as const;
      switch (row.scope) {
        case "session": return { ...descriptor, scope: row.scope, thread };
        case "project": return { ...descriptor, scope: row.scope, project: context.project };
        case "machine": return { ...descriptor, scope: row.scope };
      }
    } catch {
      // Corrupt or invalid records have no management projection.
    }
  }

  revoke(authorization: CommandEnvelope): "applied" | "invalid_authorization" | "unknown_rule" | "stale_rule" {
    const opened = this.open(authorization);
    const body = opened?.body;
    if (!body || (body.op !== "native_rule_revoke" && body.op !== "permission_rule_revoke") ||
      typeof body.rule !== "string" || !/^exact_[a-z2-7]{26}$/.test(body.rule)) return "invalid_authorization";
    const allowed = body.op === "permission_rule_revoke" ? ["op", "rule", "ckpt", "ifRevision"] : ["op", "rule", "ckpt"];
    if (Object.keys(body).some(key => !allowed.includes(key))) return "invalid_authorization";
    const id = body.rule;
    return this.db.transaction(() => {
      if (body.op === "permission_rule_revoke" && body.ifRevision !== 1) {
        const exists = this.db.query<{ id: string }, [string, string]>(`
          SELECT id FROM approval_exact_machine_rules WHERE id = ?
          UNION ALL SELECT id FROM approval_exact_session_rules WHERE id = ?
        `).get(id, id);
        return exists ? "stale_rule" : "unknown_rule";
      }
      const durable = this.db.run("DELETE FROM approval_exact_machine_rules WHERE id = ?", [id]);
      const session = this.db.run("DELETE FROM approval_exact_session_rules WHERE id = ?", [id]);
      return durable.changes || session.changes ? "applied" : "unknown_rule";
    }).immediate();
  }

  expireSession(context: RememberedApprovalContext): void {
    this.db.run("DELETE FROM approval_exact_session_rules WHERE session_key = ?", [sessionKey(context)]);
  }
}
