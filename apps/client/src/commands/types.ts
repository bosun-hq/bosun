import type { MachineRemovalResult } from "../enrollment/device-removal";
import type { McpRisk, McpToolSetting } from "../data/mcp-inventory";
import type { MachineTaskPolicyPatch, PermissionCommand, ProfileId, PermissionMode, PermissionResult, Delivery, McpAuthResult, RuntimeBillingMode, RuntimeBillingRuntime, TerminalPolicyMode, WorkspaceCleanupAfter, WorkspaceAction, WorkspaceAttachSelection, WorkspaceSelection } from "@bosun/protocol";
import type { ScratchSource } from "../data/scratch";
import type { DiffAttempt, LiveDiffReply, ReviewableChange } from "../data/live-diff-notes";
import type { SecretDecision, SecretRequestBinding } from "../data/types";
import type { ProjectWorkspaces } from "@bosun/protocol";

export type RuntimeMode = PermissionMode | "auto";
export type PlanApprovalMode = RuntimeMode | PermissionMode | "approval-required";

export type ThreadProject =
  /** `"attach"` names an existing worktree: only on a machine that advertises `workspaceAttach`. */
  | ({ projectId: string } & (WorkspaceSelection | WorkspaceAttachSelection))
  | { projectId: null; workspace?: never; base?: never; worktree?: never };

export type NewThread = {
  machineId: string;
  runtime: string;
  model?: string;
  effort?: string;
  fast?: boolean;
  mode?: RuntimeMode | PermissionMode;
  /** The execution profile the person consented to on the DSH sheet (§5.3); required for a runtime that runs only under one. */
  profile?: ProfileId;
} & ThreadProject;

/** Next-turn patch of an existing thread (§5.9); an omitted field keeps its current value. */
export type ThreadSettings = { model?: string; effort?: string; fast?: boolean };

/** What a settings change on a thread with a recorded profile must name (§5.9): the runtime, its epoch and the profile it holds. */
export type ProfileFence = { expectedRuntime: string; expectedRuntimeEpoch: number; profile: ProfileId };

/** An adoption (§5.9): the header's runtime and epoch the person saw, and the profile they consented to. */
export type ProfileAdoption = ProfileFence;

export type ProjectThreadPrepared = { thread: string; item?: string };
export type ProjectThreadResult = { thread: string; message: "accepted" | "unconfirmed" };
export type NewThreadDescriptor = { thread: string; nonce: string };

export type MessageInput = {
  text: string;
  attachments?: { id: string; name: string; mime: string; size: number; blob?: string; fileKey?: string; storageId?: string }[];
  refs?: { ref: string }[];  // §5.2: `refs: [{ ref }]`, item ids only (labels stay local)
};

export type SendDelivery = { delivery: Exclude<Delivery, "steer"> } | { delivery: "steer"; expectedRun: string };

export type QueueEdit =
  | { text: string }
  | { cancel: true }
  | { retry: true }
  | { promote: true; expectedRun: string };

export type ApprovalOptions = { scope?: "once" | "session" | "project" | "machine" | "server_readonly"; mode?: PlanApprovalMode; feedback?: string;
  /** The request and bind the person reviewed. The signed source reads the current record before sending and
   * rejects with `bind_mismatch`, sending nothing, when either has changed (a batch pins them when it starts). */
  expectedBinding?: { request: string; bind: string };
  /** The execution profile the person approved on a subtask card that names one (§8.4). The source re-reads the record and
   * signs it only when the record names exactly this profile. */
  profile?: ProfileId };
export type QuestionAnswer = Record<string, { selected: string[]; other: string | null; note: string | null }>;
export type SecretDelivery = "use" | "runtime_login" | "file";

export interface CommandActions {
  revokeRememberedApproval?(machineId: string, rule: string): Promise<void>;
  permission?(machineId: string, command: PermissionCommand): Promise<PermissionResult>;
  restartSession?(thread: string): Promise<void>;
  sessionRestartOffered?(thread: string, item: string): Promise<boolean>;
  startMcpAuth?(machine: string, server: string): Promise<McpAuthResult>;
  completeMcpAuth?(machine: string, server: string, request: string, state: string, code: string): Promise<void>;
  setMcpTool?(machine: string, server: string, tool: string, setting: McpToolSetting): Promise<void>;
  classifyMcpTool?(machine: string, server: string, tool: string, risk: McpRisk): Promise<void>;
  revokeMcpRule?(machine: string, rule: string): Promise<void>;
  subtaskDiffs?(parent: string, attempt: DiffAttempt): Promise<(ReviewableChange & { item: string })[]>;
  sendDiffNotes?(reply: LiveDiffReply, isCurrent: () => boolean): Promise<void>;
  createThread(input: NewThread): Promise<string>;
  /** Lists and removes a machine's scratch directories with signed commands (§5.2.2, #586). */
  scratch?: ScratchSource;
  setPrivateNetwork?(machineId: string, enabled: boolean): Promise<void>;
  /** Saves the machine's terminal preference. Observe the effective mode through verified discovery (§5.12). */
  setTerminalPolicy?(machineId: string, mode: TerminalPolicyMode, ifRevision: number): Promise<void>;
  setRuntimeBilling?(machineId: string, runtime: RuntimeBillingRuntime, mode: RuntimeBillingMode, ifRevision: number): Promise<void>;
  /** Turns the machine's update checks on or off (§5.16). Observe the value through verified discovery. */
  setRuntimeUpdateChecks?(machineId: string, enabled: boolean, ifRevision: number): Promise<void>;
  importUsageHistory?(machineId: string): Promise<void>;
  refreshRuntimes?(machineId: string): Promise<void>;
  machineStatus?(machineId: string): Promise<{ inventorySeq: number; lastSeenAt: number }>;
  /** Revoke the exact enrolled machine after the user confirms. It may be offline. */
  removeMachine?: ((machineId: string) => Promise<MachineRemovalResult>) | undefined;
  refreshUsageSource?(target: string, sourceId: string): Promise<void>;
  removeUsageSource?(target: string, sourceId: string): Promise<void>;
  addUsageSource?(target: string, source: {url: string; key: string; header: string; runtime: string; fields: Record<string,string>}): Promise<void>;
  setRuntimeEnabled?(target: string, runtime: string, enabled: boolean, revision: number): Promise<void>;
  setUsageConsent?(target: string, allowedRuntimes: string[], revision: number): Promise<void>;
  renameMachine?(machineId: string, name: string, ifRevision: number): Promise<void>;
  setMachineTaskPolicy?(machineId: string, patch: MachineTaskPolicyPatch, ifRevision: number): Promise<void>;
  workspaceCleanupSettings?(machineId: string, after: WorkspaceCleanupAfter): Promise<void>;
  workspaceAction?(machineId: string, action: WorkspaceAction): Promise<void>;
  /** Lists a registered project's worktrees, branches and recent commits (§5.11 "Listing"). */
  projectWorkspaces?(machineId: string, projectId: string): Promise<ProjectWorkspaces>;
  startProjectThread?(input: NewThread, text: string, onQueued?: () => void,
    onPrepared?: (prepared: ProjectThreadPrepared) => void, attachments?: MessageInput["attachments"],
    descriptor?: NewThreadDescriptor): Promise<ProjectThreadResult>;
  promoteQueued(threadId: string, itemId: string): Promise<void>;
  retryQueued(threadId: string, itemId: string): Promise<void>;
  answer(threadId: string, itemId: string, answer: QuestionAnswer): Promise<void>;
  /** Signs a decline of a waiting question that offers one (`data.declinable`). */
  declineQuestion?(threadId: string, itemId: string): Promise<void>;
  provideSecret(threadId: string, itemId: string, value: string, delivery: SecretDelivery): Promise<void>;
  declineSecret(threadId: string, itemId: string): Promise<void>;
  canResolveChildSecret?(thread: string, item: string, expected: SecretRequestBinding): boolean;
  resolveChildSecret?(thread: string, item: string, expected: SecretRequestBinding, decision: SecretDecision): Promise<void>;
  deleteSecret(threadId: string, itemId: string): Promise<void>;
}
