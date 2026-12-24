import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { sha256 } from "@bosun/crypto";
import { b64u, commandDigest, type NativeIds } from "@bosun/protocol";
import { classifyApprovalPath, type ApprovalPathClassification } from "../../approval-path-policy.ts";
import {
  evaluateApprovalPolicy,
  type ApprovalPolicyAction,
  type ApprovalPolicyDecision,
  type ApprovalPolicyRule,
} from "../../approval-policy.ts";
import { parseSpawnInput, parseSpawnTasksInput, parseTaskActionInput, TASK_MCP_NAME } from "../../subtasks/tools.ts";
import { verifyTerminalDirectory, type DirectoryIdentity } from "../../terminal/cwd.ts";
import type { BindInput } from "../bind.ts";
import type { ApprovalChoice, ApprovalScope, BosunMode } from "../types.ts";
import { id, nativeCommand, type Change } from "./records.ts";
import { object, type JsonObject } from "./rpc.ts";

export const approvalMethods = new Set([
  "item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval",
]);
export const mcpElicitation = "mcpServer/elicitation/request";
const listTargets = "list_targets";

const emptyObject = (value: unknown) => {
  const entry = object(value);
  return entry !== undefined && Object.keys(entry).length === 0;
};

export function targetDiscoveryCall(item: JsonObject): boolean {
  return item.server === TASK_MCP_NAME && item.tool === listTargets &&
    item.environmentId === null && item.pluginId === null &&
    (item.arguments === null || emptyObject(item.arguments));
}

function taskConfirmation(params: JsonObject, tool: string) {
  const meta = object(params._meta);
  const schema = object(params.requestedSchema);
  if (params.mode !== "form" || params.serverName !== TASK_MCP_NAME || params.environmentId !== null ||
      meta?.codex_approval_kind !== "mcp_tool_call" || meta.tool_name !== tool ||
      schema?.type !== "object" || Object.keys(schema).length !== 2 || !emptyObject(schema.properties)) return;
  return meta;
}

export function targetDiscoveryElicitation(params: JsonObject): boolean {
  const meta = taskConfirmation(params, listTargets);
  return meta !== undefined && (meta.tool_params === undefined || emptyObject(meta.tool_params));
}

export function isSpawnTool(server: unknown, tool: unknown): boolean {
  return server === TASK_MCP_NAME && (tool === "spawn_task" || tool === "spawn_tasks");
}

function taskConsentInput(tool: unknown, input: unknown) {
  if (tool === "spawn_task") {
    const parsed = parseSpawnInput(input);
    return parsed && { tool: "spawn_task" as const, input: parsed };
  }
  if (tool === "spawn_tasks") {
    const parsed = parseSpawnTasksInput(input);
    return parsed && { tool: "spawn_tasks" as const, input: parsed };
  }
  return parseTaskActionInput(tool, input);
}

export function taskConsentCall(item: JsonObject) {
  if (item.server !== TASK_MCP_NAME || item.environmentId !== null || item.pluginId !== null) return;
  return taskConsentInput(item.tool, item.arguments);
}

export function taskElicitationInput(params: JsonObject) {
  // The app-server supplies only the thread, turn and registration scope. Reject
  // other request shapes even if their metadata copies the approval marker.
  if (typeof params.message !== "string" || params.itemId !== undefined || params.callId !== undefined) return;
  const tool = object(params._meta)?.tool_name;
  if (typeof tool !== "string") return;
  const confirmation = taskConfirmation(params, tool);
  if (!confirmation) return;
  return taskConsentInput(tool, confirmation.tool_params);
}

function sanitizeSpawnEntry(entry: JsonObject): { visible: JsonObject; redacted: boolean } {
  let redacted = false;
  let visible: JsonObject = entry;
  const attachments = Array.isArray(entry.attachments) ? entry.attachments : undefined;
  if (attachments?.some(item => item && typeof item === "object" && "fileKey" in item && (item as JsonObject).fileKey !== undefined)) {
    redacted = true;
    visible = {
      ...visible,
      attachments: attachments.map(item => {
        if (!item || typeof item !== "object") return item;
        const { fileKey: _key, ...rest } = item as JsonObject;
        return rest;
      }),
    };
  }
  if (entry.childKey && typeof entry.childKey === "object" && "secret" in entry.childKey) {
    redacted = true;
    const { childKey, ...rest } = visible;
    visible = {
      ...rest,
      ...("thread" in (childKey as JsonObject) ? { childThread: (childKey as JsonObject).thread } : {}),
    };
  }
  return { visible, redacted };
}

export function visibleSpawnInput(
  input: NonNullable<ReturnType<typeof parseSpawnInput>> | NonNullable<ReturnType<typeof parseSpawnTasksInput>>,
): JsonObject {
  if ("tasks" in input && Array.isArray(input.tasks)) {
    let redacted = false;
    const tasks = input.tasks.map(entry => {
      const result = sanitizeSpawnEntry(entry as JsonObject);
      if (result.redacted) redacted = true;
      return result.visible;
    });
    if (!redacted) return input;
    return { ...input, digest: commandDigest(input), tasks };
  }
  const result = sanitizeSpawnEntry(input as JsonObject);
  if (!result.redacted) return input;
  return { ...result.visible, digest: commandDigest(input) };
}

const decisions = {
  accept: "approve_once", acceptForSession: "approve_session", decline: "decline", cancel: "cancel",
} as const;

export interface NativeApproval {
  method: string;
  params: JsonObject;
  native: NativeIds;
  childThread?: boolean;
  onceOnly?: boolean;
  canDeclineCommand?: boolean;
  /** Daemon-verified exact remember eligibility (verified argv command or confined workspace patch). */
  rememberExact?: boolean;
  taskInput?: NonNullable<ReturnType<typeof taskConsentCall>>;
}

export interface ApprovalBinding extends BindInput {
  action: JsonObject;
  choices: ApprovalChoice[];
  scope: ApprovalScope[];
  native: NativeIds;
}

export function approvalBinding(
  request: string, runtimeGen: string, { method, params, native, childThread, onceOnly, canDeclineCommand, rememberExact, taskInput }: NativeApproval,
  changes?: Change[],
): ApprovalBinding | undefined {
  let type: ApprovalBinding["type"];
  let action: JsonObject;
  let offered: unknown[];
  switch (method) {
    case mcpElicitation:
      type = "tool";
      action = taskInput
        ? { server: TASK_MCP_NAME, name: taskInput.tool,
            input: taskInput.tool === "spawn_task" || taskInput.tool === "spawn_tasks"
              ? visibleSpawnInput(taskInput.input) : taskInput.input }
        : { server: TASK_MCP_NAME, name: listTargets, input: {} };
      offered = ["accept", "decline"];
      break;
    case "item/fileChange/requestApproval": {
      if (!changes?.length) return;
      type = "file_change";
      action = {
        changes: changes.map(({ diff, ...change }) => ({
          ...change, diffSha256: b64u(sha256(new TextEncoder().encode(diff))),
        })),
        grantRoot: params.grantRoot ?? null,
      };
      // Codex caches ordinary patch approvals by file even without grantRoot.
      // A reasoned retry uses a separate native approval path without that cache.
      const cacheable = params.grantRoot == null && params.reason == null;
      const session = !childThread && (cacheable || id(params.grantRoot));
      offered = ["accept", ...(session ? ["acceptForSession"] : []), "decline", "cancel"];
      break;
    }
    case "item/permissions/requestApproval": {
      const permissions = object(params.permissions);
      if (!permissions || !id(params.cwd)) return;
      type = "permissions";
      // The adapter grants only the requested payload for the current turn.
      action = { permissions, cwd: params.cwd, scopes: ["once"] };
      offered = ["accept", "decline"];
      break;
    }
    default: {
      // Stdin and managed human checkpoints have different native semantics and no v0 action shape.
      if (params.kind !== undefined && params.kind !== "command") return;
      const network = object(params.networkApprovalContext);
      type = network ? "network" : "command";
      const command = nativeCommand(params.command);
      if (network ? !id(network.host) : (!id(params.cwd) || !command)) return;
      action = {
        command: command ?? null,
        cwd: params.cwd ?? null,
        env: params.env ?? null,
        additionalPermissions: params.additionalPermissions ?? null,
        network: network ?? object(params.additionalPermissions)?.network ?? null,
        environmentId: params.environmentId ?? null,
        policyAmendment: params.proposedExecpolicyAmendment ?? null,
        networkPolicyAmendments: params.proposedNetworkPolicyAmendments ?? null,
        ...(network && { hosts: [network.host], ports: network.port === undefined ? [] : [network.port] }),
      };
      // Persistent exec/network policy amendments have no signed v0 decision.
      offered = Array.isArray(params.availableDecisions) ? params.availableDecisions : ["accept", "decline", "cancel"];
      // Verified on 0.172.0 and 0.174.0: decline rejects just the ordinary command, even
      // when the native UI offers only cancel. Keep both decisions in the bind.
      if (canDeclineCommand && method === "item/commandExecution/requestApproval" && params.kind === "command" &&
          params.networkApprovalContext == null && params.additionalPermissions == null &&
          offered.includes("accept") && offered.includes("cancel") && !offered.includes("decline")) {
        offered = [...offered, "decline"];
      }
    }
  }
  const canRememberExact = rememberExact === true && !onceOnly && !childThread &&
    (type === "command" || type === "file_change") && offered.includes("accept");
  if (canRememberExact && !offered.includes("acceptForSession")) {
    offered = [...offered, "acceptForSession"];
  }
  if (onceOnly) offered = offered.filter(decision => decision !== "acceptForSession");
  const choices = [...new Set(offered.flatMap(decision => typeof decision === "string" && Object.hasOwn(decisions, decision)
    ? [decisions[decision as keyof typeof decisions]] : []))];
  const scope: ApprovalScope[] = [
    ...(choices.includes("approve_once") || choices.includes("decline") || choices.includes("cancel") ? ["once" as const] : []),
    ...(choices.includes("approve_session") ? ["session" as const] : []),
    ...(canRememberExact && choices.includes("approve_once") ? ["project" as const, "machine" as const] : []),
  ];
  return { request, type, action, choices, scope, native, runtimeGen };
}

export function approvalResult(approval: NativeApproval, decision: ApprovalChoice): JsonObject {
  if (approval.method === mcpElicitation) {
    return {
      action: decision === "approve_once" ? "accept" : decision === "decline" ? "decline" : "cancel",
      content: null, _meta: null,
    };
  }
  if (approval.method === "item/permissions/requestApproval") {
    const requested = object(approval.params.permissions) ?? {};
    return {
      permissions: decision === "approve_once" ? {
        ...(requested.network != null && { network: requested.network }),
        ...(requested.fileSystem != null && { fileSystem: requested.fileSystem }),
      } : {},
      scope: "turn",
    };
  }
  const native = Object.entries(decisions).find(([, mapped]) => mapped === decision)?.[0];
  return { decision: native };
}

const CODEX_FILE_CHANGE_TOOL = "file_change";
const FILE_WRITE_RULE_TOOLS = new Set(["file_change", "apply_patch", "Edit", "Write", "MultiEdit", "NotebookEdit"]);

export interface CodexFileChangePolicyInput {
  cwd: string;
  requestCwd?: unknown;
  grantRoot?: unknown;
  changes: readonly Change[];
  protectedPaths?: readonly string[];
  projectRoot?: string;
}

function withinLexical(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function classifyCodexPath(
  root: string,
  rawPath: string,
  protectedPaths: readonly string[],
): ApprovalPathClassification {
  const resolvedRoot = resolve(root);
  const direct = classifyApprovalPath(resolvedRoot, rawPath, protectedPaths);
  if (
    !direct.outsideProject ||
    !rawPath ||
    rawPath.includes("\0") ||
    !isAbsolute(rawPath) ||
    rawPath.split(sep).includes("..")
  ) {
    return direct;
  }
  // On macOS, temp/workspace roots can sit behind a symlinked OS ancestor (e.g. /var -> /private/var)
  // while Codex reports canonical absolute paths. Re-classify against the physical root only when the
  // lexical target is inside it; any symlink *inside* the workspace is still resolved by classifyApprovalPath.
  try {
    const physicalRoot = realpathSync(resolvedRoot);
    if (physicalRoot !== resolvedRoot && withinLexical(physicalRoot, resolve(rawPath))) {
      return classifyApprovalPath(physicalRoot, rawPath, protectedPaths);
    }
  } catch {
    // Keep direct classification when the workspace root cannot be resolved.
  }
  return direct;
}

function resolveChangePath(base: string, rawPath: string): string {
  // Preserve traversal segments so classifyApprovalPath detects `..` explicitly.
  return isAbsolute(rawPath) ? rawPath : base + sep + rawPath;
}

function isValidPathString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0");
}

function hasDotfileComponent(relPath: string | undefined): boolean {
  return relPath?.split("/").some(segment => segment.startsWith(".")) ?? false;
}

function hasInWorkspaceSymlink(workspaceRoot: string, relPath: string | undefined): boolean {
  if (!relPath) return false;
  let current: string;
  try {
    current = realpathSync(resolve(workspaceRoot));
  } catch {
    return true;
  }
  for (const segment of relPath.split("/")) {
    if (!segment) continue;
    current = join(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      return true;
    }
  }
  return false;
}

/**
 * Returns true ONLY when `workspaceRoot` is a currently verified Bosun-managed worktree
 * (`<bosunStateRoot>/worktrees/<single-id>`) pinned by a live `rootIdentity`.
 * Used to exempt plain files strictly inside the active worktree from the blanket `~/.bosun`
 * ancestor guard while keeping all other `~/.bosun` state and sibling worktrees protected.
 */
export function isVerifiedManagedWorktree(
  workspaceRoot: string,
  bosunStateRoot: string,
  rootIdentity: DirectoryIdentity | undefined,
): boolean {
  if (!rootIdentity) return false;
  try {
    const resolvedWorkspace = resolve(workspaceRoot);
    if (!verifyTerminalDirectory({ path: resolvedWorkspace, ...rootIdentity })) return false;
    const physicalState = realpathSync(resolve(bosunStateRoot));
    const worktreesDir = join(physicalState, "worktrees");
    const wtStat = lstatSync(worktreesDir);
    if (!wtStat.isDirectory() || wtStat.isSymbolicLink()) return false;
    const physicalWorktrees = realpathSync(worktreesDir);
    if (physicalWorktrees !== worktreesDir) return false;
    const physicalWorkspace = realpathSync(resolvedWorkspace);
    const rel = relative(physicalWorktrees, physicalWorkspace);
    if (!rel || rel === "." || rel === ".." || rel.startsWith(".") || rel.includes(sep) || rel.includes("/")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Translate a Codex `item/fileChange/requestApproval` payload into Bosun's scoped ApprovalPolicyAction.
 * Fails closed (`protectedEdit` / `outsideProject` / `pathTargetsUnknown` / `kind: "unknown"`) on any
 * protected path, outside-project path, symlink escape, traversal, delete/rename, non-null grantRoot,
 * or malformed/unknown input.
 */
export function codexFileChangePolicyAction(input: CodexFileChangePolicyInput): ApprovalPolicyAction {
  const protectedPaths = input.protectedPaths ?? [];
  if (!isValidPathString(input.cwd) || !isAbsolute(input.cwd) || !Array.isArray(input.changes) || input.changes.length === 0) {
    return { tool: CODEX_FILE_CHANGE_TOOL, kind: "unknown", pathTargetsUnknown: true };
  }

  const workspaceRoot = resolve(input.cwd);
  const projectRoot = input.projectRoot && isAbsolute(input.projectRoot) && resolve(input.projectRoot) !== workspaceRoot
    ? resolve(input.projectRoot)
    : undefined;

  let outsideProject = false;
  let pathTargetsUnknown = false;
  let protectedEdit = false;
  let hasUnknownKind = false;
  let allCreates = true;
  const canonicalPaths: string[] = [];
  const lexicalPaths: string[] = [];
  const projectCanonicalPaths: string[] = [];
  const projectLexicalPaths: string[] = [];
  let projectOutside = false;
  let projectUnknown = false;

  // Validate optional request-level cwd (e.g. subdirectory inside workspaceRoot).
  let effectiveBase = workspaceRoot;
  if (input.requestCwd !== undefined && input.requestCwd !== null) {
    if (!isValidPathString(input.requestCwd) || input.requestCwd.split(sep).includes("..")) {
      pathTargetsUnknown = true;
      protectedEdit = true;
    } else {
      const cwdTarget = classifyCodexPath(workspaceRoot, input.requestCwd, protectedPaths);
      if (cwdTarget.outsideProject) outsideProject = true;
      if (!cwdTarget.resolved) pathTargetsUnknown = true;
      if (cwdTarget.protectedPath || cwdTarget.regularFileOrNew === true) protectedEdit = true;
      if (projectRoot) {
        const projCwdTarget = classifyCodexPath(projectRoot, resolveChangePath(workspaceRoot, input.requestCwd), protectedPaths);
        if (projCwdTarget.outsideProject) {
          outsideProject = true;
          projectOutside = true;
        }
        if (!projCwdTarget.resolved) {
          pathTargetsUnknown = true;
          projectUnknown = true;
        }
        if (projCwdTarget.protectedPath || projCwdTarget.regularFileOrNew === true) protectedEdit = true;
      }
      if (cwdTarget.resolved && !cwdTarget.outsideProject && !cwdTarget.protectedPath && cwdTarget.regularFileOrNew !== true) {
        effectiveBase = resolve(workspaceRoot, input.requestCwd);
      }
    }
  }

  // Non-null grantRoot requests a wider write root grant; never auto-approve silently.
  if (input.grantRoot !== undefined && input.grantRoot !== null) {
    protectedEdit = true;
    if (!isValidPathString(input.grantRoot)) {
      pathTargetsUnknown = true;
    } else {
      const grantTarget = classifyCodexPath(workspaceRoot, input.grantRoot, protectedPaths);
      if (grantTarget.outsideProject) outsideProject = true;
      if (!grantTarget.resolved) pathTargetsUnknown = true;
    }
  }

  const inspectPath = (rawPath: string) => {
    const candidate = effectiveBase === workspaceRoot ? rawPath : resolveChangePath(effectiveBase, rawPath);
    const target = classifyCodexPath(workspaceRoot, candidate, protectedPaths);
    if (target.outsideProject) outsideProject = true;
    if (!target.resolved || !target.canonical) pathTargetsUnknown = true;
    if (
      target.protectedPath ||
      target.regularFileOrNew !== true ||
      hasDotfileComponent(target.canonical) ||
      hasDotfileComponent(target.lexical) ||
      hasInWorkspaceSymlink(workspaceRoot, target.lexical) ||
      hasInWorkspaceSymlink(workspaceRoot, target.canonical)
    ) {
      protectedEdit = true;
    }
    if (target.canonical) canonicalPaths.push(target.canonical);
    if (target.lexical) lexicalPaths.push(target.lexical);

    if (projectRoot) {
      const projectCandidate = resolveChangePath(effectiveBase, rawPath);
      const projTarget = classifyCodexPath(projectRoot, projectCandidate, protectedPaths);
      if (projTarget.outsideProject) {
        outsideProject = true;
        projectOutside = true;
      }
      if (!projTarget.resolved || !projTarget.canonical) {
        pathTargetsUnknown = true;
        projectUnknown = true;
      }
      if (
        projTarget.protectedPath ||
        projTarget.regularFileOrNew !== true ||
        hasDotfileComponent(projTarget.canonical) ||
        hasDotfileComponent(projTarget.lexical) ||
        hasInWorkspaceSymlink(projectRoot, projTarget.lexical) ||
        hasInWorkspaceSymlink(projectRoot, projTarget.canonical)
      ) {
        protectedEdit = true;
      }
      if (projTarget.canonical) projectCanonicalPaths.push(projTarget.canonical);
      if (projTarget.lexical) projectLexicalPaths.push(projTarget.lexical);
    }
  };

  for (const change of input.changes) {
    if (!change || typeof change !== "object") {
      hasUnknownKind = true;
      pathTargetsUnknown = true;
      continue;
    }
    if (change.kind === "add") {
      // eligible create
    } else if (change.kind === "update") {
      allCreates = false;
    } else if (change.kind === "delete") {
      allCreates = false;
      protectedEdit = true;
    } else {
      allCreates = false;
      hasUnknownKind = true;
      pathTargetsUnknown = true;
    }

    if (!isValidPathString(change.path)) {
      hasUnknownKind = true;
      pathTargetsUnknown = true;
    } else {
      inspectPath(change.path);
    }

    if (change.movePath !== undefined) {
      allCreates = false;
      protectedEdit = true;
      if (!isValidPathString(change.movePath)) {
        pathTargetsUnknown = true;
      } else {
        inspectPath(change.movePath);
      }
    }
  }

  const kind: ApprovalPolicyAction["kind"] = hasUnknownKind ? "unknown" : allCreates ? "create" : "edit";
  return {
    tool: CODEX_FILE_CHANGE_TOOL,
    kind,
    ...(canonicalPaths.length > 0 && { paths: canonicalPaths }),
    ...(lexicalPaths.length > 0 && { lexicalPaths }),
    ...(outsideProject && { outsideProject: true }),
    ...(pathTargetsUnknown && { pathTargetsUnknown: true }),
    ...(protectedEdit && { protectedEdit: true }),
    ...(projectRoot && {
      projectRuleTarget: {
        ...(projectCanonicalPaths.length > 0 && { paths: projectCanonicalPaths }),
        ...(projectLexicalPaths.length > 0 && { lexicalPaths: projectLexicalPaths }),
        ...(projectOutside && { outsideProject: true }),
        ...(projectUnknown && { pathTargetsUnknown: true }),
      },
    }),
  };
}

/**
 * Evaluate Bosun's scoped approval policy for a Codex `item/fileChange/requestApproval`.
 * Restrictive (`deny` / `ask`) file-write path_glob rules apply across file-write tool names.
 */
export function evaluateCodexFileChangePolicy(
  mode: BosunMode,
  input: CodexFileChangePolicyInput,
  rules: readonly ApprovalPolicyRule[] = [],
): ApprovalPolicyDecision {
  const action = codexFileChangePolicyAction(input);
  const effectiveRules = rules.map(rule =>
    rule.effect !== "allow" && rule.pattern.kind === "path_glob" && FILE_WRITE_RULE_TOOLS.has(rule.tool)
      ? { ...rule, tool: CODEX_FILE_CHANGE_TOOL }
      : rule,
  );
  return evaluateApprovalPolicy(mode, action, effectiveRules);
}
