import { sha256 } from "@bosun/crypto";
import { b64u, commandDigest, type NativeIds } from "@bosun/protocol";
import { parseSpawnInput, parseSpawnTasksInput, parseTaskActionInput, TASK_MCP_NAME } from "../../subtasks/tools.ts";
import type { BindInput } from "../bind.ts";
import type { ApprovalChoice, ApprovalScope } from "../types.ts";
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
