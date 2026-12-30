import { checkMachineSettingsDeadline, MACHINE_SETTINGS_NETWORK_OPS, parseMachineSettingsCommand, readMachineSettings, type PermissionMode } from "@bosun/protocol";
import { CommandLanes, commandLaneKey } from "./command-lanes.ts";
import { RUNTIME_IDS } from "@bosun/identity";
import { ReportedUsage } from "./inventory/reported-usage.ts";
import { HttpUsage } from "./inventory/http-usage.ts";
import { MachineLabel, RuntimePreferences } from "./machine-settings.ts";
import { VERSION } from "./version.ts";
import { isGitHubPreviewOp, parseGitHubPreviewRequest, type GitHubTarget } from "@bosun/protocol";
import { GitHubPreviews, type PreviewProject } from "./github-preview/service.ts";
import { PreviewError, PreviewGitHub } from "./github-preview/provider.ts";
import { openHistoricalClientCommand, parseThreadDeleteCommand, THREAD_DELETE, type ThreadDeletionHead, type ThreadDeleteState } from "@bosun/identity";
import { checkpointThreadPurge, purgeThreadLocal, type RetiredWorkspace } from "./thread-deletion-local.ts";
import { ThreadDeletionWriter, type DeletionDependency, type FrozenDeletion } from "./thread-deletion.ts";
import { isImportSuppressed, syncSchemaVersion } from "./eventlog.ts";
import { nativeHistoryScope } from "./native-history/index.ts";
import { MAX_PERMISSION_RULES, progressTerminal, type RecordEnvelope } from "@bosun/protocol";
import { classifyTool, READ_TOOLS } from "./adapters/claude/map.ts";
import { RememberedApprovalStore, type RememberedApprovalContext } from "./remembered-approval.ts";
import { realpathSync, statSync } from "node:fs";
import { PERMISSION_CLIENT_OPS, parsePermissionCommand, readPermissionResult } from "@bosun/protocol";
import { ApprovalPolicyStore } from "./approval-policy-store.ts";
import { RemoteRecall } from "./recall/remote.ts";
import { readThreadChain, threadLive } from "./recall/chain.ts";
import type { CarryRead } from "./subtasks/carry.ts";
import { RecallHistory } from "./recall/history.ts";
import { parseRecallGrant, RECALL_GRANT, RECALL_REGISTRATION, recallTools } from "./recall/tools.ts";
import { AccountSettingsSubscription, usageLimitDefaults } from "@bosun/identity/account-settings";
import { buildRecoveryRotationSupport, Keyring, openGrant, verifyRecoveryRotationSupportRequest } from "@bosun/identity";
import { resolveSettings, type RunSettings } from "./thread-settings.ts";
import { IMPLEMENTED_PROFILES, runtimeProfile, type ProfileId } from "@bosun/protocol";
import { advertisedProfiles, headerProfile, profileMachine, profilesEnforced, type ProfileMachine } from "./profiles.ts";
import { childRuntimeMatches, wireSpawn } from "./subtasks/profile-children.ts";
import { profileChildTarget } from "./subtasks/user-retry.ts";
import { FORK_CLIENT_OPS, MCP_CLIENT_OPS } from "@bosun/protocol";
import { McpManagement, type ManagedMcpRegistration } from "./mcp/management.ts";
import { McpRules } from "./mcp/rules.ts";
// bosund core: identity, state, relay session, command dispatch and thread runtimes (BOS-106).
//
// Relay session (protocol §9): after `welcome` the relay drains this device's mailbox in FIFO order and
// sends `mailbox_end`. Commands are applied strictly one at a time, in arrival order. No run starts before
// the current session's `mailbox_end`, so a cancel queued behind a send while we were offline wins.
//
// Identity (#108, §11): on every session bosund first brings its verified device list up to date from the relay
// (`devs`), then processes the mailbox. Live `dev` entries extend it. A fork freeze is persisted (identity.ts).
//
// Command handling (#113 items 2–3, #109 review):
// 1. Parse the closed envelope; malformed input is dropped (transport only, no ledger entry, no reply).
// 2. Authenticate (`identity.openCommand`: device list, signature, sealed box).
//    Unauthenticated input is acked at the transport level and dropped: it never touches the dedupe ledger, so
//    it cannot reserve the id of a genuine command. A sender whose checkpoint is ahead of our list
//    (`list_behind`) makes us fetch the missing entries and retry once; if it is still ahead, the command
//    stays in the mailbox (not acked) for the next session.
// 3. Dedupe by (authenticated sender, command id) with a digest of the operation body. An exact replay re-sends the
//    original result (same result id) without side effects; a reused id with other content is dropped.
// 4. Only client devices may use the client ops (a machine's message is never recorded as the user's).
// 5. Commit the disposition with any local mutation or write a durable intent before native handoff. Store the sealed reply before acking the
//    mailbox item. Results go to the sender's mailbox; unsent ones are re-sent on every new session.
import { limitResumePending, type LimitClock } from "./thread-limit.ts";
import { evaluate, HOST_PROOF, type ProofSystem } from "./process-proof.ts";
import { canonicalize, ed25519Verify, recordSigningHash, type BlobReference } from "@bosun/crypto";
import { ThreadBlobTransfers } from "@bosun/crypto/blob-transfer";
import { enqueueThreadS3Deletes, S3DeleteOutbox, type S3DrainResult, type S3OutboxStatus } from "./s3-outbox.ts";
import { DaemonUserS3Storage } from "./s3-storage.ts";
import { defaultNewId, type AdapterSink, type BosunMode, type Failure, type NativeChildBinding, type NativeChildSink, type RunOutcome } from "./adapters/types.ts";
import { restrictiveRules } from "./adapters/managed-acp/adapter.ts";
import { effectiveMode, modeRank } from "./adapters/mode.ts";
import { redactHistoryText, withinContextBudget } from "./session-context.ts";
import { workspaceGit, workspaceStatus } from "./projects/workspace-git.ts";
import { endedUnsent, offeredText, type CarryFetch, formatPeerMessageForDelivery, isTerminal, MAX_PEER_BATCH_BYTES, MAX_PEER_MESSAGE_BYTES, MAX_TASK_RESULT_BYTES, selectPeerDeliveryBatch, SubtaskJournal, Subtasks, RetryInvariantError, type Admit, type AttemptId, type StartChild, type ChildRun, type ParentAttempt, type PeerMessage, type ResultClaim, type SealedSpawn, type Spawn, type TaskAck } from "./subtasks/index.ts";
import type { TargetAttempt } from "./subtasks/journal.ts";
import { TaskToolError, TaskTools, type TaskCaller, type TaskTarget, type TaskToolsHost } from "./subtasks/tools.ts";
import { checkResultSchema } from "./subtasks/result-schema.ts";
import { DirectQueueBudget, newThread, isDeviceId, openDiscovery, parseCommandEnvelope, parseMachineDirectSet, projectThreadMeta, readProjectSummaries } from "@bosun/identity";
import {
  b64u, CAPTURE_REF, commandDigest, envelopeBytes, type FramePayload, FrameSender, fromB64u, headerOf, isDirectId, isRelayLoopback, isTerminalEnvelopeId, isTerminalOp, LIMIT_ITEM, MAX_ENVELOPE_BYTES, openFrame,
  genesisHash, openRecord, parseCommandResult, parseFailure, parseLimitRecord, parseRecordEnvelope, parseTimelineCapture, ProtocolError, resultCommandId, resultReason,
  isClientTaskCancellation, parseTaskClientCommand, makeTaskOutputData, parseTaskAckOrchestration, TASK_OUTPUT_ENVELOPE_BYTES,
  SCRATCH_DIRECTORY_OPS, parseScratchCommand, MAX_TERMINAL_POLICY_TTL_MS, parseTerminalPolicySet, TERMINAL_POLICY_SET,
  MAX_RUNTIME_BILLING_TTL_MS, parseRuntimeBillingSet, RUNTIME_BILLING_SET,
  MAX_RUNTIME_UPDATE_CHECKS_TTL_MS, parseRuntimeUpdateChecksSet, RUNTIME_UPDATE_CHECKS_SET,
  CODEX_RESET_CREDIT_DETAILS, parseCodexResetCreditDetailsCommand, readCodexResetCreditDetails,
  PROJECT_REMOVE, type TerminalPolicySnapshot,
  type LimitState, type RecordBody, type TerminalBinding, TASK_POLICY_CLIENT_OPS, type ResultReason, WORKSPACE_ATTACHMENT_ITEM, WORKSPACE_CLIENT_OPS, parseWorkspaceCommand, parseProjectWorkspacesCommand,
  type CommandResultBody,
} from "@bosun/protocol";
import { CLIENT_OPS, type CommandBody, CommandError, parseCommandBody, type ThreadForkCommand } from "./commands.ts";
import {
  type ForkIntent, forkIntent, type ForkSeedContent, forkRoute, forkSeedContent, openForkState, type PreparedFork, resolveForkCut, runtimeEpochOf,
  sameForkIntent, sameForkRoute, sealForkState, threadForkedNotice,
} from "./thread-fork.ts";
import { threadForkEnabled } from "./thread-fork-switch.ts";
import { attachmentSpool, prepareAttachments, resetAttachmentSpool, threadAttachmentSpool } from "./attachments.ts";
import { ProjectFileError } from "./files/index.ts";
import { attachWorktree } from "./projects/attach-targets.ts";
import { attachmentItem, setAttachmentState } from "./projects/attachments.ts";
import { listProjectWorkspaces, type ListingHost } from "./projects/listing.ts";
import { fileSpoolBudget, FRAME_TTL_MS, isFileOperation, parseFileRequest, prepareFileResult } from "./files/results.ts";
import { type GitHubOptions } from "./prs/index.ts";
import { isPrReadOperation, parsePrRead, readPr } from "./prs/reads.ts";
import { GitHub } from "./prs/github.ts";
import { PR_CHECKOUT, parsePrCheckoutRequest } from "@bosun/protocol";
import { CheckoutConfigRefusal, PrCheckout, checkoutDirectoryPin, type CheckoutBinding } from "./prs/checkout.ts";
import { join } from "node:path";
import { workspacePrMergeTime } from "./projects/workspace-base.ts";
import { runArgv } from "./exec.ts";
import { projectGit } from "./projects/git.ts";
import { WORKSPACE_CLEANUP_INTERVAL, Workspaces } from "./projects/workspaces.ts";
import { PrWatchers } from "./prs/watchers.ts";
import { ReadAccess } from "./refs/access.ts";
import { gitBase, mapFileReference, parseReferenceRecord, RefError, resolveReference } from "./refs/index.ts";
import { parseTaskReferences, TaskReferenceReads } from "./refs/task-references.ts";
import { TaskRefGrants } from "./refs/task-grants.ts";
import { appendMessageReference, appendTerminalReference, type TerminalSelection } from "./refs/terminal-reference.ts";
import type { DeviceInfo, IdentityProvider, OpenedCommand } from "./identity.ts";
import { type DiscoveryOptions, InventoryPublisher } from "./inventory/discovery.ts";
import { inventoryFailureCode, isBoundedLogId, relayLogCode } from "./log-fields.ts";
import { ProjectFolderBrowser } from "./projects/browser.ts";
import { FileProjectRegistry, type Project, type ProjectRegistry } from "./projects.ts";
import { ProjectRetirement } from "./projects/retirement.ts";
import type { TerminalAccount } from "./terminal/account.ts";
import type { LocalTerminalPolicy } from "./terminal/policy.ts";
import { TerminalPreferenceStore } from "./terminal/preference.ts";
import { RuntimeBillingPreferences } from "./billing/preferences.ts";
import { RuntimeUpdates, type RuntimeUpdatesHost } from "./runtime-updates/service.ts";
import { RuntimeBillingUnavailable } from "./billing/dispatch.ts";
import { probeTerminalDirectory, sameTerminalDirectory, verifyDirectoryName, verifyTerminalDirectory, type DirectoryIdentity } from "./terminal/cwd.ts";
import { ThreadTerminals } from "./terminal/service.ts";
import { DevPorts } from "./ports/service.ts";
import { DirectLan } from "./direct-lan.ts";
import type { PrivateRoute } from "./direct-listener.ts";
import type { PortLaunch } from "./ports/system.ts";
import { MachinePush } from "./push.ts";
import { RelayClient, type RelayMessage, type RelaySettings } from "./relay-client.ts";
import { MailboxRetry } from "./mailbox-retry.ts";
import { EphemeralFrames, type FrameScope } from "./ephemeral-frames.ts";
import { SECRET_OPS, SecretService, type SecretServiceOptions } from "./secrets/index.ts";
import { SnapshotMetaReplay } from "./snapshot-meta.ts";
import { SnapshotMaintenance, type CaptureHead, type SnapshotProofSource } from "./snapshots.ts";
import type { CommandDisposition, CommandProgress, DaemonStore, PreparedThread, PrivateReply, ReadScope, ThreadInfo } from "./store.ts";
import { T3AttachmentPublication } from "./t3/attachment-publication.ts";
import { T3Publisher } from "./t3/publication.ts";
import { nativeHistoryStagedId, stageNativeHistory } from "./native-history/staging.ts";
import { formatImportContext, importedSource, openContinuation, openNativeImportGenesis, prepareImportContext, prepareNativeContinuation, startNativeContinuation, verifiedImportProject } from "./native-history/continuation.ts";
import { isScratchHistoryPath, pickedHistoryHeader, pinNativeHistoryWorkspace, resolveNativeHistoryGroup, type NativeHistoryWorkspace } from "./native-history/project.ts";
import { bosunPaths, type Env } from "./config.ts";
import { folderProbeRoot } from "./projects/folder-probe.ts";
import { type AdapterFactory, type ApplyResult, type CommandContext, ThreadRuntime } from "./thread.ts";
import { approvalDiffStats } from "./adapters/approval-display.ts";
import { isRegisteredTaskDirectory } from "./incoming-task-policy.ts";
import { can } from "./runtimes/registry.ts";
import { AGY } from "./runtimes/agy.ts";
import { CLAUDE } from "./runtimes/claude.ts";
import { CODEX } from "./runtimes/codex.ts";
import { cutUtf8, envelopeHash, RecordTooLargeError, ThreadWriter, Uplink } from "./writer.ts";
import { ScratchWorkspace } from "./scratch/files.ts";
import { ScratchPrivacy } from "./scratch/privacy.ts";
import { ScratchDirectoryManagement } from "./scratch/removal.ts";
import { ArtifactError, ArtifactService, serveArtifactIpc, type ArtifactIpcHandle } from "./artifacts/index.ts";

export interface BosundOptions {
  home: string;
  /** Injected only for local integration fixtures. */
  secretTestOptions?: Pick<SecretServiceOptions, "verifyMemoryProtection" | "fetch">;
  /** HTTPS transport injection for the local attachment integration fixture. */
  blobFetch?: typeof fetch;
  /** Enables the command only for disposable signed loopback conformance fixtures. */
  threadDeletionFixture?: true;
  /** Opt in with a complete signed metadata source. Default activation requires negotiated replay. */
  snapshotProofs?: SnapshotProofSource;
  store: DaemonStore;
  identity: IdentityProvider;
  openAdapter: AdapterFactory;
  projects: ProjectRegistry;
  /** Relay to connect to; null runs local-only (no commands arrive). */
  relay: RelaySettings | null;
  onRelayReady?(): void;
  log: (line: string) => void;
  now?: () => number;
  limitClock?: LimitClock;
  /** What the daemon reads about the boot and receiving processes (the stop proof, §5.7). */
  processProof?: ProofSystem;
  quota?: AdapterSink["quota"];
  discovery?: DiscoveryOptions;
  /** §5.16: what the runtime CLI update checks need of this machine. Without it the writer offers no setting. */
  runtimeUpdates?: RuntimeUpdatesHost;
  mcpRegistrations?: () => readonly ManagedMcpRegistration[];
  nativeHistoryEnv?: Env;
  nativeHistoryEnabled?: boolean;
  taskApprovalCap?: PermissionMode;
  /** `nativeProfiles` from `config.json`, read once at startup (§11.5). */
  nativeProfiles?: unknown;
  enrollmentFenced?: boolean;
  onEnrollmentRevoked?(verified: boolean): void;
  github?: GitHubOptions;
  /** Runner injection for disposable signed Git checkout fixtures. */
  prCheckoutFixtureRunner?: ConstructorParameters<typeof PrCheckout>[3];
  /** Supplies the verified target directory and target cap to the session-bound MCP broker. */
  taskMcp?: {
    targets(): readonly TaskTarget[];
    cap(target: string): BosunMode | undefined;
    /** Standalone loopback admission; #42 supplies the authoritative policy fence. */
    admit?(spawn: Spawn, parent: string): Admit;
  };
  taskOrchestration?: { maxActiveChildren?: number; queueLimit?: number; allowChildSpawn?: boolean };
  /** Heartbeat frames while a run is active (protocol §4: 15 s). 0 disables. */
  heartbeatMs?: number;
  appendTimeoutMs?: number;
  relayBackoff?: { minDelayMs?: number; maxDelayMs?: number };
  /** Envelope budget for records (tests lower it); default MAX_ENVELOPE_BYTES. */
  maxRecordBytes?: number;
  developmentPorts?: boolean;
  terminalAccess?(): LocalTerminalPolicy | undefined;
  /** Use an isolated login home for a local PTY integration fixture. */
  terminalFixtureAccount?: TerminalAccount;
  /** Override encrypted blob upload/touch for Artifacts in tests or local fixtures. */
  artifactBlobs?: {
    upload(thread: string, plaintext: Uint8Array, signal?: AbortSignal): Promise<BlobReference>;
    touch?(thread: string, blobs: readonly string[]): Promise<void>;
  };
  /** Optional archived check override (supplements thread header `archived` flag). */
  isThreadArchived?(thread: string): boolean;
  /** Set to false to skip starting the local `bosun artifact` IPC listener. */
  artifactIpc?: boolean;
}

const INVENTORY_REFRESH_MS = 10 * 60_000;
const PRIVATE_SEND_TIMEOUT = 10_000;
const SELF_GRANT_TIMEOUT = 10_000;
const PREPARE_RETRY_MS = 1_000;
const MAX_PREPARE_RETRY_MS = 30_000;
const PEER_WAKE_BASE_RETRY_MS = 2_000;
const PEER_WAKE_MAX_RETRY_MS = 30_000;
const PEER_WAKE_MAX_RETRIES = 6;
const PERMANENT_PEER_WAKE_OUTCOMES = new Set([
  "closed", "cancelled", "stale_attempt", "unknown_item", "invalid", "too_large",
  "not_found", "target_revoked", "denied", "not_client", "wrong_account", "revoked_device", "thread_deleted",
]);
const TERMINAL_SELF_GRANT_REJECTIONS = new Map<string, ResultReason>([
  ["key_conflict", "conflict"], ["invalid", "invalid"], ["bad_thread_id", "bad_thread_id"],
  ["bad_signature", "invalid"], ["author_mismatch", "invalid"], ["wrong_account", "wrong_account"],
]);
const SENDER_QUOTA = 256 * 1024 * 1024;
const WRITER_QUOTA = 1024 * 1024 * 1024;
const PR_MERGE_OPERATIONS = new Set(["pr.mergeTarget", "pr.merge"]);

const INCOMING_TASKS = "incoming_tasks";
const SEVEN_DAYS = 7 * 24 * 3600 * 1000;
// Enable production admission only after combined conformance review.
const THREAD_CREATED = { outcome: "accepted", disposition: "applied", item: "itm_thread" } as const;
const IMPORT_CONTINUED = { outcome: "accepted", disposition: "applied" } as const;
type LivePath = "relay" | PrivateRoute;
type SelfGrantOutcome = "stored" | "retry" | ResultReason;


const AGY_NOT_INSTALLED: Failure = { class: "runtime_unavailable", retryable: false, message: "Antigravity is not installed on this machine" };
const AGY_SIGNED_OUT: Failure = { class: "runtime_unavailable", retryable: false, message: "Antigravity requires sign-in" };
export class Bosund {
  readonly threads = new Map<string, ThreadRuntime>();
  private agyChanges: (() => void) | undefined;
  readonly uplink: Uplink;
  readonly subtasks: Subtasks;
  readonly artifacts: ArtifactService;
  readonly artifactIpc: ArtifactIpcHandle | undefined;
  private readonly sentTaskAcks = new Set<string>();
  private readonly frameSender: FrameSender;
  private readonly relay: RelayClient | null;
  private readonly push: MachinePush | undefined;
  private readonly blobs: ThreadBlobTransfers | null;
  private readonly userS3: DaemonUserS3Storage;
  private readonly s3Outbox: S3DeleteOutbox;
  private readonly snapshots?: SnapshotMaintenance;
  private snapshotMeta: SnapshotMetaReplay | undefined;
  private snapshotSession = new AbortController();
  private readonly attachmentDir: string;
  private readonly grantFirst: boolean;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  /** True once the current session's mailbox drain reached `mailbox_end` (always true without a relay). */
  private drained: boolean;
  private manualContinues: RelayMessage[] = [];
  private heldTaskFollowUps: RelayMessage[] = [];
  /** Relay session counter: a `mailbox_end` only ends the drain of the session it arrived on. */
  private session = 0;
  private identityReady = false;
  readonly mcp: McpManagement;
  private readonly projectFolders?: ProjectFolderBrowser;
  private readonly inventory: InventoryPublisher | undefined;
  /** The native execution profiles this machine executes until the next start. */
  private readonly profileMachine: ProfileMachine;
  private readonly retirement: ProjectRetirement | undefined;
  private projectRetirementReady = false;
  private inventoryTimer: ReturnType<typeof setInterval> | undefined;
  private quotaTimer: ReturnType<typeof setInterval> | undefined;
  private quotaRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private discoveryPublishTimer: ReturnType<typeof setTimeout> | undefined;
  private stopProjectWatch: (() => void) | undefined;
  private grantAfter: number | undefined;
  private readonly selfGrants = new Map<string, { response: Promise<SelfGrantOutcome>; settle: (outcome: SelfGrantOutcome) => void }>();
  private prepareRetry: ReturnType<typeof setTimeout> | undefined;
  private prepareRetryDelay = PREPARE_RETRY_MS;
  private readonly lanes = new CommandLanes((e) => this.log(`command loop error=${errorName(e)}`));
  /** Collects one `devs` page (§11.5) while a fetch is in flight. */
  private devPage: { after: number; entries: unknown[]; resolve: (end: RelayMessage | null) => void } | null = null;
  private stopping = false;
  private secrets: SecretService | null = null;
  private readonly reads: ReadAccess;
  private readonly recallHistory: RecallHistory;
  private readonly taskReferenceReads = new TaskReferenceReads();
  private readonly ports: DevPorts | undefined;
  private readonly terminals: ThreadTerminals | undefined;
  private readonly terminalPreferences: TerminalPreferenceStore | undefined;
  private readonly billingPreferences: RuntimeBillingPreferences;
  private readonly runtimeUpdates: RuntimeUpdates | undefined;
  private readonly privateDirect: DirectLan | undefined;
  private readonly livePaths = new Map<string, LivePath>();
  private readonly mailboxRetry: MailboxRetry;
  private readonly ephemeralFrames = new EphemeralFrames();
  private ephemeralRetry: ReturnType<typeof setTimeout> | undefined;
  private readonly taskGrants: TaskRefGrants;
  /** The default models each target last published, as the retry cards were written. */
  private readonly retryDefaults = new Map<string, string>();
  private readonly recovered = new Set<string>();
  private readonly recovering = new Set<string>();
  private readonly recoveryFailed = new Set<string>();
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly deletions: ThreadDeletionWriter;
  private readonly deletionWork = new Map<string, Promise<void>>();
  private readonly deletionReceipts = new Map<string, (receipt?: ThreadDeleteState) => void>();
  private deletionRetry: ReturnType<typeof setTimeout> | undefined;
  private readonly commandAdmissions = new Map<string, number>();
  private readonly deletionHeadProbes = new Map<string, { epoch: number; settle(head: ThreadDeletionHead | null): void }>();
  private readonly rotationHeadProbes = new Map<string, number>();
  private readonly prs: PrWatchers;
  private readonly githubPreviews: GitHubPreviews;
  private readonly activePreviews = new Set<string>();
  private readonly activeRefreshes = new Map<string, Promise<void>>();
  private checkingPreviewReply = false;
  private readonly t3Publisher: T3Publisher;
  private t3Publication: Promise<void> | undefined;
  private nativeHistoryActive: boolean;
  private nativeHistoryConsentRevision = 0;
  private nativeHistoryScanDue = 0;
  private nativeHistoryRegistryRevision = 0;
  private nativeHistoryGroupedRevision = -1;
  private taskRelaySession: number | undefined;
  private readonly taskHeartbeatSubscriptions = new Set<string>();
  private readonly childLaunches = new Set<string>();
  private readonly childFolderRetry = new Map<string, number>();
  private readonly childInterrupts = new Set<number>();
  private readonly peerWakes = new Set<string>();
  private readonly peerWakeRetry = new Map<number, { attempts: number; nextAt: number }>();
  private readonly remotePolicyCaps = new Map<string, { key: string; seq: number; cap: PermissionMode | undefined }>();
  private readonly taskSendReceipts = new Map<string, {
    target: string;
    settle: (outcome: { outcome: string; run?: string; item?: string }) => void;
  }>();
  private readonly taskTools?: TaskTools;
  private readonly workspaces: Workspaces;
  private readonly prCheckout: PrCheckout;
  private readonly inFlightCommands = new Map<string, { digest: string; done: Promise<void> }>();
  /** Commands reading a child's history off the serial command chain (§8.8), and what cancels their reads. */
  private readonly carryCommands = new Set<Promise<void>>();
  private readonly carryAbort = new AbortController();
  private codexDetailInFlight = false;
  private readonly retiringChildRuns = new Map<string, string>();
  private readonly childResourceClosures = new Set<string>();
  private readonly scratch: ScratchWorkspace | undefined;
  private readonly scratchRoot: string;
  private readonly scratchManagement: ScratchDirectoryManagement | undefined;
  private readonly scratchPrivacy = new Map<string, ScratchPrivacy>();
  private workspaceTimer: ReturnType<typeof setInterval> | undefined;
  private readonly targets: () => readonly TaskTarget[];
  private taskTimer: ReturnType<typeof setInterval> | undefined;
  private taskPumpQueued = false;
  private readonly taskResultRetryAt = new Map<number, number>();
  private readonly fileSpools = new Map<string, number[]>();
  private settings: AccountSettingsSubscription | undefined;
  private readonly settingsKeys: Keyring;
  private maintenance: ReturnType<typeof setInterval> | undefined;
  private privateSend: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;
  private projectRefresh: Promise<void> | undefined;

  private readonly httpUsage: HttpUsage;
  private readonly runtimePrefs: RuntimePreferences;
  private readonly machineLabel: MachineLabel;
  private readonly approvalRules: ApprovalPolicyStore;
  private readonly rememberedApprovals: RememberedApprovalStore;

  constructor(private readonly opts: BosundOptions) {
    this.nativeHistoryActive = !!opts.nativeHistoryEnv && (opts.nativeHistoryEnabled ?? true);
    this.profileMachine = profileMachine(opts.nativeProfiles);
    if (profilesEnforced()) this.fenceDisabledProfiles();
    this.settingsKeys = new Keyring(opts.identity.account);
    this.httpUsage = new HttpUsage(opts.store, opts.identity.account + "/" + opts.identity.machine.device, INVENTORY_REFRESH_MS);
    this.runtimePrefs = new RuntimePreferences(opts.store.log.db, opts.identity.account, opts.identity.machine.device);
    this.machineLabel = new MachineLabel(opts.store.log.db, opts.identity.account, opts.identity.machine.device);
    this.now = opts.limitClock?.now ?? opts.now ?? Date.now;
    if (opts.threadDeletionFixture && (!opts.relay || opts.relay.token !== undefined ||
        new URL(opts.relay.url).protocol !== "ws:" || !isRelayLoopback(new URL(opts.relay.url).hostname))) {
      throw new Error("Thread deletion fixtures require signed loopback transport");
    }
    this.deletions = new ThreadDeletionWriter(opts.store, opts.identity, this.now);
    this.mailboxRetry = new MailboxRetry(this.now, () => this.flushMailboxRetries());
    this.approvalRules = new ApprovalPolicyStore(opts.store.log.db, {
      owner: opts.identity.machine.device,
      openCommand: authorization => opts.identity.openCommand(authorization),
      openHistoricalCommand: authorization => openHistoricalClientCommand(authorization, {
        list: opts.identity.list, me: opts.identity.machine,
      }),
      canCreate: () => this.canCreatePermissionRule(),
      sessionForThread: thread => {
        const adapter = this.threads.get(thread)?.currentAdapter;
        return adapter && !adapter.isClosed ? adapter.runtimeGen : undefined;
      },
      projectIdentity: project => this.permissionProjectRegistration(project),
      supports: rule => {
        if (!this.opts.openAdapter.permissionModeCap?.(CLAUDE.id)) return false;
        const { pattern, tool } = rule;
        if (pattern.kind === "argv_prefix" && rule.effect === "allow") return false;
        if (pattern.kind === "path_glob" && classifyTool(tool) !== "file_change" &&
            !READ_TOOLS.has(tool)) return false;
        if (pattern.kind === "mcp_tool") return false;
        if (rule.scope !== "session" || !rule.thread) {
          return ![...this.threads.values()].some(runtime => runtime.info.runtime !== CLAUDE.id && runtime.workspaceBusy &&
            (rule.scope === "machine" || runtime.info.project === rule.project));
        }
        return opts.store.thread(rule.thread)?.runtime === CLAUDE.id &&
          !opts.store.item(rule.thread, "itm_thread")?.data.parent;
      },
      now: this.now,
    });
    this.rememberedApprovals = new RememberedApprovalStore(opts.store.log.db, {
      owner: opts.identity.machine.device, openCommand: authorization => opts.identity.openCommand(authorization),
      openHistoricalCommand: authorization => openHistoricalClientCommand(authorization, {
        list: opts.identity.list, me: opts.identity.machine,
      }),
      canCreate: () => this.canCreatePermissionRule(),
      projectRegistration: project => this.permissionProjectRegistration(project),
      sessionForThread: thread => {
        const adapter = this.threads.get(thread)?.currentAdapter;
        return adapter && !adapter.isClosed ? adapter.runtimeGen : undefined;
      },
      now: this.now,
    });
    this.frameSender = new FrameSender(this.now);
    this.log = opts.log;
    this.drained = opts.relay === null;
    this.grantFirst = !!opts.relay && opts.relay.token === undefined;
    this.billingPreferences = new RuntimeBillingPreferences(opts.store.log.db, bosunPaths(opts.home),
      opts.identity.account, this.deviceId, opts.openAdapter.runtimeBillingState ?? (() => undefined));
    const scratchWorkspace = new ScratchWorkspace(opts.home);
    this.scratchRoot = scratchWorkspace.root;
    if (this.grantFirst) {
      if (scratchWorkspace.available()) this.scratch = scratchWorkspace;
      this.scratchManagement = new ScratchDirectoryManagement({
        store: opts.store, files: this.scratch, device: opts.identity.machine.device, now: this.now,
        owns: thread => opts.store.isScratchThread(thread) &&
          (this.deletions.ownsRetiredThread(thread) ||
            this.ownsScratch(thread) && this.reads.ownedRecord(thread, 0, 1)?.data.project === null),
        busy: thread => opts.store.scratchQueued(thread) || this.threads.get(thread)?.workspaceBusy === true,
        closeIdle: thread => this.threads.get(thread)?.closeIdleWorkspaceAdapter(),
      });
    }
    const directBudget = new DirectQueueBudget();
    this.relay = opts.relay
      ? new RelayClient({
        url: opts.relay.url,
        ...(opts.relay.openSocket && { openSocket: opts.relay.openSocket }),
        ...(opts.relay.token !== undefined ? { token: opts.relay.token }
          : { deviceAuth: { account: opts.identity.account, device: opts.identity.machine } }),
        deviceId: opts.identity.machine.device,
        log: opts.log,
        onSession: (online, metaResume, metaCompact, push) => this.onSession(online, metaResume, metaCompact, push),
        onMessage: (msg) => this.onMessage(msg),
        onDisconnect: (code, reason) => {
          this.onDisconnect();
          if (code === 4403 && reason === "revoked") this.stopForRevocation(false);
        },
        ...(opts.relay.liveRelayUrl && { liveRelayUrl: opts.relay.liveRelayUrl }),
        directQueueBudget: directBudget,
        directReady: () => this.identityReady && this.drained && !opts.identity.list.frozen &&
          opts.identity.list.isActive(this.deviceId),
        directPeer: device => opts.identity.list.isActive(device) && opts.identity.list.get(device)?.role === "client",
        onDirectLoss: () => this.dropLivePath("relay", undefined, true),
        onDirectPeer: (device, online) => {
          if (!online) this.dropLivePath("relay", device, true);
        },
        ...(opts.relayBackoff?.minDelayMs !== undefined ? { minDelayMs: opts.relayBackoff.minDelayMs } : {}),
        ...(opts.relayBackoff?.maxDelayMs !== undefined ? { maxDelayMs: opts.relayBackoff.maxDelayMs } : {}),
      })
      : null;
    const relay = this.relay;
    if (opts.discovery && relay && this.grantFirst && (process.platform === "darwin" || process.platform === "linux")) {
      const db = opts.store.log.db;
      db.run(`CREATE TABLE IF NOT EXISTS bosun_private_direct (
        account TEXT NOT NULL, machine TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        PRIMARY KEY(account, machine)
      ) STRICT`);
      this.privateDirect = new DirectLan({
        home: opts.home, identity: opts.identity, now: this.now, budget: directBudget,
        enabled: db.query<{ enabled: number }, [string, string]>("SELECT enabled FROM bosun_private_direct WHERE account = ? AND machine = ?")
          .get(opts.identity.account, opts.identity.machine.device)?.enabled === 1,
        authority: () => this.identityReady && this.drained && !opts.identity.list.frozen &&
          opts.identity.list.isActive(this.deviceId) ? relay.directAuthority() : undefined,
        requestKeys: () => relay.send({ v: 0, t: "relay_keys_request" }),
        publish: force => this.publishInventory(force),
        onFrame: (frame, path) => this.receiveDirect(frame, path),
        onClose: path => this.dropLivePath(path, path.device, true),
        onFailure: id => this.directUnavailable(id),
      });
    }
    if (relay && this.grantFirst) this.push = new MachinePush(opts.identity, opts.store, this.now, msg => relay.send(msg),
      thread => !this.runtimePrefs.snapshot().disabled.includes(opts.store.thread(thread)?.runtime ?? ""));
    const allowInsecureLoopbackBlob = opts.relay ? (() => {
      try {
        const parsed = new URL(opts.relay.url);
        return parsed.protocol === "ws:" && isRelayLoopback(parsed.hostname);
      } catch {
        return false;
      }
    })() : false;
    this.blobs = opts.relay ? new ThreadBlobTransfers(opts.relay.url, msg => relay?.send(msg) ?? false,
      () => relay?.supportsThreadDelete === true, opts.blobFetch,
      allowInsecureLoopbackBlob ? { allowInsecureLoopback: true } : undefined) : null;
    this.userS3 = new DaemonUserS3Storage(opts.home, opts.identity.account, opts.blobFetch);
    this.userS3.loadCached();
    this.s3Outbox = new S3DeleteOutbox(
      opts.store.log.db,
      storageId => this.userS3.clientForStorageId(storageId),
      this.now,
      this.log,
    );
    this.s3Outbox.start();
    this.artifacts = new ArtifactService({
      store: opts.store,
      threadContext: (thread) => {
        if (this.stopping || opts.identity.list.frozen) return undefined;
        if (thread === this.subtasks?.journal.incomingThread() || opts.store.isNativeChildThread(thread)) return undefined;
        if (!opts.identity.canWriteThread(thread)) return undefined;
        const rt = this.threads.get(thread);
        const info = rt?.info ?? opts.store.thread(thread);
        if (!info || !this.recovered.has(thread)) return undefined;
        if (this.workspaces.blocked(thread)) return undefined;
        if (info.project !== null && this.retirement?.available(info.project, "runtime") === false) return undefined;
        if (info.scratch && (opts.store.scratchRemoval(thread) || !this.scratchValid(info))) return undefined;
        const imported = opts.store.isImportedThread(thread);
        const runtime = rt ?? (imported ? undefined : this.runtime(info));
        if (!runtime) return undefined;
        const readOnly = imported || runtime.effectiveMode === "read_only";
        const archived = opts.isThreadArchived?.(thread) === true || opts.store.item(thread, "itm_thread")?.data.archived === true;
        // A bound thread whose worktree cannot be verified may still publish content, but reads no path.
        const root = this.workspaces.bound(thread) ? this.workspaces.verifiedRoot(thread, "artifact") : undefined;
        const allowedRoots = !this.workspaces.bound(thread) ? [info.cwd] : root?.path === info.cwd ? [root] : [];
        return {
          thread,
          imported,
          readOnly,
          archived,
          allowedRoots,
          activeRunId: runtime.activeRun,
          writer: runtime.writer,
        };
      },
      isArchived: (thread) => this.isThreadArchived(thread),
      uploadBlob: async (thread, plaintext, signal) => {
        if (opts.artifactBlobs) return opts.artifactBlobs.upload(thread, plaintext, signal);
        const s3 = this.userS3.activeUploadClient();
        if (s3) return s3.uploadBlob(plaintext, signal ? { signal } : undefined);
        if (!this.blobs) throw new ArtifactError("unavailable", "Encrypted blob storage is unavailable.");
        return this.blobs.upload(relay?.supportsThreadDelete ? thread : null, plaintext);
      },
      onDeletedS3Blob: (entry) => {
        this.s3Outbox.enqueue([entry]);
      },
      onS3DeleteCommitted: () => {
        void this.s3Outbox.drain().catch(() => {});
      },
      now: this.now,
      log: opts.log,
    });
    if (opts.artifactIpc !== false) {
      this.artifactIpc = serveArtifactIpc(opts.home, this.artifacts, { writeDescriptor: false });
    }
    if (this.grantFirst && this.blobs) {
      this.snapshots = new SnapshotMaintenance(
        opts.store,
        opts.identity,
        this.blobs.legacy,
        opts.snapshotProofs ?? (async (head, signal) => this.snapshotMeta?.read(head, signal)),
        this.now,
        opts.log,
        thread => this.blobs!.snapshot(thread),
        thread => this.artifacts.activeBlobIds(thread),
        (thread, blobs) => opts.artifactBlobs?.touch ? opts.artifactBlobs.touch(thread, blobs) : this.blobs!.touch(thread, blobs),
      );
    }
    this.attachmentDir = attachmentSpool(opts.home);
    const githubEnv = { ...(opts.github?.env ?? process.env), GH_TOKEN: undefined };
    const workspaceGitHub = new GitHub({ env: githubEnv, ...(opts.github?.executable && { executable: opts.github.executable }) }, this.now);
    this.prCheckout = new PrCheckout(opts.home, opts.github ?? {}, this.now, opts.prCheckoutFixtureRunner);
    this.workspaces = new Workspaces({
      home: opts.home, owner: this.deviceId, store: opts.store, projects: opts.projects, now: this.now,
      activeOwner: () => !this.stopping && (!this.relay || this.identityReady) &&
        !opts.identity.list.frozen && opts.identity.list.isActive(this.deviceId),
      runtime: thread => this.workspaceRuntime(thread),
      idleAdapter: async thread => this.threads.get(thread)?.closeIdleWorkspaceAdapter(),
      hasTunnel: thread => this.ports?.hasTunnel(thread) ?? false,
      reserveProject: project => this.retirement?.reserve(project, "workspace"),
      projectAvailable: project => this.retirement?.available(project, "workspace") ?? true,
      writer: thread => opts.identity.canWriteThread(thread) && this.recovered.has(thread) ? this.threads.get(thread)?.writer : undefined,
      mergedPr: async ({ repo, base }, branch, head) => {
        const pr = await workspaceGitHub.mergedForWorkspace(repo, branch, head, base).catch(() => null);
        return pr && workspacePrMergeTime(pr, repo, branch, head, `refs/heads/${base}`);
      },
      changed: () => { this.publishInventory(); this.wakeTasks(); },
      error: () => this.log("workspace refresh deferred"),
      log: message => this.log(message),
      // Settled outside the read that noticed it.
      proven: thread => queueMicrotask(() => void this.settleAttachment(thread).catch(error =>
        this.log(`missing worktree settlement failed thread=${thread} error=${errorName(error)}`))),
      threadRoots: () => opts.store.threads().filter(info => !opts.store.isImportedThread(info.thread))
        .map(info => ({ thread: info.thread, cwd: info.cwd, recovered: this.recovered.has(info.thread) })),
    });
    this.recallHistory = new RecallHistory({
      identity: opts.identity, store: opts.store, ...(opts.relay && { relay: opts.relay }),
      isolated: thread => this.workspaces.bound(thread),
      hidden: thread => thread === this.subtasks?.journal.incomingThread(),
    });
    this.mcp = new McpManagement(
      new McpRules(opts.store.log.db, opts.identity, () => this.canCreatePermissionRule()),
      () => [{
        id: RECALL_REGISTRATION, name: "Bosun Recall", scope: "user", status: "connected", enforcesRules: true, fixedRisk: true,
        tools: recallTools.map(tool => ({ id: tool.name, name: tool.name, metadataRisk: tool.risk })),
      }, ...(opts.mcpRegistrations?.() ?? []).filter(server => server.id !== RECALL_REGISTRATION)],
      device => {
        try {
          opts.identity.list.requireOpen();
          opts.identity.list.requireActive(device, "client");
          return true;
        } catch {
          return false;
        }
      },
      () => this.publishInventory(),
      session => [...this.threads.values()].some(thread => thread.hasMcpSession(session)),
      project => opts.projects.resolve(project)?.path,
      thread => this.threads.get(thread)?.mcpRuleBinding(),
      this.now,

    );
    const developmentPorts = opts.developmentPorts && opts.relay && opts.relay.token === undefined;
    if (this.grantFirst && opts.projects instanceof FileProjectRegistry) {
      this.retirement = new ProjectRetirement({
        paths: bosunPaths(opts.home), registry: opts.projects, identity: opts.identity, store: opts.store, now: this.now,
        requireWriter: () => {
          if (this.stopping || !this.identityReady || !this.relay?.connected || opts.enrollmentFenced) {
            throw new ProtocolError("unavailable", "Project writer is unavailable");
          }
        },
        busy: project => this.projectRetirementBusy(project),
        invalidateTerminal: () => this.terminals?.recheck(),
      });
    }
    if (opts.discovery && relay) {
      if (this.grantFirst && opts.projects instanceof FileProjectRegistry && opts.discovery.homeDirectory &&
          (process.platform === "darwin" || process.platform === "linux")) {
        this.projectFolders = new ProjectFolderBrowser(opts.projects, opts.discovery.homeDirectory, opts.home, this.now);
      }
      const inventoryProjects = () => readProjectSummaries(opts.projects instanceof FileProjectRegistry
        ? opts.projects.list(true) : opts.projects.list?.());
      // Constructed first: with checks not effective, its cache is cleared before anything is published.
      if (opts.runtimeUpdates) {
        const source = opts.discovery.inventory;
        // The same canonical root the isolated workspaces are created under.
        const worktrees = join(realpathSync(opts.home), "worktrees");
        this.runtimeUpdates = new RuntimeUpdates({
          host: opts.runtimeUpdates, db: opts.store.log.db, paths: bosunPaths(opts.home),
          account: opts.identity.account, machine: this.deviceId, now: this.now,
          runtimes: () => source.inventory(),
          projectRoots: () => [...opts.projects.list?.().map(project => project.path) ?? [], worktrees],
          changed: () => this.publishInventory(),
          log: opts.log,
        });
      }
      const reportedUsage = new ReportedUsage(opts.store.log.db, opts.identity.account + "/" + this.deviceId, INVENTORY_REFRESH_MS);
      this.inventory = new InventoryPublisher({
        ...opts.discovery, allowLegacyAccountKey: opts.relay?.token !== undefined,
        ...(developmentPorts && { developmentPortPreviews: true }),
        projects: inventoryProjects,
        projectFolders: () => !!this.projectFolders && this.projectRetirementReady,
        projectRemoval: () => this.projectRetirementReady,
        contextUsage: () => reportedUsage.contexts(),
        turnUsage: () => reportedUsage.turns(),
        nativeUsage: (rows, options) => reportedUsage.refresh(rows, this.runtimePrefs.snapshot().disabled, opts.runtimeUpdates?.env ?? process.env, this.now(), undefined, options),
        machineSettings: () => {
          const label = this.machineLabel.read();
          const row = {
            daemonVersion: VERSION, registeredProjects: inventoryProjects().length,
            usageSources: this.httpUsage.reports(), usageSourceActions: true as const,
            runtimePreferences: this.runtimePrefs.snapshot(),
            labelRevision: label?.revision ?? 0,
            ...(opts.nativeHistoryEnv && { nativeImportConsent: this.nativeHistoryActive }),
          };
          let taskPolicy;
          try { taskPolicy = this.subtasks.machineTaskPolicy(); } catch { /* Omit unreadable policy. */ }
          return { ...(readMachineSettings({ ...row, taskPolicy }) ?? row), ...(label && { name: label.name }) };
        },
        workspaceCleanup: () => this.workspaces.inventory(),
        terminalInstance: () => this.terminals?.terminalInstance,
        terminalPolicy: () => this.terminalSettings(),
        runtimeBilling: () => this.billingPreferences.snapshot(),
        runtimeUpdates: () => this.runtimeUpdates?.publication(),
        scratchThreads: () => this.scratch?.available() === true,
        scratchDirectoryManagement: () => this.scratchManagement?.available() === true,
        threadDeletion: () => this.canReconcileDeletion(),
        taskUserRetry: () => this.taskTools !== undefined,
        threadFork: () => threadForkEnabled(),
        runtimeProfiles: runtime => advertisedProfiles(runtime, this.profileMachine),
        taskProfileChildren: () => true,
        taskProfilePolicy: () => this.subtasks.taskProfilePolicy(),
        directLan: () => this.privateDirect?.inventory(),
        ...(opts.openAdapter.permissionModeCap && {
          permissionModeCap: runtime => opts.openAdapter.permissionModeCap?.(runtime),
        }),
        ...(opts.projects.suggestions && { candidates: async () => this.stopping ? [] : (await opts.projects.suggestions!({ requireGit: true }))
          .filter(candidate => !isScratchHistoryPath(candidate.path, this.scratchRoot)) }),
        ...(opts.projects.refreshProjectDirtyStates && {
          refreshProjectStates: () => this.stopping ? Promise.resolve(false) : opts.projects.refreshProjectDirtyStates!({
            shouldStop: () => this.stopping,
          }),
        }),
        registeredPaths: () => opts.projects.list?.().map(project => project.path) ?? [],
        pickedPaths: () => opts.projects.pickedHistoryPaths?.() ??
          opts.projects.list?.().filter(project => project.source === "picked").map(project => project.path) ?? [],
        candidateGeneration: path => opts.projects.candidateGeneration?.(path),
        mcpServers: () => this.mcp.inventory(),
      }, opts.identity, opts.store.log.db, (envelope) => relay.send(envelope), this.now, () => this.subtasks.policySummary(), this.retirement);
    }
    const transport = {
      get connected() { return relay?.connected ?? false; },
      sendText: (text: string) => relay?.sendText(text) ?? false,
      reset: (reason: string) => relay?.reset(reason),
      appended: (envelope: Parameters<MachinePush["appended"]>[0]) => {
        if (!opts.store.deletionFenced(envelope.thread)) this.push?.appended(envelope);
      },
      canAppend: ({ thread, key, epoch, seq }: { thread: string; key: string; epoch: number; seq: number }) =>
        this.identityReady && !this.devPage && !this.deletions.markerStaged(thread) && opts.identity.canPublishRecord(thread, key) &&
        (!opts.store.isImportedThread(thread) || this.canPublishT3()) &&
        this.canAppendNativeHistory(thread) &&
        (!this.grantFirst || epoch !== 0 || seq !== 1 || !opts.identity.pendingGrant(thread, "k1", this.deviceId)),
    };
    this.uplink = new Uplink(opts.store, transport, opts.log, opts.appendTimeoutMs);
    const t3Attachments = this.blobs ? new T3AttachmentPublication(opts.store, this.blobs, this.now,
      error => this.log(`T3 attachment publication paused error=${errorName(error)}`),
      thread => relay?.supportsThreadDelete && opts.store.uplink(thread).seq > 0 ? thread : null) : undefined;
    this.t3Publisher = new T3Publisher(opts.store, opts.identity, thread => this.writer(thread),
      error => this.log(`T3 publication paused error=${errorName(error)}`), t3Attachments, () => this.nativeHistoryActive,
      data => !pickedHistoryHeader(data, opts.projects.list?.() ?? [], opts.projects.pickedHistoryPaths?.()));
    const taskPolicy = {
      activeMachine: (device: string) => !opts.identity.list.frozen && opts.identity.list.isActive(device) &&
        opts.identity.list.get(device)?.role === "machine",
      activeClient: (device: string) => opts.identity.list.isActive(device) && opts.identity.list.get(device)?.role === "client",
      projectDirectory: (project: string) => {
        if (this.retirement?.available(project, "child") === false) return;
        const path = opts.projects.resolve(project)?.path;
        return isRegisteredTaskDirectory(path) ? path : undefined;
      },
      projectRefusal: (project: string) => {
        try { this.retirement?.check(project, "child", true); }
        catch (error) { return error instanceof ProtocolError && error.code === "unknown_project"
          ? "unknown_project" as const : "unavailable" as const; }
      },
      // A policy names only runtimes that can be subtask targets.
      supportedRuntime: (runtime: string) => can(runtime, "subtaskTarget") && !this.runtimePrefs.snapshot().disabled.includes(runtime),
      runtimeCap: (runtime: string) => opts.openAdapter.permissionModeCap?.(runtime),
      profileEnabled: (profile: ProfileId) => this.profileMachine.enabled(profile),
    };
    this.taskGrants = new TaskRefGrants(opts.store);
    this.reads = new ReadAccess(opts.store, opts.identity, opts.projects, this.taskGrants, this.now, (thread, checkout, signedPath) => {
      // A bound thread's signed header names no path, and its directory is given only once verified.
      const bound = this.workspaces.bound(thread);
      if (signedPath !== (bound ? undefined : checkout)) return;
      return bound ? this.workspaces.verifiedRoot(thread, "read")?.path : checkout;
    });
    const directory = opts.taskMcp ?? (this.inventory && opts.relay?.token === undefined ? {
      targets: () => this.inventory!.taskTargets(),
      cap: (target: string) => target === this.deviceId
        ? this.subtasks.taskPolicy(target).rule.maxMode
        : this.remoteTargetCap(target),
    } : undefined);
    const targets = this.targets = () => !directory || this.opts.identity.list.frozen ? [] : directory.targets().filter(target => {
        try { this.opts.identity.list.requireActive(target.device, "machine"); return true; } catch { return false; }
      });
    /** The staging predicate, read-only; the reason names the first check that fails. */
    const stageRefusal = (spawn: Spawn): ResultReason | undefined => {
      const machine = targets().find(target => target.device === spawn.target);
      const cap = directory?.cap(spawn.target) ?? "approval_required";
      if (!machine) return "unknown_target";
      if (machine.policy === "reject") return "policy_rejected";
      if (!opts.taskMcp && machine.policy === "unknown") return "runtime_unavailable";
      // A profile attempt goes only to a target that advertises profile subtasks and that runtime's profile now.
      if (spawn.profile !== undefined && !profileChildTarget(machine, spawn.runtime, spawn.profile)) return "unsupported_target";
      // An exact spawn goes only to a target that advertises worktrees and exact starts now.
      if (spawn.exactStart && !(machine.worktreeWorkspace && machine.worktreeBaseExact)) return "unsupported_target";
      if (effectiveMode(spawn.mode, cap) !== spawn.mode) return "invalid";
      if (!machine.projects.some(project => project.id === spawn.project)) return "unknown_project";
      if (!machine.runtimes.some(runtime => runtime.id === spawn.runtime &&
          (!spawn.model || !runtime.models.length || runtime.models.includes(spawn.model)))) return "runtime_unavailable";
    };
    this.subtasks = new Subtasks(this.deviceId, new SubtaskJournal(opts.store.log.db), this.now, taskPolicy, directory ? {
        stage: (spawn, id, sealed) => {
          const refusal = stageRefusal(spawn);
          // An ineligible profile target keeps its reason, so the attempt says why it was never sent.
          if (refusal) throw new TaskToolError(refusal === "unsupported_target" ? refusal : "declined");
          this.validateTaskContent(spawn.parentThread, spawn);
          if (sealed) this.recordSealedSpawn(spawn, id, sealed);
          else this.sendTaskCommand(spawn.parentThread, spawn.target, { ...wireSpawn(spawn), op: "task_spawn" }, { id, localOnly: true, defer: true });
          this.subtasks.journal.saveHeartbeatKey(spawn.attempt, spawn.childKey, opts.identity.list.checkpoint().seq);
        },
        retry: {
          targets, cap: target => directory.cap(target), unknownPolicyAdmitted: !!opts.taskMcp,
          parentMode: thread => opts.store.thread(thread)?.mode,
          childThread: thread => !!opts.store.item(thread, "itm_thread")?.data.parent,
          allowChildSpawn: () => opts.taskOrchestration?.allowChildSpawn === true,
          runtimeGen: thread => this.threads.get(thread)?.currentAdapter?.runtimeGen ?? "",
          sealSpawn: (spawn, id, replaces) => this.sealRetrySpawn(spawn, id, stageRefusal, replaces),
          withdrawal: (row, claim) => this.retryWithdrawal(row, claim),
          pauseActions: () => profilesEnforced(),
          dequeueReady: row => this.drained && this.identityReady && !opts.identity.list.frozen &&
            this.taskWriterReady(row.parentThread) && !opts.store.deletionFenced(row.parentThread) &&
            !opts.store.deletionFenced(row.childThread),
        },
        cancel: row => this.taskGrants.beginCancel(row.task, row.attempt, row.parentThread, row.target),
        abandon: row => this.taskGrants.abandon(row.task, row.attempt),
        received: row => this.taskGrants.markQueued(row.spawnCommand),
        revalidate: row => {
          const runtime = this.threads.get(row.parentThread);
          const adapter = runtime?.currentAdapter;
          if (!this.drained || !this.identityReady || !this.taskWriterReady(row.parentThread) ||
              opts.store.deletionFenced(row.childThread) || this.taskDependencyFenced(row)) return false;
          if (!row.delegation) return true;
          if (!adapter) return false;
          return adapter.runtimeGen === row.delegation.runtimeGen && adapter.route?.mode === row.delegation.callerMode
            ? true : "renew";
        },
    } : undefined, {
      account: opts.identity.account,
      ...opts.taskOrchestration,
      validateSchema: checkResultSchema,
      deletionFenced: thread => opts.store.deletionFenced(thread),
      revokedSeq: device => opts.identity.list.get(device)?.revokedSeq,
      acceptsStructured: runtime => !!directory && can(runtime, "structuredResults"),
    });
    this.subtasks.journal.syncLocalPolicyCap(opts.taskApprovalCap ?? null);
    // Child state written before profiles were enforced is settled or restaged before any task pump runs.
    this.subtasks.migrateProfileChildren();
    if (directory) {
      const tasks = this.subtasks;
      this.taskTools = new TaskTools(tasks, {
        account: opts.identity.account, targets, cap: target => directory.cap(target),
        authorize: (caller, action, details, commit) =>
          this.threads.get(caller.thread)?.authorizeTask(caller, action, details, commit) ?? Promise.resolve(false),
        send: (row, input, signal) => this.sendTaskFollowUp(row, input, signal),
        checkSchema: checkResultSchema,
        allowChildSpawn: () => this.opts.taskOrchestration?.allowChildSpawn === true,
        resolveWorktreeBase: async caller => {
          const info = this.threads.get(caller.thread)?.info;
          if (!info) throw new TaskToolError("not_a_repo");
          try { await this.verifyRuntimeFolder(info); }
          catch (error) {
            throw new TaskToolError(error instanceof CommandError && error.code === "busy" ? "busy" : "unavailable");
          }
          const root = this.workspaces.bound(caller.thread) ? this.workspaces.verifiedRoot(caller.thread, "subtask") : undefined;
          if (this.workspaces.bound(caller.thread) && root?.path !== info.cwd) throw new TaskToolError("unavailable");
          const git = async (...args: string[]) => {
            // The resolved commit is shown for approval and becomes the child's pinned base.
            const result = await runArgv(projectGit(info.cwd, ["--no-replace-objects", ...args]), { cwd: "/", timeoutMs: 2_000 });
            if (result.exitCode === null) throw new TaskToolError("unavailable");
            return result;
          };
          const repo = await git("rev-parse", "--is-inside-work-tree");
          if (repo.exitCode !== 0 || repo.stdout.trim() !== "true") throw new TaskToolError("not_a_repo");
          const head = await git("rev-parse", "--verify", "HEAD^{commit}");
          const commit = head.stdout.trim();
          if (head.exitCode !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new TaskToolError("invalid_base");
          // Read by path: discarded if the directories it was read from are no longer the verified ones.
          if (root && !this.workspaces.unchanged(root)) throw new TaskToolError("unavailable");
          return commit;
        },
        submitResult: (caller, result, requestId) => {
          const ref = this.childRun(caller.thread, caller.runtimeGen, caller.run);
          return ref ? tasks.submitResult(ref, requestId, result) : { error: "closed" };
        },
        preflight: (caller, spawn) => {
          if (!opts.taskMcp && targets().find(target => target.device === spawn.target)?.policy === "unknown") {
            throw new TaskToolError("runtime_unavailable");
          }
          this.preflightTask(caller.thread, spawn);
        },
        read: (caller, input) => this.readTaskReference(caller, input),
        hasSecretAccess: thread => opts.store.items(thread, "secret_request").length > 0,
        auditPeerMessage: (row, message, status) => this.recordPeerAudit(
          row.parentThread, row.parentRun, message.id,
          { task: message.fromTask, attempt: message.fromAttempt },
          { task: message.toTask, attempt: message.toAttempt },
          message.bodyBytes, status,
        ),
        sendRemotePeer: (caller, target, input) => this.sendRemotePeerMessage(caller, target, input),
        wake: () => this.wakeTasks(),
      });
    }
    this.githubPreviews = new GitHubPreviews(new PreviewGitHub(opts.github, this.now), this.now);
    this.prs = new PrWatchers(
      opts.store, opts.identity, (thread) => this.prWatcherRoot(thread),
      async thread => {
        const info = opts.store.thread(thread);
        if (!info) return false;
        await this.verifyRuntimeFolder(info);
        return true;
      },
      (thread) => (!this.relay || this.devicesSynced) && this.recovered.has(thread) && opts.identity.canWriteThread(thread)
        ? this.threads.get(thread)?.writer : undefined,
      opts.github, this.now, opts.log,
    );
    if (opts.terminalAccess && relay && opts.relay?.token === undefined &&
        (process.platform === "darwin" || process.platform === "linux")) {
      const preferences = this.terminalPreferences = new TerminalPreferenceStore(opts.store.log.db, opts.identity.account, this.deviceId);
      const localPolicy = opts.terminalAccess;
      this.terminals = new ThreadTerminals({
        home: opts.home, identity: opts.identity, now: this.now,
        access: () => {
          const local = localPolicy();
          return local && { ...local, effective: local.localOverride ?? preferences.read().mode };
        },
        ...(opts.terminalFixtureAccount && { fixtureAccount: opts.terminalFixtureAccount }),
        hasRegisteredProjects: () => {
          try { return (opts.projects.list?.().length ?? 0) > 0; }
          catch { return false; }
        },
        resolve: (binding, verifyHeader) => this.terminalRoot(binding, verifyHeader),
        probeDirectory: path => this.probeProjectFolder(path),
        pinLegacy: project => opts.projects.pinLegacyTerminalProject?.(project),
        scratchThread: binding => this.ownsScratch(binding.thread) &&
          opts.identity.threadKeyEpoch(binding.thread) === binding.epoch && opts.store.log.head(binding.thread)?.epoch === binding.epoch,
        send: (text, peer, expiry) => this.sendDirect(text, peer, expiry),
        cancel: (ids, peer) => {
          const path = this.livePaths.get(peer);
          if (path === "relay") this.relay?.cancelDirect(ids);
          else path?.cancel(ids);
        },
        inventoryChanged: () => this.publishInventory(),
        audit: (at, device, project, outcome, open) => {
          const correlation = open ? ` kind=${open.kind} request=${open.request}` : "";
          this.log(`terminal open at=${at} device=${device}${project ? ` project=${project}` : ""}${correlation} outcome=${outcome}`);
        },
      });
    }
    if (developmentPorts) {
      const ownsThread = (thread: string) => {
        const project = this.retirement && this.reads.ownedProject(thread)?.id;
        return (!project || this.retirement?.available(project, "preview") !== false) &&
          this.reads.registeredRoot(thread) !== undefined;
      };
      this.ports = new DevPorts({
        identity: opts.identity,
        now: this.now,
        ownsThread,
        reserveThread: thread => {
          const project = this.reads.ownedProject(thread)?.id;
          return project ? this.retirement?.reserve(project, "preview") : undefined;
        },
        scratchThread: thread => this.ownsScratch(thread),
        launches: () => {
          const launches = new Map<string, PortLaunch>();
          for (const [thread, runtime] of this.threads) {
            const launch = runtime.portLaunch;
            if (launch && ownsThread(thread)) launches.set(thread, launch);
          }
          return launches;
        },
        launch: thread => this.threads.get(thread)?.portLaunch,
        send: (text, peer, expiry) => this.sendDirect(text, peer, expiry),
        auditPreview: (at, device, thread, outcome) =>
          this.log(`development preview at=${at} device=${device} thread=${thread} outcome=${outcome}`),
      });
    }
  }

  private remoteTargetCap(target: string): BosunMode | undefined {
    if (!this.inventory || this.opts.identity.list.frozen) return undefined;
    const advertised = this.inventory.taskTargets().find(entry => entry.device === target);
    if (!advertised) return undefined;
    if (advertised.maxMode !== undefined) return advertised.maxMode;
    const key = this.inventory.nativeImportKey();
    if (!key || key.commit !== this.opts.identity.list.accountKeyCommit(key.key)) return undefined;
    const row = this.opts.store.log.db.query<{ seq: number; envelope: string }, [string]>(
      "SELECT seq, envelope FROM bosun_task_discovery WHERE author = ?",
    ).get(target);
    if (!row) return undefined;
    const cached = this.remotePolicyCaps.get(target);
    if (cached && cached.key === key.key && cached.seq === row.seq) return cached.cap;
    try {
      const keys = new Keyring(this.opts.identity.account);
      keys.add(key);
      const { envelope, inventory } = openDiscovery(JSON.parse(row.envelope), {
        list: this.opts.identity.list,
        accountKeys: keys,
      });
      if (envelope.author !== target || envelope.key !== key.key) return undefined;
      this.opts.identity.list.requireActive(target, "machine");
      const policy = readMachineSettings(inventory.machineSettings)?.taskPolicy;
      let cap: PermissionMode | undefined = policy?.default.maxMode;
      if (cap && policy?.cap) cap = effectiveMode(cap, policy.cap) as PermissionMode;
      if (cap && policy?.localCap) cap = effectiveMode(cap, policy.localCap) as PermissionMode;
      this.remotePolicyCaps.set(target, { key: key.key, seq: row.seq, cap });
      return cap;
    } catch {
      return undefined;
    }
  }

  private terminalSettings(): TerminalPolicySnapshot | undefined {
    const local = this.opts.terminalAccess?.();
    if (!local || !this.terminalPreferences) return;
    return { ...this.terminalPreferences.read(), localOverride: local.localOverride };
  }

  private terminalRoot(binding: TerminalBinding, verifyHeader: boolean) {
    const { thread, machine, project, epoch } = binding;
    const { identity, store } = this.opts;
    if (machine !== this.deviceId || !identity.canWriteThread(thread) ||
        identity.threadKeyEpoch(thread) !== epoch || store.log.head(thread)?.epoch !== epoch) return;
    const info = store.thread(thread);
    if (info?.project !== project) return;
    const signed = verifyHeader ? this.reads.ownedProject(thread) : undefined;
    if (verifyHeader && signed?.id !== project) return;
    this.retirement?.check(project, "terminal");
    const registration = this.opts.projects.resolve(project);
    if (!registration) return;

    if (this.workspaces.attached(thread)) {
      if (verifyHeader && signed?.path !== undefined) return;
      const root = this.workspaces.verifiedRoot(thread, "terminal");
      return root?.path === info.cwd ? { path: root.path, ...root.identity } : null;
    }
    const isolated = this.workspaces.owns(thread);
    const checkout = isolated ? this.workspaces.terminalCheckout(thread, project) : info.cwd;
    if (registration.path !== checkout) return;
    if (verifyHeader && signed?.path !== (isolated ? undefined : registration.path)) return;
    const directory = this.opts.projects.terminalDirectory?.(project);
    return directory?.path === registration.path ? directory : null;
  }

  get deviceId(): string {
    return this.opts.identity.machine.device;
  }

  get relayConnected(): boolean {
    return this.relay?.connected ?? false;
  }

  get devicesSynced(): boolean {
    return this.identityReady && !this.devPage && (this.relay?.connected ?? false);
  }

  /** Local capture entry point for a selected version of a command in an owned thread. */
  captureTerminalReference(thread: string, selection: TerminalSelection): { ref: string } {
    const writer = this.threads.get(thread)?.writer;
    if (!writer || this.stopping) throw new RefError("not_found");
    return appendTerminalReference(writer, this.reads, selection, this.deviceId, this.now());
  }

  /** Open local state, then recover writable threads after the relay device-list sync. */
  async start(): Promise<void> {
    // A quarantine or a reason to check the Antigravity CLI again changes what this machine advertises at once.
    this.agyChanges ??= this.opts.openAdapter.agy?.onChange(() => {
      this.publishInventory();
      void this.inventory?.refresh().then(() => {
        this.publishInventory();
        this.retryCodexInventory();
      })
        .catch(error => this.log(`runtime inventory refresh failed code=${inventoryFailureCode(error)}`));
    });
    if (this.opts.identity.list.get(this.deviceId)?.revokedSeq !== undefined) {
      this.stopForRevocation(true);
      return;
    }
    if (this.opts.enrollmentFenced) return;
    await resetAttachmentSpool(this.attachmentDir);
    if (this.stopping) return;
    this.prunePrivateState();
    this.workspaces.continuations.reconcile();
    this.workspaces.reconcileAttachments();
    const { store, identity, home } = this.opts;
    if (this.retirement && this.opts.projects instanceof FileProjectRegistry) {
      try {
        const threadProjects = store.threads().flatMap(({ thread, project }) => {
          if (store.isNativeImportedThread(thread)) {
            const group = verifiedImportProject(store, identity, thread);
            return group ? [group] : [];
          }
          return project === null ? [] : [project];
        });
        this.opts.projects.reserveAbsentProjects([
          ...threadProjects,
          ...store.preparedThreads().flatMap(thread => thread.project === null ? [] : [thread.project]),
          ...this.workspaces.projectIds(),
        ], { account: identity.account, machine: identity.machine.device });
        this.projectRetirementReady = true;
      } catch {
        this.log("project retirement registry unavailable");
      }
    }
    identity.restoreChildKeyParents(this.subtasks.journal.targets().flatMap(row =>
      row.childThread ? [{ thread: row.childThread, parent: row.parent }] : []));
    const threads = store.threads().filter(info =>
      !store.deletionFenced(info.thread) && info.thread !== this.subtasks.journal.incomingThread() &&
      !store.isImportedThread(info.thread) && !store.isNativeChildThread(info.thread));
    for (const info of threads) this.runtime(info);
    this.secrets = await SecretService.open({
      home, machine: identity.machine, now: this.now,
      writer: thread => store.thread(thread) ? this.deviceId : null,
      write: (thread, record) => {
        this.threads.get(thread)!.writer.write(record);
        if (record.status === "waiting" && store.item(thread, record.item)?.status !== "waiting") {
          throw new Error("secret request did not fit in the event log");
        }
      },
      read: (thread, item) => store.item(thread, item),
      previous: () => [], // recovered per thread after device-list sync and, if necessary, key rotation
      ...this.opts.secretTestOptions,
    });
    if (this.stopping) {
      await this.secrets.close();
      return;
    }
    if (!this.relay) {
      this.applyRevocations();
      await this.recoverWritableThreads();
      if (this.stopping) return;
    }
    this.resumeUsageCleanup();
    this.maintenance = setInterval(() => {
      this.resumeUsageCleanup();
      this.prunePrivateState();
      this.mailboxRetry.prune();
      this.mailboxRetry.ready();
      this.flushPrivateReplies();
      if (this.identityReady) {
        this.flushGrants();
        if (this.retirement) this.enqueue(async () => this.recoverProjectRetirement());
        if (this.recoveryFailed.size) this.enqueue(() => this.recoverWritableThreads());
      }
      this.resumeRotations();
      this.publishT3();
      this.snapshotWriters();
      this.resumeThreadDeletions();
    }, 30_000);
    this.maintenance.unref();
    if (this.subtasks) {
      this.taskTimer = setInterval(() => {
        try { this.subtasks?.tick(); } catch (error) { this.log(`task tick error=${errorName(error)}`); }
        this.wakeTasks();
      }, 1_000);
      this.taskTimer.unref();
    }
    if (this.inventory) {
      this.stopProjectWatch = this.opts.projects.watchChanges?.(() => this.projectsChanged());
      this.inventoryTimer = setInterval(() => {
        if (this.devicesSynced) this.refreshRuntimeInventory();
      }, INVENTORY_REFRESH_MS);
      this.inventoryTimer.unref();
      this.quotaTimer = setInterval(() => this.refreshRuntimeQuota(), 30_000);
      this.quotaTimer.unref();
    }
    this.enqueue(() => this.prCheckout.cleanInterruptedFetches());
    this.workspaceTimer = setInterval(() => this.sweepWorkspaces(), WORKSPACE_CLEANUP_INTERVAL);
    this.workspaceTimer.unref();
    this.ports?.start();
    this.terminals?.start();
    this.runtimeUpdates?.start();
    this.relay?.start();
    this.resumeThreadDeletions();
    if (!this.relay) {
      this.prs.start();
      this.dispatchAll();
      this.sweepWorkspaces();
    }
  }

  private snapshotWriters(): void {
    if (!this.snapshots || this.stopping || !this.devicesSynced || !this.drained) return;
    const writers = Array.from(this.threads.values(), runtime => runtime.writer);
    void this.snapshots.tick(writers, this.snapshotSession.signal);
  }

  /** Graceful stop: adapters cancel what is pending (durably), the uplink gets a moment to flush, then the relay closes. */
  private stopForRevocation(verified: boolean): void {
    if (this.stopping) return;
    this.identityReady = false;
    this.drained = false;
    try {
      if (this.opts.onEnrollmentRevoked) {
        this.opts.onEnrollmentRevoked(verified);
        return;
      }
    } catch { this.log("enrollment revocation could not be recorded"); }
    void this.stop(true, true).catch(() => this.log("enrollment revocation shutdown failed"));
  }

  async stop(signingOut = false, revoked = false): Promise<void> {
    this.stopping = true;
    this.agyChanges?.();
    this.agyChanges = undefined;
    // A quarantine that could not be saved yet gets a last attempt.
    this.opts.openAdapter.agy?.quarantine.flush();
    clearTimeout(this.deletionRetry);
    for (const probe of this.deletionHeadProbes.values()) probe.settle(null);
    for (const settle of this.deletionReceipts.values()) settle();
    if (signingOut && this.relay) {
      this.relay.stop();
      this.onDisconnect();
    }
    this.settings = undefined;
    this.privateDirect?.stop();
    this.mailboxRetry.disconnect();
    this.clearEphemeralFrames();
    this.snapshotSession.abort();
    this.artifactIpc?.close();
    this.blobs?.disconnect();
    this.s3Outbox.stop();
    this.taskReferenceReads.disconnect();
    this.ports?.stop();
    this.runtimeUpdates?.stop();
    this.carryAbort.abort();
    const terminalShutdown = this.terminals?.stop();
    const runtimeShutdown = revoked ? Promise.allSettled([...this.threads.values()].map(rt =>
      rt.close({ revokeOutput: true, terminateEnrollment: true }))) : undefined;
    this.mcp.oauth.close();
    for (const grant of this.selfGrants.values()) grant.settle("retry");
    clearTimeout(this.prepareRetry);
    clearInterval(this.inventoryTimer);
    clearInterval(this.quotaTimer);
    clearTimeout(this.quotaRetryTimer);
    this.stopProjectWatch?.();
    clearTimeout(this.discoveryPublishTimer);
    const retired = await runtimeShutdown;
    await this.secrets?.close().catch(() => this.log("secret cleanup failed"));
    clearInterval(this.maintenance);
    clearInterval(this.taskTimer);
    clearInterval(this.workspaceTimer);
    this.clearPrivateSend();
    await this.lanes.idle();
    await Promise.all(this.carryCommands);
    await Promise.all(this.deletionWork.values());
    await this.t3Publication;
    await this.workspaces.stop();
    await this.prs.stop();
    if (this.projectRefresh) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.projectRefresh,
          new Promise<void>(resolve => { timer = setTimeout(resolve, 500); timer.unref(); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (!revoked) for (const rt of this.threads.values()) await rt.close().catch(() => {});
    await Promise.all(this.retiring.values());
    await terminalShutdown;
    if (!signingOut) await this.uplink.flush(2_000);
    this.relay?.stop();
    this.push?.disconnect();
    this.inventory?.disconnect();
    this.remotePolicyCaps.clear();
    if (retired?.some(result => result.status === "rejected")) throw new Error("runtime shutdown incomplete");
  }

  projectsChanged(): void {
    this.nativeHistoryRegistryRevision++;
    this.purgeGitHubPreviews();
    this.publishInventory();
    if (this.nativeHistoryActive) this.publishT3();
  }

  private projectRetirementBusy(project: string): boolean {
    const { store, identity } = this.opts;
    return store.preparedThreads().some(thread => {
      if (thread.rejected) return false;
      if (thread.project === project) return true;
      if (!thread.continuation) return false;
      try {
        return verifiedImportProject(store, identity, thread.continuation.sourceThread) === project;
      } catch {
        // An unresolved source may still own a reservation.
        return true;
      }
    }) ||
      store.threads().some(({ thread, project: registration }) => {
        if (registration !== project || store.isImportedThread(thread) || store.isNativeChildThread(thread)) return false;
        return this.recovering.has(thread) || this.retiring.has(thread) ||
          this.threads.get(thread)?.projectRuntimeBusy ||
          this.ports?.hasTunnel(thread) || this.ports?.hasPreview(thread) ||
          store.scratchQueued(thread) || limitResumePending(store, thread) ||
          store.runtimeHandoff(thread) || store.sessionReplacement(thread) ||
          store.pendingThreadCommands(thread).some(({ progress }) => progress.kind === "handoff") ||
          ["approval_request", "plan_review", "question", "secret_request"].some(kind =>
            store.items(thread, kind).some(item => ["running", "pending", "waiting"].includes(item.status)));
      }) || this.subtasks.journal.targets().some(row => {
        const registration = row.spawn?.project ?? (row.childThread ? store.thread(row.childThread)?.project : null);
        return registration === project && (!isTerminal(row.state) ||
          (!!row.startClaim && row.startHandoff !== false &&
            (row.terminalAt === undefined || row.outcome?.state !== row.state)));
      }) ||
      this.workspaces.projectBusy(project) || this.terminals?.projectBusy(project) === true;
  }

  private recoverProjectRetirement(): void {
    if (!this.retirement || !this.projectRetirementReady || !this.identityReady || this.stopping) return;
    try {
      this.retirement.recover();
      this.publishInventory();
    } catch {
      this.log("project retirement recovery deferred");
    }
  }

  private resumeUsageCleanup(): void {
    void this.httpUsage.cleanupCredentials().catch(() => this.log("usage credential cleanup deferred"));
  }

  private refreshRuntimeInventory(): void {
    if (this.stopping) return;
    const refreshProjects = () => {
      if (this.stopping) return Promise.resolve();
      return (this.inventory?.refreshProjects() ?? Promise.resolve())
        .then(() => { if (!this.stopping) this.publishInventory(); })
        .catch(error => this.log(`project discovery refresh failed code=${inventoryFailureCode(error)}`));
    };
    const trackProjectRefresh = (task: Promise<void>) => {
      const prev = this.projectRefresh;
      const combined = prev ? Promise.allSettled([prev, task]).then(() => {}) : task;
      const tracked = combined.finally(() => {
        if (this.projectRefresh === tracked) this.projectRefresh = undefined;
      });
      this.projectRefresh = tracked;
    };
    if (this.inventory && this.opts.projects.refreshLegacyProjects) {
      // Run legacy remote migration before dirty-state probing so both never contend for the
      // same checkout's single background-exec slot in exec.ts.
      trackProjectRefresh(
        this.opts.projects.refreshLegacyProjects({ shouldStop: () => this.stopping })
          .then(() => { if (!this.stopping) this.publishInventory(); })
          .catch(error => this.log(`project inventory refresh failed code=${inventoryFailureCode(error)}`))
          .then(() => refreshProjects()),
      );
    } else if (this.inventory) {
      trackProjectRefresh(refreshProjects());
    }
    void this.inventory?.refresh(() => this.publishInventory()).then(() => {
      if (this.stopping) return;
      this.publishRuntimeScan();
      this.refreshRuntimeQuota();
    })
      .catch(error => this.log(`runtime inventory refresh failed code=${inventoryFailureCode(error)}`));
    void this.httpUsage.refresh(this.now(), this.runtimePrefs.snapshot().disabled).then(() => {
      if (!this.stopping) this.publishInventory();
    }).catch(() => this.log("usage source refresh failed"));
    void this.inventory?.refreshUsage().then(() => {
      if (!this.stopping) this.publishInventory();
    })
      .catch(error => this.log(`local usage scan failed code=${inventoryFailureCode(error)}`));
  }

  /** Publish the checked login and model inventory before starting optional CLI and update lookups. */
  private publishRuntimeScan(force = false): void {
    if (this.stopping) return;
    this.publishInventory(force);
    this.retryCodexInventory();
    void this.inventory?.refreshNativeUsage().then(() => this.publishInventory())
      .catch(error => this.log(`native usage refresh failed code=${inventoryFailureCode(error)}`));
    void this.runtimeUpdates?.refresh()
      .catch(error => this.log(`runtime update refresh failed code=${inventoryFailureCode(error)}`));
  }

  private retryCodexInventory(): void {
    const session = this.session;
    const connected = () => !this.stopping && session === this.session && this.devicesSynced && this.relayConnected;
    void this.inventory?.retryCodexInventory(connected).then(updated => {
      if (!updated || !connected()) return;
      this.publishInventory();
      this.refreshRuntimeQuota();
    }).catch(error => this.log(`runtime inventory retry failed code=${inventoryFailureCode(error)}`));
  }

  private scheduleQuotaRetry(): void {
    clearTimeout(this.quotaRetryTimer);
    this.quotaRetryTimer = undefined;
    if (this.stopping || !this.devicesSynced || !this.relayConnected) return;
    const now = this.now();
    const due = this.inventory?.nextQuotaDueAt(now);
    if (due === null || due === undefined) return;
    const delay = due - now;
    // Schedule an early wake-up when short initial backoff (5s / 15s) falls inside the 30s poll interval.
    if (delay > 0 && delay < 30_000) {
      this.quotaRetryTimer = setTimeout(() => {
        this.quotaRetryTimer = undefined;
        this.refreshRuntimeQuota();
      }, Math.max(500, delay));
      this.quotaRetryTimer.unref();
    }
  }

  private refreshRuntimeQuota(): void {
    const session = this.session;
    const connected = () => !this.stopping && session === this.session && this.devicesSynced && this.relayConnected;
    if (!connected()) return;
    void this.inventory?.refreshQuota(connected).then((summary) => {
      if (!connected()) return;
      if (summary?.refreshed) this.publishInventory(false, true);
      this.scheduleQuotaRetry();
    }).catch(error => this.log(`runtime quota refresh failed code=${inventoryFailureCode(error)}`));
  }

  private publishInventory(force = false, quotaOnly = false): void {
    if (this.stopping || !this.devicesSynced) return;
    try {
      const published = this.inventory?.publish(force, quotaOnly);
      if (published) this.privateDirect?.advertised(published.seq, published.directLan);
    } catch {
      this.log("runtime discovery publish failed");
    }
    this.refreshRetryCards();
  }

  /** A retry action pins a target's default model, and a worktree one needs its flags: cards follow a change in either. */
  private refreshRetryCards(): void {
    if (!this.taskTools || this.stopping) return;
    try {
      const seen = new Set<string>();
      for (const target of this.targets()) {
        seen.add(target.device);
        const defaults = JSON.stringify({ defaultModels: target.defaultModels ?? {},
          worktreeWorkspace: target.worktreeWorkspace, worktreeBaseExact: target.worktreeBaseExact,
          pauseActions: target.pauseActions });
        if (this.retryDefaults.get(target.device) === defaults) continue;
        this.retryDefaults.set(target.device, defaults);
        this.subtasks.refreshRetryCards(target.device);
      }
      for (const device of [...this.retryDefaults.keys()]) {
        if (seen.has(device)) continue;
        this.retryDefaults.delete(device);
        this.subtasks.refreshRetryCards(device);
      }
      this.wakeTasks();
    } catch (error) {
      this.log(`task retry card refresh failed error=${errorName(error)}`);
    }
  }

  private requestInventoryGrants(after = 0): void {
    if (this.relay?.send({ v: 0, t: "grants", to: this.deviceId, scope: this.opts.identity.account, after })) this.grantAfter = after;
  }

  private refreshDiscoveryGrants(): void {
    if ((!this.inventory && !this.grantFirst) || !this.devicesSynced) return;
    this.inventory?.deviceListChanged();
    this.publishInventory();
    if (this.grantAfter === undefined) this.requestInventoryGrants();
  }

  // ── relay session ──────────────────────────────────────────────────────────

  private onSession(online: unknown, metaResume: boolean, metaCompact: boolean, push: boolean): void {
    const session = ++this.session;
    const { identity } = this.opts;
    const blobs = this.blobs;
    const compaction = metaCompact && blobs ? {
      context: (thread: string) => identity.threadMetaContext(thread),
      download: (thread: string, blob: string, bytes: number, signal: AbortSignal) => blobs.downloadCiphertext(thread, blob, bytes, signal),
    } : undefined;
    this.snapshotMeta = metaResume ? new SnapshotMetaReplay(identity.account, msg => this.relay?.send(msg) ?? false, compaction) : undefined;
    this.snapshotSession = new AbortController();
    this.drained = false;
    this.taskRelaySession = this.subtasks?.connect();
    this.manualContinues = [];
    this.heldTaskFollowUps = [];
    this.identityReady = false;
    this.grantAfter = undefined;
    this.enqueue(async () => {
      if (this.stopping || session !== this.session) return;
      try {
        await this.syncDevices(session);
      } catch (error) {
        this.failDeviceSync(session, error);
        return;
      }
      if (this.stopping || session !== this.session) return;
      this.identityReady = true;
      if (this.grantFirst) {
        const { list, account } = this.opts.identity;
        this.settings = new AccountSettingsSubscription({ list, accountKeys: this.settingsKeys },
          after => this.relay?.send({ v: 0, t: "accts", account, ...(after && { after }) }) ?? false, this.now);
      }
      // Relay presence and encrypted discovery must be available before inspecting any checkout.
      this.refreshDiscoveryGrants();
      this.opts.onRelayReady?.();
      this.refreshRuntimeInventory();
      this.applyRevocations();
      this.recoverProjectRetirement();
      await this.recoverWritableThreads();
      if (this.stopping || session !== this.session || !this.identityReady) return;
      if (push) this.push?.connect();
      this.uplink.onSession();
      this.resumeThreadDeletions();
      void this.s3Outbox.drain();
      this.resumeRotations();
      if (Array.isArray(online)) for (const device of this.opts.identity.list.active("machine")) {
        const connected = online.includes(device.device);
        this.inventory?.observePresence(device.device, connected, connected ? this.now() : null);
        this.subtasks?.observePresence(device.device, connected);
      }
      this.wakeTasks();
      this.flushOrdinaryReplies();
      if (!this.opts.identity.list.frozen) this.flushUnsentTasks();
      this.flushPrivateReplies();
      this.syncThreadClientGrants();
      this.syncT3Grants();
      const prepared = this.opts.store.preparedThreads();
      this.flushGrants(prepared);
      this.publishT3();
      this.flushTaskAdmission();
      await this.resumePreparedThreads(session, prepared);
      if (!this.stopping && session === this.session && this.identityReady) this.prs.start();
    });
  }

  private canPublishT3(): boolean {
    return this.grantFirst && this.identityReady && !!this.relay?.connected &&
      !this.opts.identity.list.frozen && this.opts.identity.list.isActive(this.deviceId);
  }

  /** Local settings can pause or resume both historical staging and the sealed uplink. */
  setNativeHistoryConsent(enabled: boolean): void {
    if (!this.opts.nativeHistoryEnv || this.stopping || enabled === this.nativeHistoryActive) return;
    this.nativeHistoryActive = enabled;
    this.nativeHistoryConsentRevision++;
    this.nativeHistoryScanDue = 0;
    if (!enabled) {
      this.inventory?.recordNativeImport(undefined);
      this.publishInventory();
    } else if (this.canPublishT3()) {
      this.syncT3Grants();
      this.flushGrants();
      this.resumeRotations();
      this.uplink.onSession();
      this.publishT3();
    }
  }

  private syncT3Grants(): void {
    if (!this.canPublishT3()) return;
    try {
      this.t3Publisher.grantCurrentClients();
    } catch (error) {
      this.log(`T3 grant reconciliation paused error=${errorName(error)}`);
    }
  }

  private canAppendNativeHistory(thread: string): boolean {
    const { store, projects } = this.opts;
    if (!store.isNativeImportedThread(thread)) return true;
    const header = store.item(thread, "itm_thread");
    return this.nativeHistoryActive && !!header &&
      !pickedHistoryHeader(header.data, projects.list?.() ?? [], projects.pickedHistoryPaths?.());
  }

  private publishT3(): void {
    if (this.t3Publication || this.stopping || !this.canPublishT3()) return;
    const session = this.session;
    const consentRevision = this.nativeHistoryConsentRevision;
    const revision = this.nativeHistoryRegistryRevision;
    const eligible = () => !this.stopping && session === this.session && this.canPublishT3();
    this.t3Publication = Promise.resolve().then(async () => {
      const { nativeHistoryEnv, identity, store } = this.opts;
      const key = this.inventory?.nativeImportKey();
      const scan = this.now() >= this.nativeHistoryScanDue;
      const regroupUnassociated = revision !== this.nativeHistoryGroupedRevision;
      const scanEligible = () => eligible() && this.nativeHistoryActive && consentRevision === this.nativeHistoryConsentRevision &&
        revision === this.nativeHistoryRegistryRevision &&
        this.inventory?.nativeImportKey()?.key === key?.key;
      const candidates = nativeHistoryEnv && key && scanEligible() && (scan || regroupUnassociated)
        ? await this.inventory?.nativeImportCandidates() : undefined;
      if (nativeHistoryEnv && key && candidates && scanEligible()) {
        const accountKey = { key: key.key, secret: key.secret.slice() };
        try {
          const report = await stageNativeHistory(store, {
            account: identity.account, machine: identity.machine.device, env: nativeHistoryEnv,
            accountKey, eligible: scanEligible,
            projects: this.opts.projects, now: this.now(),
            grouping: { candidates, worktrees: this.workspaces.importRoots(), scratchRoot: this.scratchRoot },
            regroupOnly: !scan,
            regroupUnassociated,
            openPublishedHeader: (thread, nonce) =>
              identity.threadIdFor(nonce) === thread ? openNativeImportGenesis(store, identity, thread).header : undefined,
            onDiagnostic: code => this.log(`native history scan code=${code}`),
          });
          if (report.complete && scanEligible()) {
            if (scan) this.nativeHistoryScanDue = this.now() + 10 * 60_000;
            this.nativeHistoryGroupedRevision = revision;
          }
          if (report.summary && scanEligible()) {
            this.inventory?.recordNativeImport(report.summary);
            this.publishInventory();
          }
          if (report.sessions > 0) this.log(`native history staged sessions=${report.sessions} records=${report.records}`);
        } catch (error) {
          this.log(`native history staging paused error=${errorName(error)}`);
        } finally {
          accountKey.secret.fill(0);
        }
      }
      await this.t3Publisher.publish(eligible);
    })
      .then(async () => {
        if (!eligible()) return;
        this.flushGrants();
        await this.t3Publisher.publishAttachments(eligible);
      })
      .catch(error => this.log(`T3 publication paused error=${errorName(error)}`))
      .finally(() => {
        this.t3Publication = undefined;
        // The next session asked while this one was still ending, and found it busy.
        if (session !== this.session) this.publishT3();
        else if (this.nativeHistoryActive && (consentRevision !== this.nativeHistoryConsentRevision ||
            revision !== this.nativeHistoryRegistryRevision)) this.publishT3();
      });
  }

  private async syncDevices(session: number): Promise<void> {
    const list = this.opts.identity.list;
    let cursor = list.head?.seq ?? 0;
    let added = 0;
    for (let pages = 0; pages < 1000; pages++) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const page = { after: cursor, entries: [] as unknown[], resolve: (_: RelayMessage | null) => {} };
      const end = await new Promise<RelayMessage | null>((resolve) => {
        page.resolve = resolve;
        this.devPage = page;
        timer = setTimeout(() => resolve(null), 10_000);
        if (!this.relay?.send({ v: 0, t: "devs", account: this.opts.identity.account, after: cursor })) resolve(null);
      }).finally(() => {
        clearTimeout(timer);
        if (this.devPage === page) this.devPage = null;
      });
      if (!end || session !== this.session) throw new Error("device list fetch interrupted");
      added += this.opts.identity.extendList(page.entries);
      list.requireActive(this.deviceId, "machine");
      const localHead = list.head?.seq ?? 0;
      if (end.next !== localHead || end.count !== page.entries.length) {
        throw new ProtocolError("invalid", "device page does not match its verified entries");
      }
      const head = remoteDeviceHead(end.head);
      const ahead = list.checkRemoteHead(head);
      if (end.more === false) {
        if (ahead) throw new ProtocolError("list_behind", "the device list page ended before the reported head");
        list.requireActive(this.deviceId, "machine");
        if (added > 0 && this.canPublishT3()) {
          this.syncT3Grants();
          this.flushGrants();
        }
        this.log(`device list synced head=${localHead} added=${added}${list.frozen ? " frozen=fork" : ""}`);
        return;
      }
      if (end.more !== true || !ahead || localHead <= cursor) throw new ProtocolError("list_behind", "device list page made no progress");
      cursor = localHead;
    }
    throw new ProtocolError("list_behind", "device list page limit reached");
  }

  private failDeviceSync(session: number, error: unknown): void {
    if (session !== this.session) return;
    this.identityReady = false;
    this.drained = false;
    this.manualContinues = [];
    this.heldTaskFollowUps = [];
    this.log(`device list sync failed error=${errorName(error)}${error instanceof ProtocolError ? `:${error.code}` : ""}`);
    if (this.opts.identity.list.get(this.deviceId)?.revokedSeq !== undefined) {
      this.stopForRevocation(true);
    } else {
      this.relay?.reset("device list sync failed");
    }
  }

  private onDisconnect(): void {
    for (const probe of this.deletionHeadProbes.values()) probe.settle(null);
    for (const settle of this.deletionReceipts.values()) settle();
    this.settings = undefined;
    this.snapshotSession.abort();
    this.blobs?.disconnect();
    this.taskReferenceReads.disconnect();
    this.ports?.reset();
    const closedTerminals = this.terminals?.closeForRouteLoss();
    if (closedTerminals) this.log(`terminal route lost cause=account_disconnect closed=${closedTerminals}`);
    for (const grant of this.selfGrants.values()) grant.settle("retry");
    clearTimeout(this.prepareRetry);
    this.prepareRetry = undefined;
    this.prepareRetryDelay = PREPARE_RETRY_MS;
    this.sentTaskAcks.clear();
    this.taskHeartbeatSubscriptions.clear();
    this.remotePolicyCaps.clear();
    this.clearPrivateSend();
    this.inventory?.disconnect();
    this.rotationHeadProbes.clear();
    this.session++;
    this.identityReady = false;
    this.drained = false;
    this.privateDirect?.stop();
    this.livePaths.clear();
    this.mailboxRetry.disconnect();
    this.clearEphemeralFrames();
    if (this.taskRelaySession !== undefined) this.subtasks?.disconnect(this.taskRelaySession);
    this.taskRelaySession = undefined;
    this.manualContinues = [];
    this.heldTaskFollowUps = [];
    this.devPage?.resolve(null);
    this.push?.disconnect();
    this.uplink.onDisconnect();
  }

  private async receiveDirect(message: RelayMessage, path: LivePath): Promise<void> {
    if (this.stopping || !this.identityReady || !this.drained) return;
    const route = {
      path,
      select: (device: string) => {
        const old = this.livePaths.get(device);
        if (old === path) return;
        if (old) this.dropLivePath(old, device);
        this.livePaths.set(device, path);
      },
      isSelected: (device: string) => this.livePaths.get(device) === path,
      send: (text: string, expiry?: number) => path === "relay" ? this.relay?.sendDirect(text, expiry) ?? false : path.send(text, expiry),
    };
    try {
      const cmd = message.cmd;
      if (cmd && typeof cmd === "object" && "id" in cmd && isTerminalEnvelopeId(cmd.id)) {
        await this.terminals?.receive(message, route);
      } else {
        await this.ports?.receive(message, route);
      }
    } catch {
      this.log("direct request failed");
    }
  }

  private dropLivePath(path: LivePath, peer?: string, lost = false): void {
    this.ports?.peerConnectionChanged(peer, path);
    for (const [device, selected] of this.livePaths) {
      if (selected !== path || (peer && device !== peer)) continue;
      this.livePaths.delete(device);
      if (selected === "relay") this.relay?.dropDirectPeer(device);
      else selected.drop();
      if (lost) {
        const closedTerminals = this.terminals?.closeForRouteLoss(device);
        const cause = selected !== "relay" ? "private_link" : peer ? "relay_peer_offline" : "live_relay_disconnect";
        if (closedTerminals) this.log(`terminal route lost cause=${cause} closed=${closedTerminals}`);
      } else this.terminals?.peerOffline(device);
    }
  }

  private directUnavailable(id: string): void {
    this.ports?.directUnavailable(id);
    this.terminals?.directUnavailable(id);
  }

  private sendMailbox(text: string): boolean {
    return this.mailboxRetry.send(text, () => this.relay?.sendText(text) ?? false);
  }

  private sendBacklog(texts: Iterable<string>): void {
    this.mailboxRetry.sendBacklog(texts, text => this.sendMailbox(text));
  }

  private flushOrdinaryReplies(): void {
    this.sendBacklog(this.opts.store.unsentResults()
      .filter(row => this.opts.identity.list.isActive(row.sender)).map(row => row.result));
  }

  private flushUnsentTasks(): void {
    this.sendBacklog(this.taskGrants.unsent(this.now())
      .filter(task => this.opts.identity.list.isActive(task.target)).map(task => task.envelope));
  }

  private flushMailboxRetries(): boolean {
    if (this.stopping || !this.identityReady || !this.drained || !this.relay?.connected || this.opts.identity.list.frozen) return false;
    this.flushOrdinaryReplies();
    this.flushPrivateReplies();
    this.flushTaskAcks();
    this.flushUnsentTasks();
    return true;
  }

  private sendDirect(text: string, peer: string, expiry?: number): boolean {
    if (!this.identityReady || !this.drained) return false;
    const path = this.livePaths.get(peer);
    if (!path) return false;
    return path === "relay" ? this.relay?.sendDirect(text, expiry) ?? false : path.send(text, expiry);
  }

  private onMessage(msg: RelayMessage): void {
    if (this.blobs?.receive(msg) || this.push?.receive(msg)) return;
    this.snapshotMeta?.receive(msg);
    switch (msg.t) {
      case "recovery_rotation_support_request": {
        if (!this.identityReady || this.devPage || this.opts.relay?.token !== undefined || !this.relay?.connected) return;
        const { list, machine } = this.opts.identity;
        try {
          const request = verifyRecoveryRotationSupportRequest(list, msg, this.now());
          const support = buildRecoveryRotationSupport(list, machine, request);
          this.relay.send({ v: 0, t: "recovery_rotation_support_response", support });
        } catch { /* Leave unverifiable or stale requests unanswered. */ }
        return;
      }
      case "acct":
      case "accts_end":
        this.settings?.receive(msg);
        this.syncUserS3Settings();
        return;
      case "device_direct":
        void this.receiveDirect(msg, "relay");
        return;
      case "relay_keys":
        this.privateDirect?.receiveKeys(msg);
        return;
      case "cmd": {
        const session = this.session;
        const receivedAt = this.now();
        const lane = this.identityReady ? (() => {
          try { return commandLaneKey(this.opts.identity.authenticateCommand(msg).body); } catch { return null; }
        })() : null;
        this.enqueue(async () => {
          if (session === this.session && this.identityReady) await this.handleCommand(msg, session, receivedAt, true);
        }, lane);
        return;
      }
      case "mailbox_end": {
        // Runs only after every command drained before it was applied (same chain).
        const session = this.session;
        this.enqueue(async () => {
          if (session !== this.session || !this.identityReady) return;
          this.drained = true;
          this.log(`mailbox drained count=${typeof msg.count === "number" ? msg.count : "?"}`);
          const buffered = [...this.manualContinues, ...this.heldTaskFollowUps];
          this.manualContinues = [];
          this.heldTaskFollowUps = [];
          for (const raw of buffered) {
            if (session !== this.session) return;
            await this.handleCommand(raw, session);
          }
          if (session === this.session && this.identityReady) {
            this.relay?.startDirect();
            this.privateDirect?.start();
            this.mailboxRetry.ready();
          }
          if (this.taskRelaySession !== undefined) this.subtasks?.mailboxEnd(this.taskRelaySession);
          this.wakeTasks();
          this.dispatchAll();
          this.snapshotWriters();
          this.sweepWorkspaces();
        });
        return;
      }
      case "frm":
        this.receiveTaskHeartbeat(msg);
        return;
      case "rec":
        this.retireTaskHeartbeatOnCutover(msg);
        return;
      case "appended":
        this.uplink.onResponse(msg);
        if (typeof msg.thread === "string") {
          const thread = msg.thread;
          queueMicrotask(() => this.resumeRotations(thread));
          queueMicrotask(() => this.resumeThreadDeletions());
        }
        return;
      case "rejected":
        // Grants and device entries are rejected with their own refs; everything else answers a record append.
        if (msg.scope !== undefined) {
          const rejection = typeof msg.code === "string" ? TERMINAL_SELF_GRANT_REJECTIONS.get(msg.code) : undefined;
          this.selfGrantResponse(msg, rejection ?? "retry");
          this.log(`grant rejected code=${relayLogCode(msg.code)}`);
        } else if (msg.account === this.opts.identity.account && msg.author === this.deviceId) {
          if (msg.code === "stale" || msg.code === "stale_key") this.inventory?.rejected(msg.seq);
          this.log(`runtime discovery rejected code=${relayLogCode(msg.code)}`);
        } else if (msg.account === undefined) {
          this.uplink.onResponse(msg);
          const thread = typeof msg.thread === "string" ? msg.thread : undefined;
          queueMicrotask(() => this.resumeRotations(thread));
        }
        return;
      case "thread_delete_state": {
        if (!this.canReconcileDeletion() || typeof msg.thread !== "string") return;
        const settle = this.deletionReceipts.get(msg.thread);
        const receipt = settle && this.deletions.receipt(msg.thread, msg);
        if (receipt) settle(receipt);
        return;
      }
      case "error":
        if (msg.code === "wrong_account" && typeof msg.thread === "string") this.taskHeartbeatSubscriptions.delete(msg.thread);
        if (typeof msg.id === "string") this.sentTaskAcks.delete(msg.id);
        if (this.mailboxRetry.refused(msg) && this.privateSend?.id === msg.id) {
          this.clearPrivateSend();
          this.flushPrivateReplies();
        }
        if (msg.code === "direct_unavailable" && typeof msg.id === "string") {
          this.directUnavailable(msg.id);
        }
        this.log(`relay error code=${relayLogCode(msg.code)}`);
        return;
      case "expired": {
        this.mailboxRetry.settled(msg);
        const { id } = msg;
        const known = isBoundedLogId(id) && (
          this.privateSend?.id === id || this.sentTaskAcks.has(id) || this.taskSendReceipts.has(id) ||
          this.opts.store.hasPrivateReplyId(id)
        );
        this.log(`relay expired id=${known ? id : "unknown"}`);
        return;
      }
      case "queued":
        if (typeof msg.id === "string") {
          this.mailboxRetry.settled(msg);
          this.opts.store.markResultQueued(msg.id);
          this.opts.store.markFrameQueued(msg.id);
          this.taskGrants.markQueued(msg.id);
          if (this.sentTaskAcks.delete(msg.id)) {
            this.subtasks.journal.finishAck(msg.id);
            this.wakeTasks();
          }
          if (this.privateSend?.id === msg.id) {
            this.clearPrivateSend();
            this.flushPrivateReplies();
          }
        }
        return;
      case "dev":
        if (msg.account !== this.opts.identity.account) return;
        if (this.devPage) this.devPage.entries.push(msg);
        else {
          try {
            const added = this.opts.identity.extendList([msg]);
            if (this.opts.identity.list.get(this.deviceId)?.revokedSeq !== undefined) {
              this.stopForRevocation(true);
            } else {
              this.applyRevocations();
              if (added && msg.op === "add") {
                this.syncThreadClientGrants();
                this.syncT3Grants();
              }
              this.flushGrants();
              this.resumeRotations();
              this.wakeTasks();
              if (added) this.refreshDiscoveryGrants();
            }
          } catch (error) {
            this.failDeviceSync(this.session, error);
          }
          this.ports?.recheckPeers();
        }
        return;
      case "page_end":
        if (this.observeDeletionHead(msg)) return;
        this.observeRotationHead(msg);
        return;
      case "devs_end":
        if (msg.account === this.opts.identity.account && msg.after === this.devPage?.after) this.devPage?.resolve(msg);
        return;
      case "disc":
        if (this.identityReady && this.inventory) {
          if (msg.author === this.deviceId && this.inventory.superseded(msg)) this.publishInventory();
          else {
            try {
              this.inventory.acceptDiscovery(msg);
              if (typeof msg.author === "string") this.remotePolicyCaps.delete(msg.author);
            } catch { /* inventory with no verified current key is unavailable */ }
            this.refreshRetryCards();
          }
        }
        return;
      case "disc_stored":
        if (msg.account === this.opts.identity.account && msg.author === this.deviceId) {
          try { this.inventory?.stored(msg.seq); }
          catch { this.log("runtime discovery receipt persistence failed"); }
          this.privateDirect?.stored(msg.seq);
          if (this.nativeHistoryActive) this.publishT3();
        }
        return;
      case "discs_end":
        if (this.identityReady && msg.account === this.opts.identity.account && msg.more === true && typeof msg.next === "string") {
          this.relay?.send({ v: 0, t: "discs", account: this.opts.identity.account, after: msg.next });
        }
        return;
      case "grant":
        if ((this.inventory || this.grantFirst) && this.identityReady && msg.scope === this.opts.identity.account) {
          try {
            if (this.grantFirst) {
              const material = openGrant(msg, { list: this.opts.identity.list, reader: this.opts.identity.machine });
              try { this.settingsKeys.add(material); }
              finally { material.secret.fill(0); }
              this.syncUserS3Settings();
            }
            this.inventory?.acceptGrant(msg);
            this.relay?.send({ v: 0, t: "discs", account: this.opts.identity.account });
            this.publishInventory();
            this.publishT3();
          } catch (error) {
            if (error instanceof ProtocolError && (error.code === "fork" || error.code === "list_behind")) {
              this.failDeviceSync(this.session, error);
            }
          }
        }
        return;
      case "grants_end":
        if (this.grantAfter !== undefined && msg.to === this.deviceId && msg.scope === this.opts.identity.account) {
          const after = this.grantAfter;
          this.grantAfter = undefined;
          if (msg.more === true && typeof msg.next === "number" && Number.isSafeInteger(msg.next) && msg.next > after) {
            this.requestInventoryGrants(msg.next);
          }
        }
        return;
      case "granted":
        if (msg.v === 0 && typeof msg.scope === "string" && typeof msg.key === "string" && typeof msg.to === "string") {
          if (msg.key === "k1" && msg.to === this.deviceId && this.opts.store.preparedThread(msg.scope)) {
            this.selfGrantResponse(msg, "stored");
          } else {
            this.opts.identity.markGrantStored(msg.scope, msg.key, msg.to);
            if (this.opts.store.thread(msg.scope)) this.uplink.kick(msg.scope);
            this.resumeRotations(msg.scope, false);
          }
        }
        return;
      case "presence": {
        const { device, online } = msg;
        if (typeof device !== "string" || !isDeviceId(device) || typeof online !== "boolean") return;
        // The relay announces every socket admission, even if another socket is still open.
        // Direct requests bypass the work queue, so invalidate prior offers before the next frame.
        if (!this.relay?.splitDirect && this.identityReady && this.opts.identity.list.isActive(device)) {
          this.ports?.peerConnectionChanged(device);
        }
        const session = this.session;
        this.enqueue(async () => {
          if (session !== this.session || !this.identityReady || !this.opts.identity.list.isActive(device)) return;
          if (!this.relay?.splitDirect && !online) this.terminals?.peerOffline(device);
          this.inventory?.observePresence(device, online, typeof msg.lastSeen === "number" ? msg.lastSeen : null);
          this.subtasks.observePresence(device, online);
          this.wakeTasks();
        });
        return;
      }
      case "revoke_result": {
        if (!this.identityReady || this.opts.relay?.token !== undefined ||
            (msg.result !== "revoked" && msg.result !== "already_delivered")) return;
        const tasks = this.subtasks;
        const row = tasks?.journal.parents().find(row => row.spawnCommand === msg.id && row.target === msg.to);
        if (!tasks || !row) return;
        this.opts.store.atomic(() => {
          if (msg.result === "revoked" && tasks.observeRevoke(row, row.spawnCommand, "revoked")) {
            this.taskGrants.revoke(row.task, row.attempt, row.target);
          }
          tasks.journal.finishRevoke(row.spawnCommand);
        });
        this.wakeTasks();
        return;
      }
      default:
        return; // presence, acked, queued, …
    }
  }

  private async recoverWritableThreads(): Promise<void> {
    this.settleDetachedSubmissions();
    await this.settleMissingChildWorktrees();
    const { identity, store } = this.opts;
    await Promise.all(Array.from(this.threads.values(), rt => this.recoverWritableThread(rt, { identity, store })));
  }

  private async recoverWritableThread(rt: ThreadRuntime, { identity, store }: Pick<BosundOptions, "identity" | "store">,
    retry = false): Promise<void> {
    if (this.stopping || !identity.canWriteThread(rt.thread) ||
        this.recovered.has(rt.thread) || this.recovering.has(rt.thread)) return;
    if (rt.info.project && this.retirement?.available(rt.info.project, "runtime") === false) return;
    if (this.workspaces.destroyed(rt.thread)) {
      this.recoveryFailed.delete(rt.thread);
      this.recovered.add(rt.thread);
      return;
    }
    // A missing worktree is settled history: the thread recovers closed.
    if (this.workspaces.attached(rt.thread) &&
        (this.workspaces.missingAttachment(rt.thread) || await this.settleAttachment(rt.thread))) {
      this.recoveryFailed.delete(rt.thread);
      this.recovered.add(rt.thread);
      return;
    }
    if (this.recovered.has(rt.thread) || this.recovering.has(rt.thread)) return;
    let complete = false;
    try {
      using reservation = this.reserveRuntimeProject(rt.info, true);
      this.recovering.add(rt.thread);
      const repairGenesis = !store.log.head(rt.thread);
      if (repairGenesis || this.workspaces.bound(rt.thread)) {
        // On relay startup a slow checkout must not hold unrelated mailbox commands.
        const background = this.relay && !retry && !repairGenesis;
        await this.verifyRuntimeFolder(rt.info, background ? rt : undefined);
        if (this.stopping || this.threads.get(rt.thread) !== rt || !identity.canWriteThread(rt.thread)) return;
        if (!this.runtimeProjectMatches(rt.info, repairGenesis)) throw new CommandError("unavailable");
      }
      // Older databases can contain a thread row without its first record.
      if (repairGenesis) rt.writer.write(this.header(rt.info));
      const interrupted = rt.writer.progress?.recover(this.now()) ?? false;
      this.secrets?.recoverPrevious(store.items(rt.thread, "secret_request").map(record => ({ thread: rt.thread, record })));
      await rt.recover(interrupted);
      this.reopenUnsentTaskResults(rt);
      this.recoveryFailed.delete(rt.thread);
      complete = true;
    } catch (error) {
      this.recoveryFailed.add(rt.thread);
      if (retry && error instanceof CommandError &&
          (error.code === "not_readable" || error.code === "not_found" || error.code === "busy")) throw error;
      this.log(`recover failed thread=${rt.thread} error=${error instanceof CommandError ? error.code : errorName(error)}`);
    } finally {
      if (this.recovering.delete(rt.thread) && complete && this.threads.get(rt.thread) === rt && identity.canWriteThread(rt.thread)) {
        this.recovered.add(rt.thread);
        if (this.drained) rt.wake();
      }
    }
  }

  /**
   * Obligations whose thread no longer exists here (an earlier release deleted it): no limit owner remains, and only a
   * reboot settles them (§5.7). A reboot restarts the daemon, so startup is enough.
   */
  private settleDetachedSubmissions(): void {
    const { store } = this.opts;
    const proof = this.opts.processProof ?? HOST_PROOF;
    for (const row of store.submissions.all()) {
      if (this.threads.has(row.thread)) continue;
      const boot = row.boot === "" ? proof.bootId() : null;
      if (boot) store.durable(() => store.submissions.stampBoot(row.run, boot));
      if (boot || evaluate(row, false, proof) !== "rebooted") continue;
      store.durable(() => {
        store.submissions.settle(row.run, "rebooted", this.now());
        // A carried attempt whose thread is gone still ends, as unconfirmed.
        if (row.purpose === "first_turn" && row.attempt) {
          store.submissions.markDelivery(row.run, "unknown");
          this.unconfirmedAttempt(row.attempt, row.run);
        }
        store.submissions.close(row.run, this.now());
      });
    }
  }

  /** A carried first turn whose receiving process is proven gone ends `delivery_unconfirmed` or `cancelled` (§8.1). */
  private unconfirmedAttempt(attempt: string, run: string): void {
    const row = this.subtasks.journal.target(attempt);
    if (row?.childThread && row.startClaim && this.subtasks.settleUnconfirmedFirstTurn(
      { id: { task: row.task, attempt }, childThread: row.childThread, claim: row.startClaim }, run)) this.wakeTasks();
  }

  private async settleMissingChildWorktrees(): Promise<void> {
    const { identity, store } = this.opts;
    let settled = false;
    await Promise.all(this.subtasks.journal.targets().map(async child => {
      const thread = child.childThread;
      if (!thread) return;
      const rt = this.threads.get(thread);
      if (!rt || !rt.info.project || this.stopping || !identity.canWriteThread(thread) || this.recovered.has(thread) ||
          this.recovering.has(thread) || !this.workspaces.owns(thread) || this.workspaces.destroyed(thread) ||
          this.retirement?.available(rt.info.project, "runtime") === false) return;
      this.recovering.add(thread);
      try {
        if (!store.item(thread, "itm_worktree_missing") &&
            !await this.workspaces.missing(thread, rt.info.project, rt.info.cwd)) return;
        if (this.stopping || this.threads.get(thread) !== rt || !identity.canWriteThread(thread)) return;
        await rt.settleMissingWorktree(() => {
          if (this.subtasks.loseWorkspace(child, thread)) settled = true;
        });
        this.recoveryFailed.delete(thread);
        this.recovered.add(thread);
      } catch (error) {
        this.log(`missing worktree settlement failed thread=${thread} error=${errorName(error)}`);
      } finally {
        this.recovering.delete(thread);
      }
    }));
    if (settled) this.wakeTasks();
  }

  private applyRevocations(): void {
    const { identity, store } = this.opts;
    this.taskGrants.applyRevocations(identity.list);
    this.subtasks.applyRevocations(identity.list);
    this.purgeGitHubPreviews();
    this.terminals?.recheck();
    this.privateDirect?.recheck();
    for (const [device, path] of this.livePaths) {
      if (identity.list.frozen || !identity.list.isActive(device)) this.dropLivePath(path, device);
    }
    // A blocked writer keeps its task state locally and publishes the failure after cutover.
    for (const { task, attempt, parent, target } of this.taskGrants.revokedAttempts()) {
      const rt = this.threads.get(parent);
      if (!rt || !identity.canWriteThread(parent) || this.subtasks.journal.parent(attempt)?.delegation) continue;
      const card = store.items(parent, "task").find(({ data }) =>
        data.task === task && data.attempt === attempt && data.state !== "failed" &&
        data.target && typeof data.target === "object" && "machine" in data.target && data.target.machine === target);
      if (!card || ["done", "cancelled", "declined"].includes(String(card.data.state))) continue;
      rt.writer.write({ ...card, ts: this.now(), status: "failed",
        data: { ...card.data, state: "failed", reason: "target_revoked", pending: null } });
    }
    for (const rt of this.threads.values()) {
      if (store.deletionFenced(rt.thread) || identity.canWriteThread(rt.thread) || this.retiring.has(rt.thread)) continue;
      if (this.recovered.delete(rt.thread) || this.recovering.has(rt.thread)) {
        // Supersede the runtime so old callbacks cannot publish when the new epoch opens.
        const retirement = rt.close({ revokeOutput: true })
          .catch(() => this.log(`runtime close failed thread=${rt.thread}`))
          .finally(() => {
            this.retiring.delete(rt.thread);
            this.resumeRotations(rt.thread);
          });
        this.retiring.set(rt.thread, retirement);
        this.threads.delete(rt.thread);
        this.runtime(rt.info);
      }
    }
  }

  private resumeRotations(thread?: string, sendGrants = true): void {
    if (!this.devicesSynced || this.stopping) return;
    const { identity, store } = this.opts;
    const incoming = this.subtasks.journal.incomingThread();
    const nativeHistory = this.t3Publisher.nativeWriterThreads();
    const nativeChildren = thread === undefined ? store.threads().filter(info => store.isNativeChildThread(info.thread)).map(info => info.thread) : [];
    const scopes = thread === undefined ? [...this.threads.keys(), ...(incoming ? [incoming] : []), ...nativeHistory, ...nativeChildren] : [thread];
    let recovered = false;
    let pending = false;
    for (const scope of scopes) {
      if (store.deletionFenced(scope) || identity.canWriteThread(scope) || this.retiring.has(scope)) continue;
      const writer = this.threads.get(scope)?.writer ??
        (scope === incoming || nativeHistory.includes(scope) || store.isNativeChildThread(scope) ? this.writer(scope) : undefined);
      if (!writer) continue;
      pending = true;
      try {
        this.probeRotationHead(scope);
        writer.rotate(this.now());
        if (identity.canWriteThread(scope)) recovered = true;
      } catch (error) {
        this.log(`rotation paused thread=${scope} error=${errorName(error)}`);
      }
    }
    if (pending && sendGrants) this.flushGrants();
    if (recovered) {
      this.enqueue(async () => {
        this.applyRevocations();
        await this.recoverWritableThreads();
        this.syncThreadClientGrants();
        this.syncT3Grants();
        this.publishT3();
        this.flushGrants();
        this.flushTaskAdmission();
        this.prs.wake();
        this.dispatchAll();
      });
    }
  }

  /** A lost ACK can be recovered by reading the relay head without retransmitting the exposed tail. */
  private probeRotationHead(thread: string): void {
    const { store, identity } = this.opts;
    if (!identity.list.isActive(this.deviceId) || identity.list.frozen || this.rotationHeadProbes.has(thread)) return;
    const head = store.lastEnvelope(thread);
    const up = store.uplink(thread);
    if (!head || up.diverged || up.blocked || identity.canPublishRecord(thread, head.key)) return;
    // The uplink sends only one record before saving its acknowledgement.
    const oneInFlight = (head.epoch === up.epoch && head.seq === up.seq + 1) ||
      (head.epoch === up.epoch + 1 && head.seq === 1);
    if (!oneInFlight) return;
    // A future epoch returns a head without replaying old ciphertext.
    const epoch = head.epoch + 1;
    if (this.relay?.send({ v: 0, t: "sub", thread, epoch, after: 0 })) this.rotationHeadProbes.set(thread, epoch);
  }

  private observeRotationHead(msg: RelayMessage): void {
    if (!this.devicesSynced || typeof msg.thread !== "string" || msg.after !== 0 || msg.count !== 0 || msg.more !== false ||
        !this.rotationHeadProbes.has(msg.thread) || this.rotationHeadProbes.get(msg.thread) !== msg.epoch) return;
    const { store } = this.opts;
    const local = store.lastEnvelope(msg.thread);
    const remote = msg.head as { epoch?: unknown; seq?: unknown; hash?: unknown } | null | undefined;
    if (local && remote?.epoch === local.epoch && remote.seq === local.seq && remote.hash === b64u(envelopeHash(local))) {
      this.rotationHeadProbes.delete(msg.thread);
      store.setUplink(msg.thread, local.epoch, local.seq);
      this.resumeRotations(msg.thread);
    }
  }

  private deletionRecord(thread: string, envelope: RecordEnvelope | null): RecordBody | undefined {
    if (!envelope || envelope.author !== this.deviceId) return;
    const { identity } = this.opts;
    try {
      const opened = openRecord(envelope, {
        thread, writer: identity.list.writer(this.deviceId),
        threadKeys: (key, epoch) => identity.keyForRecord(thread, key, epoch),
      });
      if (opened.supported) return opened.body;
    } catch { /* Unverifiable history cannot authorize deletion. */ }
  }

  private deletionGenesis(thread: string): RecordBody | undefined {
    const genesis = this.opts.store.envelopeAt(thread, 0, 1);
    if (genesis?.prev !== b64u(genesisHash())) return;
    const body = this.deletionRecord(thread, genesis);
    if (body?.kind === "thread" && body.item === "itm_thread" && body.data.machine === this.deviceId) return body;
  }

  private nativeChildRetired(parent: string, child: string, genesis: RecordBody): boolean {
    const { store } = this.opts;
    const native = genesis.native?.thread;
    if (genesis.native?.provider !== CODEX.id || !native) return false;
    const candidates = store.items(parent, "subagent").filter(card =>
      card.data.childThread === child || card.data.nativeChild === native);
    if (candidates.length !== 1) return false;
    const item = candidates[0]!.item;
    const position = store.itemPosition(parent, item);
    if (!position) return false;
    const card = this.deletionRecord(parent, store.envelopeAt(parent, position.epoch, position.seq));
    const states = card?.data.agentsStates as Record<string, { status?: string }> | undefined;
    return card?.item === item && card.kind === "subagent" && card.data.origin === "native" &&
      card.native?.provider === CODEX.id && card.data.parent === card.native.thread &&
      card.data.nativeChild === native && card.data.childThread === child && progressTerminal(card.status) &&
      states?.[native]?.status !== "notFound";
  }

  private inspectDeletion(thread: string): { nonce: string; sources: string[] } {
    const { store, identity } = this.opts;
    if (thread === this.subtasks.journal.incomingThread()) throw new CommandError("unavailable");
    const last = store.lastEnvelope(thread);
    if (last && last.author !== this.deviceId) throw new CommandError("not_target");
    const foreign = this.subtasks.journal.parents().some(row => row.childThread === thread && row.target !== this.deviceId);
    if (foreign && !last) throw new CommandError("not_target");
    const info = store.thread(thread);
    const nonce = identity.writerNonce(thread);
    if (!info && !nonce && !last && !store.preparedThread(thread) &&
        !this.subtasks.journal.targets().some(attempt => attempt.childThread === thread)) {
      throw new CommandError("unknown_thread");
    }
    // Checked here, inside the admission's transaction, as the rows are: a cancelled attempt's stop is not complete.
    if (this.deletionBusy(thread) || this.subtasks.journal.stopRequestedFor(thread)) throw new CommandError("busy");
    const genesis = this.deletionGenesis(thread);
    if (!info || !nonce || !genesis) throw new CommandError("unavailable");
    if (!identity.canWriteThread(thread)) throw new CommandError("busy");

    const staged = this.t3Publisher.stagedSource(thread);
    const sources = staged ? [staged] : [];
    if (Object.hasOwn(genesis.data, "importedFrom") && !staged) throw new CommandError("unavailable");
    const scope = nativeHistoryScope(identity.account, this.deviceId);
    const addNative = (source: unknown, sessionId: unknown) => {
      if (can(source, "nativeHistory") && typeof sessionId === "string" && sessionId)
        sources.push(nativeHistoryStagedId(scope, { source: source as typeof CLAUDE.id | typeof CODEX.id, sessionId }));
    };
    addNative(genesis.native?.provider, genesis.native?.thread);
    addNative(info.runtime, info.nativeThread);
    for (const session of store.log.db.query<{ runtime: string; native: unknown }, [string]>(
      "SELECT runtime, json_extract(binding, '$.native') AS native FROM native_sessions WHERE thread = ?",
    ).all(thread)) addNative(session.runtime, session.native);
    return { nonce, sources };
  }

  private deletionBusy(thread: string): boolean {
    const { store } = this.opts;
    const runtime = this.threads.get(thread);
    const imported = store.isImportedThread(thread);
    return this.commandAdmissions.has(thread) || this.recovering.has(thread) || this.recoveryFailed.has(thread) ||
      this.retiring.has(thread) || this.workspaces.removalPending(thread) ||
      (runtime !== undefined && (!this.recovered.has(thread) || runtime.workspaceBusy)) ||
      !!this.terminals?.hasThread(thread) || !!this.ports?.hasTunnel(thread) || !!this.ports?.hasPreview(thread) ||
      store.deletionBusy(thread, imported) || (imported && this.t3Publication !== undefined);
  }

  private taskDependencyFenced(row: ParentAttempt): boolean {
    const { store } = this.opts;
    return (row.delegation?.dependencies ?? []).some(task => {
      const dependency = this.subtasks.journal.current(task);
      return dependency ? store.deletionFenced(dependency.childThread) : false;
    }) || (row.staged?.dependencies ?? row.dependencyAttempts ?? []).some(({ attempt }) => {
      const dependency = this.subtasks.journal.parent(attempt);
      return dependency ? store.deletionFenced(dependency.childThread) : false;
    });
  }

  /** `root`: the thread a deletion request names; absent when only a thread's dependants are asked for. */
  private deletionGraph(root?: string): DeletionDependency[] {
    const { store } = this.opts;
    const journal = this.subtasks.journal;
    const parents = journal.parents();
    const targets = journal.targets();
    const targetAttempts = new Map(targets.map(row => [row.attempt, row]));
    const parentAttempts = new Map(parents.map(row => [row.attempt, row]));
    const current = new Map(parents.filter(row => row.current).map(row => [row.task, row]));
    const edges: DeletionDependency[] = [];
    const absentAttempts = new Set<string>();
    for (const row of parents) {
      const child = targetAttempts.get(row.attempt);
      const local = row.target === this.deviceId;
      const notStarted = row.proof === "unsent" && !child ||
        local && row.proof === "target_ack" && child?.startHandoff === false && isTerminal(child.state) && isTerminal(row.state);
      const absent = notStarted && !store.thread(row.childThread) && !store.lastEnvelope(row.childThread);
      if (absent) absentAttempts.add(row.attempt);
      // Deleting a replaced attempt's own child here closes its follow-ups in the admission transaction, with its
      // retirement proof (§5.2.4).
      const closedAtAdmission = local && row.childThread === root && child?.state === "done" &&
        parents.some(link => link.retiring === row.attempt && link.parentThread !== root);
      const closingFollowUps = row.state === "done" && row.orchestrationVersion === 1 && row.cancelReason !== undefined &&
        row.outcome?.followupsClosed !== true && row.outcome?.destroyed !== true && !closedAtAdmission;
      const settled = absent || (isTerminal(row.state) && row.proof !== "revoked" && row.outcome?.reason !== "target_revoked" &&
        row.proof === "target_ack" && row.outcome?.state === row.state && !closingFollowUps &&
        (!row.retiring || !this.subtasks.taskRetirementPending(row.task)) &&
        (!local || child?.childThread === row.childThread));
      // A given-up attempt blocks no deletion of its parent, and its child is no part of the cascade (§5.2.4).
      const detached = row.abandoned !== undefined && (!row.retiring || !this.subtasks.taskRetirementPending(row.task));
      edges.push({ parent: row.parentThread, child: row.childThread, writer: row.target, settled: settled || detached,
        ...(absent && { absent }), ...(detached && { detached }) });
      if (settled || detached) continue;
      const dependencies = new Set([
        ...(row.delegation?.dependencies ?? []).map(task => current.get(task)),
        ...(row.staged?.dependencies ?? row.dependencyAttempts ?? []).map(({ attempt }) => parentAttempts.get(attempt)),
      ]);
      for (const dependency of dependencies) {
        if (dependency) edges.push({ parent: dependency.childThread, child: row.childThread, settled: false });
      }
    }
    for (const row of targets) {
      if (!row.childThread || !row.parentThread) continue;
      const parent = parentAttempts.get(row.attempt);
      if (absentAttempts.has(row.attempt)) continue;
      const retired = isTerminal(row.state) && row.outcome?.state === row.state && row.terminalAt !== undefined &&
        !this.retiringChildRuns.has(row.attempt) && !this.childResourceClosures.has(row.attempt);
      // A foreign parent must have closed its follow-up path. For a local parent the durable child fence blocks it.
      const fencedUpstream = row.parent === this.deviceId
        ? parent?.parentThread === row.parentThread
        : row.state !== "done" || row.outcome?.followupsClosed === true || row.outcome?.destroyed === true;
      edges.push({ parent: row.parentThread, child: row.childThread, writer: this.deviceId,
        settled: retired && fencedUpstream && !this.deletionBusy(row.parentThread) });
    }

    const known = new Set(edges.map(({ parent, child }) => JSON.stringify([parent, child])));
    for (const info of store.threads()) {
      const genesis = this.deletionGenesis(info.thread);
      const parent = genesis?.data.parent ?? store.item(info.thread, "itm_thread")?.data.parent;
      if (!parent || typeof parent !== "object" || !("thread" in parent) || typeof parent.thread !== "string" ||
          known.has(JSON.stringify([parent.thread, info.thread]))) continue;
      const settled = !!genesis && !("attempt" in parent) && !this.deletionBusy(parent.thread) &&
        (Object.hasOwn(genesis.data, "importedFrom") ||
          (store.isNativeChildThread(info.thread) && this.nativeChildRetired(parent.thread, info.thread, genesis)));
      edges.push({ parent: parent.thread, child: info.thread, writer: this.deviceId,
        settled });
    }
    return [...edges.filter(edge => !this.deletions.completed(edge.child)), ...this.deletions.pendingDependencies()];
  }

  private canReconcileDeletion(): boolean {
    const { list } = this.opts.identity;
    return !this.stopping && this.devicesSynced && this.relay?.supportsThreadDelete === true &&
      !list.frozen && list.isActive(this.deviceId);
  }

  private resumeThreadDeletions(): void {
    if (this.stopping) return;
    if (this.canReconcileDeletion()) this.finishCompletedDeletions();
    const connected = this.canReconcileDeletion();
    for (const root of connected ? this.deletions.roots() : this.deletions.rootsWithLocalWork()) {
      if (this.deletionWork.has(root)) continue;
      const work = this.runThreadDeletion(root)
        .catch(error => this.log(`thread deletion paused error=${errorName(error)}`))
        .finally(() => {
          this.deletionWork.delete(root);
          this.scheduleDeletionRetry();
        });
      this.deletionWork.set(root, work);
    }
  }

  private scheduleDeletionRetry(): void {
    if (this.stopping || this.deletionRetry) return;
    this.deletionRetry = setTimeout(() => {
      this.deletionRetry = undefined;
      this.resumeThreadDeletions();
    }, this.opts.threadDeletionFixture ? 100 : 5_000);
    this.deletionRetry.unref();
  }

  private async runThreadDeletion(root: string): Promise<void> {
    for (const thread of this.deletions.pendingLocals(root)) {
      if (!await this.retireDeletedThread(thread)) return;
    }
    while (this.canReconcileDeletion() && !this.deletions.completed(root)) {
      let newMarker = false;
      const marker = await this.deletions.prepare(root, thread => this.closeDeletionRuntime(thread), entry => {
        newMarker = true; // This leg had no persisted marker when we started.
        return this.probeDeletionHead(entry);
      });
      if (!marker || !this.canReconcileDeletion()) return;
      const { thread } = marker;
      const submission = this.deletions.submission(thread);
      if (!submission) return;
      const session = this.session;
      const query = JSON.stringify({ v: 0, t: "thread_delete_status", thread, digest: submission.digest });
      // An unbound error cannot distinguish a missed submission from an unrelated rejection.
      let state = await this.deletionExchange(thread, newMarker ? submission.text : query);
      if (!state && !newMarker && !submission.installed && session === this.session && this.canReconcileDeletion()) {
        state = await this.deletionExchange(thread, submission.text);
      }
      if (!state || session !== this.session || !this.canReconcileDeletion()) return;
      this.deletions.saveReceipt(state);
      if (!submission.localDone && !await this.retireDeletedThread(thread)) return;
      if (!this.deletions.completed(thread)) return;
    }
    if (this.canReconcileDeletion()) this.finishCompletedDeletions();
  }

  private deletionExchange(thread: string, text: string): Promise<ThreadDeleteState | undefined> {
    return new Promise(resolve => {
      const settle = (state?: ThreadDeleteState) => {
        clearTimeout(timer);
        this.deletionReceipts.delete(thread);
        resolve(state);
      };
      const timer = setTimeout(settle, this.opts.appendTimeoutMs ?? 3_000);
      timer.unref();
      this.deletionReceipts.set(thread, settle);
      try {
        if (!this.relay?.sendText(text)) settle();
      } catch { settle(); }
    });
  }

  private async retireDeletedThread(thread: string): Promise<boolean> {
    await this.closeDeletionRuntime(thread);
    await resetAttachmentSpool(threadAttachmentSpool(this.attachmentDir, thread));
    if (this.stopping) return false;
    const { store, identity } = this.opts;
    const runtime = this.workspaces.owns(thread) ? this.workspaceRuntime(thread) : undefined;
    const workspace = runtime && {
      terminalAt: runtime.terminalAt, attemptEndedAt: runtime.attemptEndedAt, generation: runtime.generation,
    };
    const deletedBinding = this.workspaces.binding(thread);
    purgeThreadLocal(store, identity, thread, workspace, () => {
      this.mcp.rules.pruneRetiredSessions(candidate => candidate === thread);
    }, () => {
      enqueueThreadS3Deletes(store.log.db, thread, storageId => this.userS3.prefixForStorageId(storageId), this.now());
    });
    if (deletedBinding && "attachment" in deletedBinding) this.workspaces.republish(deletedBinding.attachment);
    this.ephemeralFrames.removeThread(thread);
    this.purgeGitHubPreviews();
    if (!checkpointThreadPurge(store)) return false;
    this.deletions.markLocalDone(thread);
    this.push?.threadRemoved(thread);
    void this.s3Outbox.drain();
    return true;
  }

  private finishCompletedDeletions(): void {
    const { store, identity } = this.opts;
    for (const { thread, sender, id, digest } of this.deletions.completedRequests()) {
      try {
        const recipient = identity.list.get(sender);
        if (recipient?.role !== "client" || recipient.revokedSeq !== undefined) {
          store.durable(() => store.recordCommand({
            sender, id, digest, outcome: "dropped", resultId: null, result: null,
          }, this.now()));
        } else if (!this.finishCommand(id, recipient, digest, THREAD_DELETE, thread, {
          outcome: "accepted", disposition: "applied",
        })) continue;
        this.relay?.send({ v: 0, t: "ack", from: sender, id });
      } catch (error) {
        this.log(`thread deletion result paused error=${errorName(error)}`);
      }
    }
  }

  private async closeDeletionRuntime(thread: string): Promise<void> {
    const runtime = this.threads.get(thread);
    if (!runtime || this.stopping) return;
    const closing = runtime.close({ revokeOutput: true });
    this.retiring.set(thread, closing);
    try {
      await closing;
      this.threads.delete(thread);
      this.recovered.delete(thread);
    } finally {
      this.retiring.delete(thread);
    }
  }

  private async probeDeletionHead({ thread, head }: FrozenDeletion): Promise<ThreadDeletionHead | null> {
    const { store } = this.opts;
    const up = store.uplink(thread);
    if (this.stopping || !Number.isSafeInteger(head.epoch + 1) || !this.devicesSynced ||
        !this.relay?.supportsThreadDelete) return null;
    const session = this.session;
    if (!up.blocked && !up.diverged) this.uplink.kick(thread);
    const epoch = head.epoch + 1;
    const { promise, resolve } = Promise.withResolvers<ThreadDeletionHead | null>();
    const timer = setTimeout(() => settle(null), this.opts.appendTimeoutMs ?? 30_000);
    timer.unref();
    const settle = (remote: ThreadDeletionHead | null) => {
      clearTimeout(timer);
      this.deletionHeadProbes.delete(thread);
      resolve(remote);
    };
    this.deletionHeadProbes.set(thread, { epoch, settle });
    if (!this.relay.send({ v: 0, t: "sub", thread, epoch, after: 0 })) settle(null);
    const remote = await promise;
    if (this.stopping || session !== this.session || !this.devicesSynced || !this.relay.supportsThreadDelete) return null;
    if (remote?.epoch === head.epoch && remote.seq === head.seq && remote.hash === head.hash) {
      store.setUplink(thread, head.epoch, head.seq);
    }
    return remote;
  }

  private observeDeletionHead(msg: RelayMessage): boolean {
    if (msg.v !== 0 || !this.canReconcileDeletion() || typeof msg.thread !== "string") return false;
    const probe = this.deletionHeadProbes.get(msg.thread);
    if (!probe || probe.epoch !== msg.epoch || msg.after !== 0 || msg.count !== 0 || msg.more !== false) return false;
    const head = msg.head as Partial<ThreadDeletionHead> | null | undefined;
    probe.settle(head && typeof head.epoch === "number" && typeof head.seq === "number" && typeof head.hash === "string"
      ? { epoch: head.epoch, seq: head.seq, hash: head.hash } : null);
    return true;
  }

  private enqueue(work: () => Promise<void>, lane?: string | null): void {
    void this.lanes.enqueue(lane, work);
  }

  sweepWorkspaces(): Promise<void> | undefined {
    if (this.drained && !this.stopping) return this.workspaces.sweep();
  }

  openWorkspaceEditor<T extends { pid: number; exited: Promise<number> }>(cwd: string, launch: (isolated: boolean) => T): Promise<T> {
    return this.workspaces.openEditor(cwd, launch);
  }

  private workspaceRuntime(thread: string) {
    const { store } = this.opts;
    const retired = store.log.db.query<{ lifecycle: string }, [string]>(
      "SELECT lifecycle FROM thread_delete_workspace WHERE thread = ?",
    ).get(thread);
    if (retired) return { active: false, ...JSON.parse(retired.lifecycle) as RetiredWorkspace };
    const runtime = this.threads.get(thread);
    const runs = store.items(thread, "run");
    const last = runs.at(-1);
    const live = runs.some(run => run.status === "pending" || run.status === "running" || run.status === "waiting");
    const queued = ["pending", "running", "waiting"].some(status => store.items(thread, "user_message", status).length > 0);
    const child = store.item(thread, "itm_thread")?.data.parent;
    const attempt = child && typeof child === "object" && "attempt" in child && typeof child.attempt === "string"
      ? this.subtasks.journal.target(child.attempt) : this.subtasks.journal.targets().find(row => row.childThread === thread);
    const active = !!runtime?.workspaceBusy || live || queued || !!attempt && !isTerminal(attempt.state);
    return {
      active, terminalAt: active ? null : attempt?.terminalAt ?? last?.ts ?? null,
      attemptEndedAt: attempt && isTerminal(attempt.state) ? attempt.terminalAt ?? null : null,
      generation: typeof last?.data.runtimeGen === "string" ? last.data.runtimeGen : last?.item ?? "",
    };
  }

  private dispatchAll(): void {
    for (const rt of this.threads.values()) rt.wake();
  }

  // ── commands ───────────────────────────────────────────────────────────────

  /** Authenticate, dedupe, apply, persist the result and ack one `cmd` envelope from the relay. */
  async handleCommand(raw: RelayMessage, session = this.session, receivedAt = this.now(), detachQuota = false): Promise<void> {
    if (isDirectId(raw.id) || isTerminalEnvelopeId(raw.id)) return;
    if (this.stopping || !this.opts.identity.list.isActive(this.deviceId)) return; // not acked: redelivered after the restart
    let envelope;
    try {
      envelope = parseCommandEnvelope(raw);
    } catch {
      this.log("command dropped: malformed envelope");
      return;
    }
    const ack = () => session === this.session && this.relay?.send({ v: 0, t: "ack", from: envelope.from, id: envelope.id });
    let opened: OpenedCommand;
    try {
      opened = this.opts.identity.authenticateCommand(raw);
    } catch (error) {
      this.log(`command dropped code=${error instanceof ProtocolError ? relayLogCode(error.code) : "invalid"}`);
      ack();
      return;
    }
    const { sender, body: signedBody } = opened;
    if (isTerminalOp(signedBody.op)) { ack(); return; }
    const logId = isBoundedLogId(envelope.id) ? envelope.id : "unknown";
    if (sender.role === "machine" && this.taskReferenceReads.matches(envelope)) {
      if (signedBody.op !== "command_result") this.taskReferenceReads.reject(envelope, "invalid_ref");
      else if (!await this.receiveTaskReferenceResult(opened, session)) return;
      ack();
      return;
    }
    if (signedBody.op === "command_result" || signedBody.op === "result_frame") {
      if (signedBody.op === "command_result" && sender.role === "machine") {
        let authorized = false;
        try {
          this.authorizeCommand(opened);
          authorized = true;
        } catch (error) {
          if (error instanceof ProtocolError && error.code === "list_behind") {
            try {
              await this.syncDevices(session);
              this.applyRevocations();
              this.syncThreadClientGrants();
              this.flushGrants();
              this.uplink.onSession();
              this.resumeRotations();
              this.refreshDiscoveryGrants();
            } catch (syncError) {
              this.failDeviceSync(session, syncError);
              return;
            }
            if (session !== this.session) return;
            try {
              this.opts.identity.list.requireActive(sender.device, "machine");
              this.authorizeCommand(opened);
              authorized = true;
            } catch (retryError) {
              if (retryError instanceof ProtocolError && retryError.code === "list_behind") return;
            }
          }
        }
        let rejection: CommandResultBody | undefined;
        if (authorized) {
          try {
            const receipt = parseCommandResult(signedBody);
            if (receipt.outcome === "rejected") rejection = receipt;
            const waiting = this.taskSendReceipts.get(receipt.replyTo);
            if (waiting?.target === sender.device && envelope.id === resultCommandId({ from: this.deviceId, to: sender.device, id: receipt.replyTo })) {
              const outcome = receipt.outcome === "accepted"
                ? receipt.disposition === "queued" ? "queued" : "dispatched"
                : receipt.reason!;
              waiting.settle({ outcome, ...(receipt.run && { run: receipt.run }), ...(receipt.item && { item: receipt.item }) });
            }
          } catch { /* unauthenticated and malformed results cannot resolve a handoff */ }
        }
        // A target without exact starts can refuse a version-3 spawn this way. Outside the catch: a failure to record
        // it leaves the result unacknowledged.
        if (rejection && this.subtasks) {
          const refused = rejection;
          this.opts.store.atomic(() => {
            const ended = this.subtasks.spawnRejected({ device: sender.device, role: "machine" }, envelope.id, refused);
            if (ended) this.taskGrants.acknowledge(sender.device, { ...ended, state: "not_started" });
          });
          this.wakeTasks();
        }
      }
      ack();
      return;
    }

    const { ckpt: _checkpoint, ...operation } = signedBody;
    if (!this.drained && sender.role === "client" && operation.op === "task_send") {
      this.heldTaskFollowUps.push(raw);
      return;
    }
    const apply = async (at: number) => {
      const scopes = this.deletionCommandScopes(operation);
      for (const thread of scopes) this.commandAdmissions.set(thread, (this.commandAdmissions.get(thread) ?? 0) + 1);
      try {
        await this.applyCommand(opened, operation, raw, session, at, ack, detachQuota);
      } finally {
        for (const thread of scopes) {
          const remaining = this.commandAdmissions.get(thread)! - 1;
          if (remaining) this.commandAdmissions.set(thread, remaining);
          else this.commandAdmissions.delete(thread);
        }
      }
    };
    // A history read can take seconds: it must not hold approvals and interrupts behind it.
    const reading = operation.op === "task_handoff_preview" || operation.op === "task_retry" && Object.hasOwn(operation, "carry");
    if (!reading && operation.op !== PR_CHECKOUT && operation.op !== CODEX_RESET_CREDIT_DETAILS) return apply(this.now());

    const key = JSON.stringify([sender.device, envelope.id]);
    const digest = commandDigest(operation.op === PR_CHECKOUT ? signedBody : operation);
    const running = this.inFlightCommands.get(key);
    if (running) {
      if (running.digest !== digest) { ack(); return; }
      // A second delivery waits for the first and then only acknowledges: no second read, build or refresh.
      const settled = running.done.then(() => { if (this.opts.store.ledger(sender.device, envelope.id)) ack(); });
      if (!reading || !detachQuota) await settled;
      return;
    }
    const done = Promise.withResolvers<void>();
    this.inFlightCommands.set(key, { digest, done: done.promise });
    const run = (async () => {
      try {
        await apply(operation.op === PR_CHECKOUT ? receivedAt : this.now());
      } finally {
        this.inFlightCommands.delete(key);
        done.resolve();
      }
    })();
    if (!reading || !detachQuota) return run;
    const tracked: Promise<void> = run.catch(error => this.log(`command read error=${errorName(error)}`))
      .finally(() => { this.carryCommands.delete(tracked); });
    this.carryCommands.add(tracked);
  }

  private readCarry(source: CarryFetch): Promise<CarryRead> {
    return readThreadChain(source, {
      store: this.opts.store, identity: this.opts.identity, signal: this.carryAbort.signal,
      ...(this.opts.relay && { relay: this.opts.relay }),
    });
  }

  private deletionCommandScopes(operation: Record<string, unknown> & { op: string }): Set<string> {
    if (operation.op === THREAD_DELETE) return new Set();
    if (operation.op === "task_retry") {
      // Only a valid retry can name threads for deletion admission.
      try { parseTaskClientCommand(operation); } catch { return new Set(); }
    }
    const scopes = [operation.thread, operation.sourceThread, operation.parentThread];
    if (operation.op === "task_spawn" && operation.childKey && typeof operation.childKey === "object" &&
        "thread" in operation.childKey) scopes.push(operation.childKey.thread);
    if (operation.op.startsWith("task_") && typeof operation.attempt === "string") {
      const parent = this.subtasks.journal.parent(operation.attempt);
      const target = this.subtasks.journal.target(operation.attempt);
      scopes.push(parent?.parentThread, parent?.childThread, target?.parentThread, target?.childThread);
    }
    return new Set(scopes.filter((thread): thread is string => typeof thread === "string"));
  }

  private async applyCommand(
    opened: OpenedCommand, operation: Record<string, unknown> & { op: string }, raw: RelayMessage,
    session: number, receivedAt: number, ack: () => unknown, detachQuota = false,
  ): Promise<void> {
    const { sender, envelope, body: signedBody } = opened;
    const logId = isBoundedLogId(envelope.id) ? envelope.id : "unknown";
    const checkout = operation.op === PR_CHECKOUT;
    const deletion = operation.op === THREAD_DELETE;
    const digest = commandDigest(checkout || deletion ? signedBody : operation);
    const mcpOperation = MCP_CLIENT_OPS.has(operation.op) ||
      (operation.op === "permission_rule_edit" && (operation.pattern as { kind?: unknown } | null)?.kind === "mcp_tool") ||
      (operation.op === "permission_rule_revoke" && typeof operation.rule === "string" && operation.rule.startsWith("mcp_"));
    const permissionOperation = mcpOperation || PERMISSION_CLIENT_OPS.has(operation.op);
    const scratchOperation = SCRATCH_DIRECTORY_OPS.has(operation.op);
    const store = this.opts.store;
    const known = store.ledger(sender.device, envelope.id);
    const pending = store.pendingCommand(sender.device, envelope.id);
    const matches = (earlier: string) => earlier === digest ||
      (!checkout && !deletion && (earlier === commandDigest(signedBody) || earlier === commandDigest({ ct: envelope.ct }))); // pre-release ledger formats
    const retirementDigest = this.retirement?.commandDigestFor(sender.device, envelope.id);
    if ((known && !matches(known.digest)) || (pending && !matches(pending.digest)) ||
        (retirementDigest !== undefined && retirementDigest !== digest)) {
      this.log(`command dropped id=${logId} from=${sender.device} code=id_reused`);
      ack();
      return;
    }

    let rejection: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        this.authorizeCommand(opened);
        break;
      } catch (error) {
        const code = error instanceof ProtocolError || error instanceof CommandError ? error.code : "internal_error";
        // A verified replay may expose fork evidence but cannot change its already recorded outcome.
        if ((known || (pending && pending.progress.kind !== "thread_create")) &&
            (code !== "list_behind" || !known || !store.readScope(sender.device, envelope.id))) {
          rejection = code;
          break;
        }
        if (code !== "list_behind") {
          rejection = code;
          break;
        }
        if (attempt === 1) {
          this.log(`command paused id=${logId} code=list_behind`);
          return;
        }
        try {
          await this.syncDevices(session);
          this.applyRevocations();
          this.syncThreadClientGrants();
          this.flushGrants();
          this.uplink.onSession();
          this.resumeRotations();
          this.refreshDiscoveryGrants();
          // The newly verified list may have revoked this sender.
          this.opts.identity.list.requireActive(sender.device);
        } catch (syncError) {
          this.failDeviceSync(session, syncError);
          return;
        }
        if (session !== this.session) return;
      }
    }
    if (known) {
      const scope = store.readScope(sender.device, envelope.id);
      if (scope) {
        if (!rejection && this.allowsPrivateReply(sender.device, scope)) {
          store.resendPrivateReply(sender.device, envelope.id);
          this.flushPrivateReplies();
        }
      // Older PR reads have no stored project/epoch scope. A successful legacy reply cannot authorize replay.
      } else if (known.result && (deletion || scratchOperation || operation.op === "thread_fork" ||
                   ![...this.deletionCommandScopes(operation)].some(id => store.deletionFenced(id))) &&
                 (!permissionOperation || !rejection) &&
                 (operation.op !== CODEX_RESET_CREDIT_DETAILS || !rejection || known.outcome.startsWith("rejected:")) &&
                 (!(scratchOperation || operation.op === CAPTURE_REF) || !rejection || known.outcome.startsWith("rejected:")) &&
                 (!(isPrReadOperation(operation.op) || isGitHubPreviewOp(operation.op)) || known.outcome !== "accepted:applied") &&
                 (!known.resultQueued || FORK_CLIENT_OPS.has(operation.op) || operation.op === "send" || operation.op === "task_send" || operation.op === "limit_resume" || operation.op === "session_restart" || operation.op === "thread_runtime_switch" || operation.op === "thread_continue_import" || operation.op === "artifact_reply" || operation.op === "artifact_delete" ||
                   operation.op === "machine_direct_set" || operation.op === TERMINAL_POLICY_SET || operation.op === RUNTIME_BILLING_SET || operation.op === RUNTIME_UPDATE_CHECKS_SET || operation.op === CODEX_RESET_CREDIT_DETAILS || operation.op === "runtime_refresh" || operation.op === "quota_refresh" || operation.op === "usage_history_import" || MACHINE_SETTINGS_NETWORK_OPS.has(operation.op) || WORKSPACE_CLIENT_OPS.has(signedBody.op) || TASK_POLICY_CLIENT_OPS.has(signedBody.op) || permissionOperation || scratchOperation ||
                   (operation.op === "thread_create" && typeof operation.thread === "string" && store.scratchRemoval(operation.thread)) ||
                    operation.op === PROJECT_REMOVE || operation.op === RECALL_GRANT || checkout || deletion || isGitHubPreviewOp(operation.op))) {
        this.sendMailbox(known.result);
      }
      ack();
      return;
    }

    let thread = pending?.thread ?? "";
    const op = operation.op;
    const previewKey = JSON.stringify([sender.device, envelope.id]);
    if (isGitHubPreviewOp(op) && this.activePreviews.has(previewKey)) return;
    let result: CommandDisposition;
    let payload: PrivateReply | undefined;
    let release: (() => void) | undefined;
    const persist = (progress: CommandProgress) => store.recordProgress(sender.device, envelope.id, digest, thread, progress, this.now());
    try {
      if (deletion) {
        const earlier = pending?.progress;
        if (earlier?.kind === "final") result = earlier.result;
        else if (earlier?.kind === "thread_delete") {
          this.resumeThreadDeletions();
          return;
        } else {
          if (rejection) throw new CommandError(rejection);
          const request = parseThreadDeleteCommand(signedBody);
          if (!this.canReconcileDeletion()) throw new CommandError("unsupported_op");
          thread = request.thread;
          this.deletions.admit(request, digest, {
            graph: () => this.deletionGraph(request.thread),
            inspect: id => this.inspectDeletion(id),
            recordRetirement: threads => {
              if (!this.subtasks.recordDeletionRetirement(threads)) throw new CommandError("busy");
            },
            reauthorize: () => {
              if (this.stopping || session !== this.session || !this.devicesSynced ||
                  !this.relay?.supportsThreadDelete) throw new CommandError("unavailable");
              if (!this.drained) throw new CommandError("busy");
              this.opts.identity.list.requireActive(this.deviceId, "machine");
              this.authorizeCommand(opened);
            },
          }, () => persist({ kind: "thread_delete" }));
          this.resumeThreadDeletions();
          return;
        }
      } else if (!scratchOperation && !rejection && operation.op !== "thread_fork" &&
                 [...this.deletionCommandScopes(operation)].some(id => store.deletionFenced(id))) {
        // A fork answers for a fenced destination or source itself (`thread_exists`, `closed`, or its saved answer).
        throw new CommandError("busy");
      } else if (scratchOperation && rejection) {
        throw new CommandError(rejection);
      } else if (checkout) {
        if (rejection && pending?.progress.kind !== "pr_checkout") throw new CommandError(rejection);
        const request = parsePrCheckoutRequest(operation);
        thread = request.thread;
        const project = this.retirement && this.reads.ownedProject(thread)?.id;
        using reservation = project ? this.retirement?.reserve(project, "preview") : undefined;
        let binding = pending?.progress.kind === "pr_checkout" ? pending.progress.binding : undefined;
        const resolve = () => {
          const current = this.checkoutBinding(thread, request.repo);
          binding ??= current;
          return current;
        };
        const admit = {
          resolve,
          preflight: async () => {
            const info = store.thread(thread);
            // Preserve the signed project's existing rejection path for an unknown thread.
            if (info?.project && !store.isImportedThread(thread)) await this.verifyRuntimeFolder(info);
          },
          reauthorize: () => {
            if (rejection) throw new CommandError(rejection);
            if (this.stopping || session !== this.session) throw new CommandError("unavailable");
            this.authorizeCommand(opened);
          },
          lock: (root: string) => this.workspaces.lockCheckout(root),
          idle: (root: string) => this.requireCheckoutIdle(thread, root),
          hold: (unlock: () => void) => { release = () => { unlock(); this.dispatchAll(); }; },
          persist: (progress: CommandProgress) => store.durable(() => persist(progress)),
        };
        const earlier = pending?.progress;
        try {
          result = earlier?.kind === "final" ? earlier.result
            : earlier?.kind === "pr_checkout" ? await this.prCheckout.recover(request, earlier, admit)
            : await this.prCheckout.checkout(request, receivedAt, admit);
        } catch (error) {
          if (!(error instanceof CheckoutConfigRefusal)) throw error;
          // A config refusal that escapes checkout comes from a check before Git could switch.
          result = { outcome: "rejected", reason: "unavailable",
            ...(request.refusalDetails === true && { detail: error.detail }) };
        }
        if (result.outcome === "accepted" && binding) {
          payload = { scope: { kind: "pr_checkout", thread, repo: request.repo, binding }, frames: [], expiresAt: this.now() };
        }
      } else if (pending && pending.progress.kind !== "thread_create") {
        if (pending.progress.kind === "scratch_remove" && this.scratchManagement?.running(thread, envelope)) return;
        if (pending.progress.kind === "handoff" && pending.progress.limit) {
          await this.threads.get(thread)?.settleLimit();
        }
        const current = store.pendingCommand(sender.device, envelope.id)?.progress;
        result = this.recoverCommand(thread, current && current.kind !== "thread_create" ? current : pending.progress);
      } else if (op === PROJECT_REMOVE) {
        const retirement = this.retirement;
        if (rejection && !retirementDigest) throw new CommandError(rejection);
        if (!retirement) throw new CommandError("unsupported_op");
        if (!this.projectRetirementReady || (!this.inventory && !retirementDigest)) throw new CommandError("unavailable");
        if (session !== this.session) return;
        const removal = retirement.apply(opened);
        if (!removal) { ack(); return; }
        result = removal;
      } else if (scratchOperation) {
        const command = parseScratchCommand(operation);
        const management = this.scratchManagement;
        if (!management || (!management.supported &&
            (command.op !== "scratch_remove" || !store.isScratchThread(command.thread)))) throw new CommandError("unsupported_op");
        if (command.op === "scratch_list") {
          result = { outcome: "accepted", disposition: "applied", scratchDirectories: management.list() };
        } else {
          thread = command.thread;
          result = await management.remove(thread, command.expiresAt, envelope, () => {
            if (session !== this.session || this.stopping || !this.identityReady) throw new CommandError("unavailable");
            this.authorizeCommand(opened);
          }, persist);
        }
      } else if (op === TERMINAL_POLICY_SET) {
        if (rejection) throw new CommandError(rejection);
        const preferences = this.terminalPreferences;
        if (!preferences) throw new CommandError("unsupported_op");
        const command = parseTerminalPolicySet(signedBody);
        const applied = { outcome: "accepted", disposition: "applied" } as const;
        const effectivelyDisabled = store.durable(() => {
          const now = this.now();
          if (command.expiresAt <= now) throw new CommandError("expired");
          if (command.expiresAt - now > MAX_TERMINAL_POLICY_TTL_MS) throw new CommandError("invalid");
          const local = this.opts.terminalAccess?.();
          if (!local) throw new CommandError("unavailable");
          preferences.set(command.mode, command.ifRevision);
          persist({ kind: "final", result: applied });
          return (local.localOverride ?? command.mode) === "disabled";
        });
        this.terminals?.recheck(effectivelyDisabled);
        result = applied;
        this.publishInventory();
      } else if (op === RUNTIME_BILLING_SET) {
        if (rejection) throw new CommandError(rejection);
        const command = parseRuntimeBillingSet(signedBody);
        const applied = { outcome: "accepted", disposition: "applied" } as const;
        let checkedState = false;
        try {
          store.durable(() => {
            const now = this.now();
            if (command.expiresAt <= now) throw new CommandError("expired");
            if (command.expiresAt - now > MAX_RUNTIME_BILLING_TTL_MS) throw new CommandError("invalid");
            if (!this.opts.openAdapter.runtimeBillingState) throw new CommandError("unsupported_op");
            checkedState = true;
            this.billingPreferences.set(command.runtime, command.mode, command.ifRevision);
            persist({ kind: "final", result: applied });
          });
        } finally {
          // A rejected change can reveal that the previous availability is stale.
          if (checkedState) this.publishInventory();
        }
        result = applied;
      } else if (op === RUNTIME_UPDATE_CHECKS_SET) {
        if (rejection) throw new CommandError(rejection);
        const updates = this.runtimeUpdates;
        if (!updates) throw new CommandError("unsupported_op");
        const command = parseRuntimeUpdateChecksSet(signedBody);
        const applied = { outcome: "accepted", disposition: "applied" } as const;
        const changed = store.durable(() => {
          const now = this.now();
          if (command.expiresAt <= now) throw new CommandError("expired");
          if (command.expiresAt - now > MAX_RUNTIME_UPDATE_CHECKS_TTL_MS) throw new CommandError("invalid");
          const changed = updates.set(command.enabled, command.ifRevision);
          persist({ kind: "final", result: applied });
          return changed;
        });
        if (changed) updates.applied();
        result = applied;
        this.publishInventory();
      } else if (op === CODEX_RESET_CREDIT_DETAILS) {
        if (rejection) throw new CommandError(rejection);
        result = await this.readCodexResetCredits(opened, session);
      } else if (op === "usage_history_import") {
        if (rejection) throw new CommandError(rejection);
        this.authorizeCommand(opened);
        const { expiresAt } = signedBody;
        if (Object.keys(signedBody).some(key => key !== "op" && key !== "ckpt" && key !== "expiresAt") ||
            typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt > this.now() + 60_000) {
          throw new CommandError("invalid");
        }
        if (expiresAt <= this.now()) throw new CommandError("expired");
        if (!this.inventory?.startUsageImport(this.runtimePrefs.snapshot().disabled, () => this.publishInventory(true))) {
          throw new CommandError("unavailable");
        }
        result = { outcome: "accepted", disposition: "applied" };
      } else if (op === "quota_refresh" || op === "runtime_refresh") {
        if (rejection) throw new CommandError(rejection);
        const refreshKey = JSON.stringify([sender.device, envelope.id]);
        if (this.activeRefreshes.has(refreshKey)) return;
        if (this.activeRefreshes.size >= 4) throw new CommandError("busy");
        // Run quota probes off the serial command chain so a slow probe never stalls approvals or interrupts.
        const task = this.finishRefreshCommand(opened, digest, session, ack, persist, refreshKey);
        this.activeRefreshes.set(refreshKey, task);
        if (detachQuota) {
          void task;
          return;
        }
        await task;
        return;
      } else {
        if (rejection) throw new CommandError(rejection);
        if (op === "permission_rule_edit" && sender.role === "client" &&
            ((operation.scope === "project" && operation.project === null) ||
            ((operation.scope === "project" || operation.scope === "session") &&
             typeof operation.thread === "string" && this.ownsScratch(operation.thread)))) {
          throw new CommandError("scope_not_offered");
        }
        if (!isGitHubPreviewOp(op) && op !== "task_retry" && op !== "task_handoff_preview" && typeof operation.thread === "string" &&
            store.isNativeChildThread(operation.thread)) {
          thread = operation.thread;
          throw new CommandError("read_only_thread");
        }
        if (op !== "thread_runtime_switch" && op !== "thread_continue_import" && op !== RECALL_GRANT && !isGitHubPreviewOp(op) && op !== "task_retry" &&
            op !== "task_handoff_preview" &&
            typeof operation.thread === "string" && store.isImportedThread(operation.thread)) {
          thread = operation.thread;
          throw new CommandError(
            (op === "permission_mode_set" || op === "artifact_reply" || op === "artifact_delete" || store.isNativeImportedThread(thread))
              ? "read_only_thread"
              : "not_found",
          );
        }
        if (op === RECALL_GRANT) {
          const grant = parseRecallGrant(operation);
          thread = grant.thread;
          if (store.isImportedThread(thread)) throw new CommandError("read_only_thread");
          if (thread === this.subtasks.journal.incomingThread()) throw new CommandError("read_only_thread");
          if (!store.thread(thread)) {
            const author = store.lastEnvelope(thread)?.author;
            throw new CommandError(author && author !== this.deviceId ? "not_target" : "unknown_thread");
          }
          const runtime = this.threads.get(thread);
          if (!runtime || !this.recovered.has(thread)) throw new CommandError("runtime_unavailable");
          if (!this.opts.identity.canWriteThread(thread)) throw new CommandError("denied");
          const applied = { outcome: "accepted", disposition: "applied", thread } as const;
          runtime.grantRecall(grant, envelope, () => persist({ kind: "final", result: applied }));
          result = applied;
        } else if (op === "machine_usage_source_add") {
          if (!this.inventory || sender.role !== "client" || (typeof operation.expiresAt !== "number" || !Number.isSafeInteger(operation.expiresAt))) throw new CommandError("invalid");
          checkMachineSettingsDeadline(operation.expiresAt, this.now());
          const applied = { outcome: "accepted", disposition: "applied" } as const;
          await this.httpUsage.add(envelope.id, operation, () => persist({ kind: "final", result: applied }));
          result = applied;
          this.publishInventory();
          void this.httpUsage.refresh(this.now(), this.runtimePrefs.snapshot().disabled).then(() => this.publishInventory())
            .catch(() => this.log("usage source refresh failed"));
        } else if (MACHINE_SETTINGS_NETWORK_OPS.has(op)) {
          const command = parseMachineSettingsCommand(operation, { profiles: this.subtasks.journal.profiles });
          if (!this.inventory || command.op === "machine_remove") throw new CommandError("unsupported_op");
          const applied = { outcome: "accepted", disposition: "applied" } as const;
          if (command.op === "machine_usage_source_remove") {
            if (sender.role !== "client") throw new CommandError("not_client");
            checkMachineSettingsDeadline(command.expiresAt, this.now());
            this.httpUsage.remove(command.sourceId, () => persist({ kind: "final", result: applied }));
            result = applied;
            this.resumeUsageCleanup();
          } else if (command.op === "machine_usage_source_refresh") {
            if (sender.role !== "client") throw new CommandError("not_client");
            checkMachineSettingsDeadline(command.expiresAt, this.now());
            const disabled = this.runtimePrefs.snapshot().disabled;
            result = store.atomic(() => {
              this.httpUsage.requestRefresh(command.sourceId, disabled);
              persist({ kind: "final", result: applied });
              return applied;
            });
            // Network I/O must not block later approvals or interrupts on the serial command chain.
            void this.httpUsage.refresh(this.now(), disabled, command.sourceId).then(() => this.publishInventory())
              .catch(() => this.log("usage source refresh failed"));
          } else result = store.atomic(() => {
            checkMachineSettingsDeadline(command.expiresAt, this.now());
            if (command.op === "machine_status_get") {
              const inventorySeq = this.inventory?.confirmedInventory();
              if (!inventorySeq) throw new CommandError("unavailable");
              const status = { ...applied, machineStatus: { inventorySeq } };
              persist({ kind: "final", result: status });
              return status;
            }
            if (command.op === "machine_rename") this.machineLabel.rename(command.name, command.ifRevision);
            else if (command.op === "machine_runtime_set") {
              if (!RUNTIME_IDS.some(id => id === command.runtime)) throw new CommandError("invalid");
              this.runtimePrefs.set(command.runtime, command.enabled, command.ifRevision);
            } else if (command.op === "machine_task_policy_set") {
              this.subtasks.patchMachineTaskPolicy(command.patch, command.ifRevision);
            } else {
              // The legacy daemon cannot persist native usage consent. Never
              // acknowledge access it didn't grant or mutate the task policy.
              throw new CommandError("unsupported_setting");
            }
            persist({ kind: "final", result: applied });
            return applied;
          });
          if (command.op !== "machine_status_get") this.publishInventory();
        } else if (op === "machine_direct_set") {
          if (!this.privateDirect) throw new CommandError("unsupported_setting");
          const enabled = parseMachineDirectSet(signedBody);
          const applied = { outcome: "accepted", disposition: "applied" } as const;
          store.atomic(() => {
            store.log.db.run("INSERT OR REPLACE INTO bosun_private_direct (account, machine, enabled) VALUES (?, ?, ?)",
              [this.opts.identity.account, this.deviceId, Number(enabled)]);
            persist({ kind: "final", result: applied });
          });
          this.privateDirect.setEnabled(enabled);
          result = applied;
        } else if (mcpOperation) {
          if (op === "mcp_auth_start" || op === "mcp_auth_callback") {
            persist({ kind: "mcp_oauth" });
            result = await this.mcp.apply(operation, envelope);
          } else {
            result = store.atomic(() => {
              const disposition = this.mcp.apply(operation, envelope);
              if (disposition instanceof Promise) throw new CommandError("invalid");
              persist({ kind: "final", result: disposition });
              return disposition;
            });
          }
        } else if (op === "task_retry" || op === "task_handoff_preview") {
          // A malformed body is refused before any thread lookup.
          let command: ReturnType<typeof parseTaskClientCommand>;
          try { command = parseTaskClientCommand(operation); } catch { throw new CommandError("invalid"); }
          thread = command.thread;
          if (!store.thread(thread)) {
            const author = store.lastEnvelope(thread)?.author;
            throw new CommandError(author && author !== this.deviceId ? "not_target" : "unknown_thread");
          }
          if (!this.opts.identity.canWriteThread(thread)) throw new CommandError("not_target");
          if (store.isImportedThread(thread) || store.isNativeChildThread(thread)) throw new CommandError("read_only_thread");
          let rt = this.threads.get(thread);
          if (!rt || !this.taskWriterReady(thread)) throw new CommandError("busy");
          if (!this.taskTools) throw new CommandError("unsupported_op");
          // What was read for the command, off the transaction that applies it.
          const read = async (source: CarryFetch): Promise<CarryRead | null> => {
            const records = await this.readCarry(source);
            if (this.stopping || session !== this.session) return null;
            this.authorizeCommand(opened);
            rt = this.threads.get(thread);
            if (!rt || !this.taskWriterReady(thread)) throw new CommandError("busy");
            return records;
          };
          if (command.op === "task_handoff_preview") {
            if (!profilesEnforced()) throw new CommandError("unsupported_op");
            if (sender.role !== "client" || !this.opts.identity.list.isActive(sender.device)) throw new CommandError("not_client");
            const first = this.subtasks.handoffPreview(command);
            if ("reason" in first) throw new CommandError(first.reason);
            if (!("fetch" in first)) throw new CommandError("internal_error");
            const records = await read(first.fetch);
            if (!records) return;
            const built = this.subtasks.handoffPreview(command, records);
            if (!("handoff" in built)) throw new CommandError("reason" in built ? built.reason : "internal_error");
            result = { outcome: "accepted", disposition: "applied", handoff: built.handoff };
            // The excerpt goes only to the requester, and only while both threads are still readable (§5.5.1).
            payload = {
              scope: { kind: "handoff", thread, child: first.fetch.childThread, writer: first.fetch.writer },
              frames: [], expiresAt: this.now() + SEVEN_DAYS,
            };
          } else {
            let carried: CarryRead | undefined;
            if (command.op === "task_retry" && command.carry) {
              const source = this.subtasks.carryFetch(sender, command);
              if (source) {
                const records = await read(source);
                if (!records) return;
                carried = records;
              }
            }
            // One durable transaction: the journal savepoint, the result withdrawal and the command ledger.
            const applied = rt.writer.atomic(() => {
              const receipt = this.subtasks.receiveCommand(sender, envelope.id, signedBody, undefined, carried);
              if (receipt.kind === "drop") return null;
              const { op: _kind, replyTo: _replyTo, at: _at, ...disposition } = receipt.result;
              persist({ kind: "final", result: disposition });
              return disposition;
            }, true);
            if (!applied) {
              ack();
              return;
            }
            result = applied;
          }
        } else if (TASK_POLICY_CLIENT_OPS.has(op) || op === "task_spawn" || op === "task_cancel" || op === "task_reopen") {
          // Give-up (§8.1b) refuses a malformed body before any thread lookup, and needs a ready writer and the task service.
          const abandoning = op === "task_cancel" && isClientTaskCancellation(operation) && Object.hasOwn(operation, "abandon");
          if (abandoning) {
            try { parseTaskClientCommand(operation); } catch { throw new CommandError("invalid"); }
          }
          if (op === "task_reopen" || isClientTaskCancellation(operation)) {
            if (typeof operation.thread !== "string") throw new CommandError("invalid");
            thread = operation.thread;
            if (!store.thread(thread)) {
              const author = store.lastEnvelope(thread)?.author;
              throw new CommandError(author && author !== this.deviceId ? "not_target" : "unknown_thread");
            }
            if (!this.opts.identity.canWriteThread(thread)) throw new CommandError("not_target");
          }
          if (abandoning) {
            if (!this.taskWriterReady(thread)) throw new CommandError("busy");
            if (!this.taskTools) throw new CommandError("unsupported_op");
          }
          const applied = store.atomic(() => {
            const receipt = this.subtasks.receiveCommand(sender, envelope.id, signedBody);
            if (receipt.kind === "drop") return null;
            const { op: _kind, replyTo: _replyTo, at: _at, ...disposition } = receipt.result;
            persist({ kind: "final", result: disposition });
            return disposition;
          });
          if (!applied) {
            ack();
            return;
          }
          result = applied;
        } else if (op === "native_rule_revoke") {
          result = store.atomic(() => {
            const revoked = this.rememberedApprovals.revoke(envelope);
            if (revoked !== "applied") throw new CommandError(revoked === "unknown_rule" ? revoked : "denied");
            const applied = { outcome: "accepted", disposition: "applied" } as const;
            persist({ kind: "final", result: applied });
            return applied;
          });
        } else if (PERMISSION_CLIENT_OPS.has(op)) {
          const cmd = parsePermissionCommand(operation);
          if (cmd.op === "permission_mode_set") {
            thread = cmd.thread;
            const info = store.thread(thread);
            if (!info) throw new CommandError("unknown_thread");
            if (!this.opts.identity.canWriteThread(thread)) throw new CommandError("busy");
            using reservation = this.reserveRuntimeProject(info);
            if (!this.recovered.has(thread)) throw new CommandError("busy");
            result = await this.runtime(info).setPermissionMode(cmd.mode, {
              id: envelope.id, from: sender.device, to: this.deviceId, persist,
            }, () => this.authorizeCommand(opened));
          } else {
            result = store.atomic(() => {
              const permissions = (() => {
                if (cmd.op === "permission_rule_list") {
                  const exact = this.rememberedApprovals.listManaged(cmd.cursor);
                  if (exact.next) return exact;
                  const mcp = this.mcp.listManagedRules(cmd.cursor);
                  const patterned = this.approvalRules.listManaged(cmd.cursor);
                  if (exact.rules.length) return { rules: exact.rules, next: mcp.rules.length || patterned.rules.length ? exact.rules.at(-1)!.id : null };
                  if (mcp.rules.length) return { rules: mcp.rules, next: mcp.next ?? (patterned.rules.length ? mcp.rules.at(-1)!.id : null) };
                  return patterned;
                }
                if (cmd.op === "permission_rule_revoke" && cmd.rule.startsWith("exact_")) {
                  const revoked = this.rememberedApprovals.revoke(envelope);
                  if (revoked !== "applied") throw new CommandError(revoked === "invalid_authorization" ? "denied" : revoked);
                  return { revoked: cmd.rule };
                }
                const mutation = this.approvalRules.apply(envelope);
                if (mutation.status !== "applied") throw new CommandError({
                  invalid_authorization: "denied", invalid_target: "not_found", unsupported: "unsupported_setting",
                  unknown_rule: "unknown_rule", stale_rule: "stale_rule", too_large: "too_large",
                }[mutation.status]);
                return mutation.rule ? { rule: mutation.rule } : { revoked: mutation.revoked };
              })();
              const verified = readPermissionResult(permissions);
              if (!verified) throw new CommandError("invalid");
              const applied = { outcome: "accepted", disposition: "applied", permissions: verified } as const;
              persist({ kind: "final", result: applied });
              return applied;
            });
            if (cmd.op !== "permission_rule_list") this.approvalRulesChanged();
          }
        } else if (op === "project_workspaces") {
          const { project } = parseProjectWorkspacesCommand(operation);
          result = { outcome: "accepted", disposition: "applied", projectWorkspaces: await this.listWorkspaces(project) };
        } else if (WORKSPACE_CLIENT_OPS.has(op)) {
          const body = parseWorkspaceCommand(operation);
          if (body.op === "workspace_action" && "workspace" in body && this.ownsScratch(body.workspace)) {
            throw new CommandError("unknown_project");
          }
          const applied = { outcome: "accepted", disposition: "applied" } as const;
          await this.workspaces.command(body, () => persist({ kind: "final", result: applied }));
          result = applied;
        } else if (isFileOperation(op)) {
          const request = parseFileRequest(operation);
          if (!request) throw new CommandError("invalid");
          const project = this.retirement && this.reads.ownedProject(request.thread)?.id;
          using reservation = project ? this.retirement?.reserve(project, "file") : undefined;
          const directory = this.readRoot(request.thread);
          if (!directory) throw new CommandError("not_found");
          const root = directory.path;
          const scope: ReadScope = { kind: "file", thread: request.thread, epoch: request.epoch, root };
          const authorized = () => this.reads.allows(sender.device, scope);
          if (!authorized()) throw new CommandError("not_found");
          thread = request.thread;
          release = this.reserveFileRead(sender.device, fileSpoolBudget(op));
          persist({ kind: "file_read" });
          const { frames, blob, file } = await prepareFileResult(
            request, root, envelope, (id, body) => this.opts.identity.buildCommand(sender.device, id, body), authorized,
            directory.identity,
          );
          result = { outcome: "accepted", disposition: "applied", thread, blob, file };
          payload = { scope, frames, expiresAt: this.now() + FRAME_TTL_MS };
        } else if (op === CAPTURE_REF) {
          const request = parseTimelineCapture(operation);
          thread = request.thread;
          const writer = this.threads.get(thread)?.writer;
          const current = store.itemPosition(thread, request.item);
          if (!writer || this.stopping || thread === this.subtasks.journal.incomingThread() ||
              !this.reads.ownsCaptureThread(thread) || this.opts.identity.threadKeyEpoch(thread) !== request.epoch ||
              current?.epoch !== request.sourceEpoch || current.seq !== request.sourceSeq) {
            throw new RefError("not_found");
          }
          const applied = (item: string) => ({ outcome: "accepted", disposition: "applied", thread, item } as const);
          const commit = (ref: string) => persist({ kind: "final", result: applied(ref) });
          const { ref } = request.type === "terminal"
            ? appendTerminalReference(writer, this.reads, {
              item: request.item, epoch: request.sourceEpoch, seq: request.sourceSeq, range: request.range,
            }, this.deviceId, this.now(), commit)
            : appendMessageReference(writer, this.reads, request, this.deviceId, this.now(), commit);
          result = applied(ref);
        } else if (op === "read_ref") {
          let scope: ReadScope | undefined;
          let reservation: Disposable | undefined;
          try {
            const reference = await resolveReference(signedBody, sender, {
              me: this.opts.identity.machine,
              lookup: async (ref) => {
                const matches = this.reads.refRecords(ref, sender.device);
                const entry = matches.length === 1 ? matches[0] : undefined;
                if (!entry) return null;
                scope = { kind: "ref", thread: entry.thread, epoch: entry.epoch, ref };
                const project = entry.record.data.type === "file_range" && this.reads.ownedProject(entry.thread)?.id;
                const directory = project && this.retirement?.available(project, "liveReference") !== false
                  ? this.readRoot(entry.thread) : undefined;
                if (directory && project) reservation = this.retirement?.reserve(project, "liveReference");
                return { ...entry, ...(directory && { root: directory.path, identity: directory.identity }) };
              },
              canRead: async () => scope !== undefined && this.reads.allows(sender.device, scope),
            });
            if (!scope) throw new CommandError("not_found");
            result = { outcome: "accepted", disposition: "applied", reference };
            payload = { scope, frames: [], expiresAt: this.now() };
          } finally {
            reservation?.[Symbol.dispose]();
          }
        } else if (op === "task_send") {
          const client = sender.role === "client";
          const { task, attempt, origin, parentThread, thread: childThread, ...send } = operation;
          if (client && (origin !== "user" || send.delivery !== "queue" ||
              typeof task !== "string" || typeof attempt !== "string" || !attempt.startsWith(task + ".") ||
              typeof parentThread !== "string" || typeof childThread !== "string" ||
              typeof send.text !== "string" || Object.keys(send).length !== 3)) throw new CommandError("invalid");
          if (!client && (origin !== "agent" || parentThread !== undefined || childThread !== undefined ||
              (send.delivery !== "steer" && send.delivery !== "queue") ||
              (send.delivery === "queue" && send.expectedRun !== undefined) ||
              Object.keys(send).some(key => !["op", "text", "refs", "delivery", "expectedRun"].includes(key)))) {
            throw new CommandError("invalid");
          }
          const target = typeof attempt === "string" ? this.subtasks.journal.target(attempt) : null;
          if (!target || target.task !== task || !target.childThread || !target.parentThread ||
              (!client && target.parent !== sender.device)) throw new CommandError(client ? "stale_attempt" : "unknown_item");
          thread = target.childThread;
          if (client) {
            const header = store.item(thread, "itm_thread");
            const relation = header?.data.parent as { thread?: unknown; task?: unknown; attempt?: unknown } | undefined;
            if (childThread !== thread || parentThread !== target.parentThread || header?.kind !== "thread" ||
                header.status !== "completed" || relation?.thread !== parentThread || relation?.task !== task ||
                relation?.attempt !== attempt || !this.opts.identity.canWriteThread(thread)) throw new CommandError("stale_attempt");
          }
          if (target.cancellingAt !== undefined || target.state === "cancelled" ||
              (client && this.subtasks.journal.tombstoned(target.parent, target.attempt, this.now()))) throw new CommandError("cancelled");
          if (client && this.subtasks.journal.parent(target.attempt)?.current === false) throw new CommandError("stale_attempt");
          const runtime = this.threads.get(thread);
          if (send.delivery === "steer" && target.state === "paused") throw new CommandError("limited");
          if (!runtime) throw new CommandError(send.delivery === "steer" ? "stale_run" : "runtime_unavailable");
          if (send.delivery === "steer" && (!target.runtimeGen || runtime.currentAdapter?.runtimeGen !== target.runtimeGen)) {
            throw new CommandError("stale_run");
          }
          if (this.workspaces.blocked(thread) || target.outcome?.destroyed === true || target.outcome?.followupsClosed === true)
            throw new CommandError("closed");
          const references = client ? [] : parseTaskReferences(send.refs ?? [], target.parentThread, sender.device);
          const cmd = parseCommandBody({ ...send, refs: references.map(({ ref }) => ({ ref })), op: "send", thread });
          if (cmd.op !== "send") throw new CommandError("invalid");
          if (cmd.delivery === "steer" && (target.state !== "running" || cmd.expectedRun !== target.run ||
              runtime.activeRun !== target.run)) throw new CommandError("stale_run");
          if (cmd.delivery === "queue" && !["running", "waiting_input", "waiting_approval", "paused", "done"].includes(target.state)) {
            throw new CommandError("closed");
          }
          if (this.runtimePrefs.snapshot().disabled.includes(runtime.info.runtime)) throw new CommandError("runtime_unavailable");
          const project = runtime.info.project;
          using reservation = project ? this.retirement?.reserve(project, "runtime") : undefined;
          result = await runtime.applyTaskSend(cmd, { id: envelope.id, from: sender.device, to: this.deviceId,
            persist: progress => store.atomic(() => {
              if (progress.kind === "final" && progress.result.outcome === "accepted") {
                this.subtasks.journal.saveReferences(target.attempt, references);
              }
              // The native message can become authoritative before its command settles.
              persist(progress.kind === "handoff" && references.some(({ record }) => record)
                ? { ...progress, taskReferences: { attempt: target.attempt, entries: references } } : progress);
            }),
          }, {
            parent: target.parentThread,
            origin: client ? "user" : "agent",
            followUp: target.state !== "done",
            ...(client || (target.state === "done" && target.orchestrationVersion === 1) ? { attemptFence: target.attempt } : {}),
          });
          this.wakeTasks();
        } else if (op === "task_ack") {
          result = { outcome: "accepted", disposition: "applied" };
          store.atomic(() => {
            const attempt = typeof operation.attempt === "string" ? this.subtasks?.journal.parent(operation.attempt) : null;
            if (!attempt || this.subtasks?.observeAck(sender, this.taskAck(operation, attempt))) {
              this.taskGrants.acknowledge(sender.device, operation);
            }
            persist({ kind: "final", result });
          });
          this.wakeTasks();
        } else if (op === "task_peer_send") {
          if (sender.role !== "machine") throw new CommandError("denied");
          const { task, attempt, to, message } = operation;
          if (Object.keys(operation).some(key => !["op", "task", "attempt", "to", "message"].includes(key)) ||
              typeof task !== "string" || typeof attempt !== "string" || typeof to !== "string" || typeof message !== "string") {
            throw new CommandError("invalid");
          }
          if (redactHistoryText(message) !== message) throw new CommandError("denied");
          const fromRow = this.subtasks.journal.parent(attempt);
          if (!fromRow || fromRow.task !== task || fromRow.target !== sender.device) {
            throw new CommandError("denied");
          }
          result = store.atomic(() => {
            try {
              const toRow = this.subtasks.parent(to);
              const hasWaiter = toRow ? (this.taskTools?.hasPeerWaiter(toRow.attempt) ?? false) : false;
              const sent = this.subtasks.sendPeerMessage(
                { task: fromRow.task, attempt: fromRow.attempt },
                to,
                message,
                { hasWaiter },
              );
              const applied: CommandDisposition = {
                outcome: "accepted",
                disposition: sent.status === "woken" ? "dispatched" : "queued",
                item: sent.message.id,
                run: sent.target.attempt,
              };
              persist({ kind: "final", result: applied });
              return applied;
            } catch (error) {
              if (error instanceof ProtocolError && error.code === "peer_denied") {
                const denied: CommandDisposition = { outcome: "rejected", reason: "denied", item: "peer_denied" };
                persist({ kind: "final", result: denied });
                return denied;
              }
              throw error;
            }
          });
          this.wakeTasks();
        } else {
          if (sender.role !== "client") throw new CommandError("not_client");
          if (op === "project_folders" || op === "project_folder_add") {
            if (!this.projectFolders || !this.projectRetirementReady) throw new CommandError("unsupported_op");
            const reply = await this.projectFolders.run(operation, sender.device, session, () => {
              if (session !== this.session || this.stopping || !this.identityReady || !this.relayConnected ||
                  this.opts.enrollmentFenced) throw new CommandError("unavailable");
              this.authorizeCommand(opened);
            });
            if ("id" in reply) {
              result = { outcome: "accepted", disposition: "applied", project: reply.id };
              persist({ kind: "final", result });
              if (!reply.duplicate) this.publishInventory();
            } else {
              result = { outcome: "accepted", disposition: "applied", projectFolders: reply };
            }
          } else if (op === "project_add") {
            if (typeof operation.candidate !== "string" || !/^cand_[a-z2-7]{26}$/.test(operation.candidate) ||
                Object.keys(operation).some(field => field !== "op" && field !== "candidate" && field !== "ckpt")) {
              throw new CommandError("invalid");
            }
            const candidate = operation.candidate;
            const path = this.inventory?.resolveProjectCandidate(candidate);
            if (!path) throw new CommandError("unknown_candidate");
            const project = await this.opts.projects.addCandidate?.(path, () => {
              if (session !== this.session || this.stopping || !this.identityReady) throw new CommandError("unavailable");
              this.authorizeCommand(opened);
              if (this.inventory?.resolveProjectCandidate(candidate) !== path) throw new CommandError("unknown_candidate");
            });
            if (!project) throw new CommandError("not_readable");
            result = project.duplicate
              ? { outcome: "rejected", reason: "duplicate", project: project.id }
              : { outcome: "accepted", disposition: "applied", project: project.id };
            persist({ kind: "final", result });
            if (!project.duplicate) this.publishInventory();
          } else if (SECRET_OPS.has(op)) {
            if (typeof operation.thread === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(operation.thread)) {
              thread = operation.thread;
            }
            result = await this.applySecret({ ...operation, op }, { id: envelope.id, from: sender.device, to: this.deviceId, persist });
          } else if (isGitHubPreviewOp(op)) {
            const request = parseGitHubPreviewRequest(operation);
            if (request.expiresAt <= this.now()) throw new PreviewError("expired");
            if (this.ownsScratch(request.thread)) throw new PreviewError("unknown_project");
            const project = this.githubPreviewProject(sender.device, request.thread, request);
            if (!project) throw new PreviewError("not_found");
            using reservation = this.retirement?.reserve(project.project, "preview");
            const authorized = () => this.githubPreviewProjectMatches(sender.device, project, request);
            this.activePreviews.add(previewKey);
            release = () => this.activePreviews.delete(previewKey);
            persist({ kind: "github_preview" });
            const { data, scope } = await this.githubPreviews.read(sender.device, project, request, receivedAt, authorized);
            result = { outcome: "accepted", disposition: "applied", thread: request.thread, githubPreview: data };
            payload = { scope, frames: [], expiresAt: request.expiresAt };
          } else if (isPrReadOperation(op)) {
            const request = parsePrRead(operation);
            if (this.ownsScratch(request.thread)) throw new CommandError("unknown_project");
            const project = this.retirement && this.reads.ownedProject(request.thread)?.id;
            using reservation = project ? this.retirement?.reserve(project, "preview") : undefined;
            const directory = this.readRoot(request.thread);
            const root = directory?.path;
            const epoch = this.opts.identity.threadKeyEpoch(request.thread);
            if (!root || epoch === undefined) throw new CommandError("not_found");
            const scope: ReadScope = { kind: "pr", thread: request.thread, epoch, root };
            const authorized = () => this.reads.allows(sender.device, scope) &&
              Bun.deepEquals(this.readRoot(request.thread), directory);
            if (!authorized()) throw new CommandError("not_found");
            thread = request.thread;
            persist({ kind: "pr_read" });
            const pr = await readPr(this.prs, request, authorized);
            result = { outcome: "accepted", disposition: "applied", thread, pr };
            payload = { scope, frames: [], expiresAt: this.now() };
          } else if (PR_MERGE_OPERATIONS.has(op)) {
            if (typeof operation.thread !== "string") throw new CommandError("invalid");
            thread = operation.thread;
            result = await this.applyPrMerge(op, thread, operation, raw, sender.device, persist);
          } else if (op === "approve" && typeof operation.thread === "string" &&
                     this.recovered.has(operation.thread) && this.opts.identity.canWriteThread(operation.thread) && this.threads.get(operation.thread) &&
                     this.threads.get(operation.thread)?.resolveMcpApproval(operation, envelope, item => {
                       thread = operation.thread as string;
                       persist({ kind: "final", result: { outcome: "accepted", disposition: "applied", item } });
                     })) {
            const committed = store.pendingCommand(sender.device, envelope.id)?.progress;
            if (committed?.kind !== "final") throw new CommandError("internal_error");
            result = committed.result;
            this.publishInventory();
          } else {
            if (!CLIENT_OPS.has(op) && !(threadForkEnabled() && FORK_CLIENT_OPS.has(op))) throw new CommandError("unsupported_op");
            const body = parseCommandBody(operation);
            if (body.op === "limit_resume" && body.now && !this.drained) {
              // Leave the signed request unacknowledged until the current mailbox reaches its barrier.
              this.manualContinues.push(raw);
              return;
            }
            thread = body.thread;
            if (body.op === "thread_create") {
              if (!await this.createThread(body, persist, session)) return;
              // The prepare completion owns the reply and ACK, including on a recovery pass.
              if (store.ledger(sender.device, envelope.id)) return;
              result = THREAD_CREATED;
            } else if (body.op === "thread_continue_import") {
              if (!await this.continueImport(body, persist, session)) return;
              if (store.ledger(sender.device, envelope.id)) return;
              result = IMPORT_CONTINUED;
            } else if (body.op === "thread_fork") {
              if (!await this.forkThread(body, persist, session)) return;
              if (store.ledger(sender.device, envelope.id)) return;
              result = THREAD_CREATED;
            } else {
              result = await this.apply(body, { id: envelope.id, from: sender.device, to: this.deviceId, authorization: envelope, persist,
                reauthorize: () => this.authorizeCommand(opened) });
            }
          }
        }
      }
    } catch (error) {
      if (op === PROJECT_REMOVE && error instanceof ProtocolError && error.code === "list_behind") return;
      const progress = store.pendingCommand(sender.device, envelope.id)?.progress;
      if (scratchOperation && rejection) {
        result = { outcome: "rejected", reason: resultReason(rejection) };
      } else if (checkout) {
        const reason = error instanceof CommandError || error instanceof ProtocolError ? resultReason(error.code) : "unavailable";
        result = progress?.kind === "pr_checkout" && progress.phase === "switching"
          ? { outcome: "indeterminate", reason: "delivery_unknown", thread }
          : { outcome: "rejected", reason };
      } else if (progress?.kind === "thread_create") {
        if (!(error instanceof CommandError)) {
          this.log(`thread creation paused id=${logId} error=${errorName(error)}`);
          this.schedulePreparedRetry(session);
          return;
        }
        result = { outcome: "rejected", reason: resultReason(error.code) };
      } else if (error instanceof PreviewError) {
        result = { outcome: "rejected", reason: error.code, ...(error.retryAt !== undefined && { retryAt: error.retryAt }) };
      } else if (progress && progress.kind !== "github_preview" && progress.kind !== "file_read" && progress.kind !== "pr_read" && progress.kind !== "pr_merge" && progress.kind !== "mcp_oauth") {
        result = this.recoverCommand(thread, progress);
      } else if (error instanceof ProjectFileError || error instanceof RefError) {
        result = { outcome: "rejected", reason: resultReason(error instanceof RefError && error.code === "denied" ? "not_found" : error.code) };
      } else if (error instanceof CommandError || error instanceof ProtocolError) {
        // The shared result parser registers these #417 reasons in the runtime-switch lane.
        const reason = op === RECALL_GRANT && (error.code === "stale_runtime" || error.code === "read_only_thread")
          ? error.code as ResultReason : resultReason(error.code);
        result = { outcome: "rejected", reason };
      } else {
        this.log(`command failed id=${logId} error=${errorName(error)}`);
        result = progress ? this.recoverCommand(thread, progress) : { outcome: "rejected", reason: "internal_error" };
      }
    }
    try {
      if (!this.opts.identity.list.isActive(sender.device)) {
        store.recordCommand({
          sender: sender.device, id: envelope.id, digest, outcome: "dropped", resultId: null, result: null,
        }, this.now());
        ack();
        return;
      }
      if (payload && !this.allowsPrivateReply(sender.device, payload.scope)) {
        const scope = payload.scope;
        const now = this.now();
        const reason = scope.kind === "github_preview" && now >= scope.expiresAt ? "expired"
          : scope.kind === "github_preview" && now >= scope.until ? "unavailable" : "not_found";
        payload = undefined;
        result = { outcome: "rejected", reason };
      }
      if (!payload && !result.mcpAuth && op !== CODEX_RESET_CREDIT_DETAILS) {
        const progress = op === "task_send" && result.outcome === "accepted" && !rejection
          ? store.pendingCommand(sender.device, envelope.id)?.progress : undefined;
        const staged = progress?.kind === "handoff" || progress?.kind === "final" ? progress.taskReferences : undefined;
        if (staged) {
          store.atomic(() => {
            this.subtasks.journal.saveReferences(staged.attempt, staged.entries);
            persist({ kind: "final", result });
          });
        } else if (op === PROJECT_REMOVE) {
          if (result.outcome === "indeterminate") this.retirement?.recordIndeterminate(sender.device, envelope.id, digest);
          store.durable(() => persist({ kind: "final", result }));
        } else {
          persist({ kind: "final", result });
        }
      }
      const resultThread = isGitHubPreviewOp(op) || checkout || (deletion && result.outcome === "rejected") ? "" : thread;
      if (this.finishCommand(envelope.id, sender, digest, op, resultThread, result, payload)) ack();
      if (op === PROJECT_REMOVE && this.retirement) this.publishInventory();
      if (TASK_POLICY_CLIENT_OPS.has(op) || op === "task_spawn" || op === "task_cancel" || op === "task_reopen" || op === "task_retry") {
        this.flushTaskAdmission();
      }
      if (result.outcome === "accepted" && (TASK_POLICY_CLIENT_OPS.has(op) || mcpOperation)) this.publishInventory();
    } finally {
      release?.();
    }
  }

  private authorizeCommand(opened: OpenedCommand): void {
    const { op, ckpt } = opened.body;
    if (profilesEnforced() && op === "thread_create" && Object.hasOwn(opened.body, "profile")) {
      this.opts.identity.list.approver(opened.sender.device);
    }
    try {
      this.opts.identity.authorizeCommand(opened);
    } finally {
      if (op === PR_CHECKOUT) this.opts.identity.persist();
    }
    const pr = isPrReadOperation(op) || isGitHubPreviewOp(op) || PR_MERGE_OPERATIONS.has(op);
    if ((isFileOperation(op) || pr) && opened.sender.role !== "client") throw new CommandError("not_client");
    const machineTask = op === "task_ack" || op === "task_spawn" || op === "task_peer_send" || op === "task_cancel" && !isClientTaskCancellation(opened.body);
    if (machineTask && opened.sender.role !== "machine") throw new CommandError("invalid");
    if (op === RECALL_GRANT) this.opts.identity.list.approver(opened.sender.device);
    if (op === RECALL_GRANT || op === "read_ref" || isFileOperation(op) || pr || op === "task_ack" || op === "task_peer_send" || op === "command_result" || op === "task_cancel") {
      try {
        this.opts.identity.list.acceptCheckpoint(ckpt);
      } finally {
        this.opts.identity.persist();
      }
    }
  }

  private async readCodexResetCredits(opened: OpenedCommand, session: number): Promise<CommandDisposition> {
    const at = this.now();
    const request = parseCodexResetCreditDetailsCommand(opened.body, at);
    const inventory = this.inventory;
    if (!inventory?.supportsRuntimeQuota()) throw new CommandError("unsupported_op");
    const before = inventory.codexQuotaBinding();
    if (!before || before.account !== request.account || this.stopping || !this.identityReady || session !== this.session) {
      throw new CommandError("unavailable");
    }
    if (this.codexDetailInFlight) throw new CommandError("busy");
    // Retain only the admission clock across restarts. The detail result is stored as a sealed mailbox reply.
    const db = this.opts.store.log.db;
    db.run("CREATE TABLE IF NOT EXISTS bosun_codex_detail_admission (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), started INTEGER NOT NULL)");
    const started = db.query(`INSERT INTO bosun_codex_detail_admission VALUES (1, ?)
      ON CONFLICT(singleton) DO UPDATE SET started = excluded.started WHERE started <= ?`).run(at, at - 15_000);
    if (!started.changes) throw new CommandError("busy");
    this.codexDetailInFlight = true;
    try {
      const native = await inventory.readCodexResetCreditDetails(before.localAccount).catch(() => null);
      const after = inventory.codexQuotaBinding();
      if (!native || native.account !== before.localAccount || !after || !Bun.deepEquals(before, after) ||
          this.stopping || !this.identityReady || session !== this.session) throw new CommandError("unavailable");
      this.authorizeCommand(opened);
      if (this.now() >= request.expiresAt) throw new CommandError("expired");
      const details = readCodexResetCreditDetails({ ...native, account: request.account });
      if (!details) throw new CommandError("unavailable");
      return { outcome: "accepted", disposition: "applied", codexResetCredits: details };
    } finally {
      this.codexDetailInFlight = false;
    }
  }

  private async finishRefreshCommand(
    opened: OpenedCommand,
    digest: string,
    session: number,
    ack: () => unknown,
    persist: (progress: CommandProgress) => void,
    refreshKey: string,
  ): Promise<void> {
    const { sender, envelope } = opened;
    const logId = isBoundedLogId(envelope.id) ? envelope.id : "unknown";
    try {
      let result: CommandDisposition;
      try {
        if (opened.body.op === "runtime_refresh") {
          this.authorizeCommand(opened);
          if (Object.keys(opened.body).some(key => key !== "op" && key !== "ckpt")) throw new CommandError("invalid");
          if (!this.inventory) throw new CommandError("unavailable");
          await this.inventory.refresh();
          if (session === this.session) this.publishRuntimeScan(true);
          result = { outcome: "accepted", disposition: "applied" };
        } else {
          result = await this.handleQuotaRefreshCommand(opened, session);
        }
      } catch (error) {
        if (error instanceof CommandError || error instanceof ProtocolError) {
          result = { outcome: "rejected", reason: resultReason(error.code) };
        } else {
          this.log(`command failed id=${logId} error=${errorName(error)}`);
          result = { outcome: "rejected", reason: "internal_error" };
        }
      }
      if (this.stopping || session !== this.session) return;
      if (!this.opts.identity.list.isActive(sender.device)) {
        this.opts.store.recordCommand({
          sender: sender.device, id: envelope.id, digest, outcome: "dropped", resultId: null, result: null,
        }, this.now());
        ack();
        return;
      }
      try {
        this.authorizeCommand(opened);
      } catch (error) {
        const code = error instanceof ProtocolError || error instanceof CommandError ? error.code : "internal_error";
        result = { outcome: "rejected", reason: resultReason(code) };
      }
      persist({ kind: "final", result });
      if (this.finishCommand(envelope.id, sender, digest, opened.body.op, "", result)) ack();
    } finally {
      this.activeRefreshes.delete(refreshKey);
    }
  }

  private async handleQuotaRefreshCommand(opened: OpenedCommand, session: number): Promise<CommandDisposition> {
    this.authorizeCommand(opened);
    const inventory = this.inventory;
    const connected = () => !this.stopping && session === this.session && this.devicesSynced && this.relayConnected;
    if (!inventory || !connected()) throw new CommandError("unavailable");
    const summary = await inventory.refreshQuota(connected, { manual: true });
    this.scheduleQuotaRetry();
    if (summary.refreshed) {
      if (connected()) this.publishInventory(true, true);
      return { outcome: "accepted", disposition: "applied" };
    }
    if (summary.rateLimited) throw new CommandError("rate_limited");
    if (summary.cooldown || summary.inFlight) throw new CommandError("busy");
    if (!summary.attempted) return { outcome: "accepted", disposition: "applied" };
    throw new CommandError("unavailable");
  }

  private async applyPrMerge(
    op: string, thread: string, operation: Record<string, unknown>, raw: RelayMessage, sender: string,
    persist: (progress: CommandProgress) => void,
  ): Promise<CommandDisposition> {
    if (op !== "pr.merge" && Object.keys(operation).length !== 2) throw new CommandError("invalid");
    if (op === "pr.merge" && Object.keys(operation).length !== 7) throw new CommandError("invalid");
    if (!this.reads.ownsThread(thread)) throw new CommandError("not_found");
    if (this.ownsScratch(thread)) throw new CommandError("unknown_project");
    const project = this.retirement && this.reads.ownedProject(thread)?.id;
    using reservation = project ? this.retirement?.reserve(project, "preview") : undefined;
    const watcher = await this.prs.forCommand(thread);
    this.opts.identity.list.requireActive(sender, "client");
    this.opts.identity.list.requireOpen();
    if (!watcher) throw new CommandError("not_found");
    if (op === "pr.merge") {
      persist({ kind: "pr_merge" });
      const merge = await watcher.merge(raw, () => this.prs.stillCurrent(thread, watcher));
      this.prs.wake();
      if (merge.status === "indeterminate") return { outcome: "indeterminate", reason: "delivery_unknown" };
      if (merge.status !== "merged") return { outcome: "rejected", reason: merge.status };
      return { outcome: "accepted", disposition: "applied", pr: merge };
    }
    const target = watcher.mergeTarget();
    if (!target) throw new CommandError("not_found");
    return { outcome: "accepted", disposition: "applied", pr: target };
  }

  private taskAck(operation: Record<string, unknown>, binding: ParentAttempt): TaskAck {
    const { op: _op, task, attempt, state, reason, run, result, failure, pending, limit,
      resultFormat: _resultFormat, resultOverflow: _resultOverflow, startFailure: _startFailure,
      destroyed: _destroyed, followupsClosed: _followupsClosed, ...extra } = operation;
    const modern = parseTaskAckOrchestration(operation, {
      ...(binding.orchestrationVersion && { orchestrationVersion: binding.orchestrationVersion }),
      ...(binding.structured !== undefined && { structured: binding.structured }),
    });
    if (Object.keys(extra).length || typeof task !== "string" || typeof attempt !== "string" ||
        typeof state !== "string" || (run !== undefined && (typeof run !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(run) ||
          !["running", "waiting_input", "waiting_approval"].includes(state))) || (reason !== undefined && (typeof reason !== "string" || reason.length > 128)) ||
        (result !== undefined && modern.resultFormat !== "json" && (typeof result !== "string" || state !== "done")) ||
        (failure !== undefined && state !== "failed")) throw new CommandError("invalid");
    if (pending !== undefined) {
      const key = state === "waiting_input" ? "question" : state === "waiting_approval" ? "approval" : null;
      if (key === null || !pending || typeof pending !== "object" || Array.isArray(pending) ||
          Object.keys(pending).length !== 1 || !(key in pending) ||
          typeof (pending as Record<string, unknown>)[key] !== "string") throw new CommandError("invalid");
    }
    return { task, attempt, state: state as TaskAck["state"],
      ...(reason !== undefined && { reason }), ...(run !== undefined && { run }),
      ...(typeof result === "string" && modern.resultFormat !== "json" && { result }), ...modern,
      ...(failure !== undefined && { failure: parseFailure(failure) }),
      ...(pending !== undefined && { pending: pending as NonNullable<TaskAck["pending"]> }),
      ...(limit !== undefined && { limit: limit as NonNullable<TaskAck["limit"]> }),
    };
  }

  private localTaskReference(thread: string, ref: string) {
    const matches = this.reads.refRecords(ref).filter(record => record.thread === thread);
    if (matches.length !== 1) return null;
    const directory = this.readRoot(thread);
    return { ...matches[0]!, ...(directory && { root: directory.path, identity: directory.identity }) };
  }

  private async receiveTaskReferenceResult(opened: OpenedCommand, session: number): Promise<boolean> {
    const { envelope, body, sender } = opened;
    const fail = (code: "invalid_ref" | "too_large" | "unavailable") =>
      this.taskReferenceReads.reject(envelope, code);
    try {
      this.authorizeCommand(opened);
    } catch (error) {
      if (!(error instanceof ProtocolError) || error.code !== "list_behind") {
        fail("invalid_ref");
        return true;
      }
      try {
        await this.syncDevices(session);
      } catch (error) {
        fail("unavailable");
        this.failDeviceSync(session, error);
        return false;
      }
      if (session !== this.session) return false;
      try {
        this.opts.identity.list.requireActive(sender.device, "machine");
        this.authorizeCommand(opened);
      } catch (error) {
        const behind = error instanceof ProtocolError && error.code === "list_behind";
        fail(behind ? "unavailable" : "invalid_ref");
        return !behind;
      }
    }
    if (envelopeBytes(envelope) > MAX_ENVELOPE_BYTES) fail("too_large");
    else this.taskReferenceReads.receive(envelope, body);
    return true;
  }

  private async readTaskReference(caller: TaskCaller, input: { ref: string; range?: readonly [number, number] }) {
    const { identity, store } = this.opts;
    const current = () => !this.stopping && caller.current() && !caller.signal.aborted &&
      !store.deletionFenced(caller.thread) && !identity.list.frozen && identity.list.isActive(this.deviceId);
    if (!current()) throw new RefError("not_found");

    const local = this.localTaskReference(caller.thread, input.ref);
    if (local) {
      const result = await resolveReference({ op: "read_ref", ...input }, identity.list.requireActive(this.deviceId, "machine"), {
        me: identity.machine, lookup: async () => local, canRead: async () => current(),
      });
      if (!current() || store.deletionFenced(local.thread)) throw new RefError("not_found");
      return result;
    }
    const parent = this.reads.ownedRecord(caller.thread, 0, 1)?.data.parent;
    if (!parent || typeof parent !== "object" || !("attempt" in parent) || typeof parent.attempt !== "string" ||
        !("thread" in parent) || typeof parent.thread !== "string" || !("task" in parent)) {
      throw new RefError("not_found");
    }
    const attempt = parent.attempt;
    const parentThread = parent.thread;
    const active = () => {
      if (!current()) return null;
      const row = this.subtasks.journal.target(attempt);
      return row?.childThread === caller.thread && row.parentThread === parentThread && !store.deletionFenced(parentThread) &&
        row.task === parent.task && row.spawn &&
        row.spawn.notAfter > this.now() && row.cancellingAt === undefined &&
        ["accepted", "running", "waiting_approval", "waiting_input"].includes(row.state) &&
        identity.list.isActive(row.parent) ? row : null;
    };
    const row = active();
    if (!row?.parentThread) throw new RefError("not_found");
    const record = this.subtasks.journal.reference(attempt, input.ref);
    if (!record) throw new RefError(row.grantedRefs?.includes(input.ref) ? "unavailable" : "not_found");
    if (record.data.machine !== row.parent) throw new RefError("not_found");
    identity.list.requireOpen();
    const envelope = this.identityReady && this.relay?.connected
      ? identity.buildCommand(record.data.machine, "cmd_" + crypto.randomUUID(), { op: "read_ref", ...input })
      : undefined;
    const result = await this.taskReferenceReads.read(record, input.range, caller.signal, envelope,
      message => this.relay?.send(message) ?? false);
    if (!active()) throw new RefError("not_found");

    const { data } = record;
    const original = { machine: data.machine, uri: data.uri, contentHash: data.contentHash,
      ...("lines" in data && data.lines && { lines: data.lines }) };
    const proveLive = async () => {
      // Snapshot replies contain only the verified copy retained by this attempt.
      // Live file bytes still depend on the foreign source being available.
      if (result.source === "file" && row.parent !== this.deviceId && this.opts.relay?.token === undefined) {
        let proof: RemoteRecall | undefined;
        try {
          if (!this.opts.relay) throw new Error("Account service unavailable");
          proof = await RemoteRecall.connect(this.opts.relay, identity, caller.signal);
          await proof.assertLive(parentThread, row.parent);
          proof.signal.throwIfAborted();
        } catch {
          throw new RefError("unavailable");
        } finally {
          proof?.close();
        }
      }
      if (!active()) throw new RefError("not_found");
    };
    if (data.type !== "file_range") {
      await proveLive();
      return { ...result, original };
    }
    const directory = this.readRoot(caller.thread);
    const base = directory && data.base ? await gitBase(directory.path) : undefined;
    await proveLive();
    const project = directory && base && Bun.deepEquals(this.readRoot(caller.thread), directory)
      ? { root: directory.path, ...(directory.identity && { identity: directory.identity }), remote: base.remote } : undefined;
    const mapping = mapFileReference(record, row.parentThread, project);
    return { ...result, original: { ...original, path: data.path, ...(data.base && { base: data.base }) },
      mapping: { version: mapping.version, ...("path" in mapping && { path: mapping.path }) } };
  }

  /** Resolve only completed captures owned by this calling thread and machine. */
  private taskReferences(thread: string, refs: readonly { ref: string }[]) {
    const records = refs.map(({ ref }) => {
      const capture = this.localTaskReference(thread, ref);
      if (!capture) throw new TaskToolError("invalid");
      return { ref, record: parseReferenceRecord(capture.record, thread) };
    });
    return parseTaskReferences(records, thread, this.deviceId);
  }

  private wireTaskReferences(thread: string, target: string, refs: readonly { ref: string }[]) {
    const supportsCopies = refs.length > 0 &&
      this.targets().some(machine => machine.device === target && machine.taskRefCopies === true);
    return supportsCopies ? this.taskReferences(thread, refs) : refs.map(({ ref }) => ({ ref }));
  }

  private preflightTask(thread: string, spawn: Omit<Spawn, "notAfter"> & { notAfter?: number }): void {
    this.validateTaskContent(thread, spawn);
    const body = { ...spawn, op: "task_spawn", notAfter: spawn.notAfter ?? this.now() + SEVEN_DAYS };
    this.taskEnvelope(spawn.target, "cmd_00000000-0000-0000-0000-000000000000",
      { ...body, refs: this.wireTaskReferences(thread, spawn.target, spawn.refs) });
  }

  private validateTaskContent(thread: string, spawn: Omit<Spawn, "notAfter">): void {
    if (this.ownsScratch(thread)) throw new TaskToolError("unknown_project");
    if (!this.relay || this.opts.relay?.token !== undefined ||
        (spawn.workspace === "worktree" && spawn.target !== this.deviceId &&
          !this.targets().some(machine => machine.device === spawn.target && machine.worktreeWorkspace === true))) {
      throw new TaskToolError("runtime_unavailable");
    }
    if (!this.reads.ownsThread(thread) || spawn.refs.some(({ ref }) => !this.localTaskReference(thread, ref))) {
      throw new TaskToolError("invalid");
    }
    if (spawn.attachments.length) {
      const attachments = this.opts.store.items(thread, "user_message")
        .flatMap(record => Array.isArray(record.data.attachments) ? record.data.attachments : []);
      if (spawn.attachments.some(input => !attachments.some(allowed => Bun.deepEquals(allowed, input)))) {
        throw new TaskToolError("invalid");
      }
    }
  }

  private taskEnvelope(target: string, id: string, body: Record<string, unknown> & { op: string }) {
    const envelope = this.opts.identity.buildCommand(target, id, body);
    const text = JSON.stringify(envelope);
    if (Buffer.byteLength(text) > MAX_ENVELOPE_BYTES) throw new CommandError("too_large");
    return { envelope, text };
  }

  /** The signed, sealed outbox and exact-ref grants commit together. */
  sendTaskCommand(thread: string, target: string, body: Record<string, unknown> & {
    op: "task_spawn" | "task_send" | "task_cancel";
  }, options?: { id?: string; localOnly?: boolean; defer?: boolean; idempotent?: boolean }): string {
    const { envelope, text, sources } = this.checkTaskCommand(thread, target, body, options);
    this.taskGrants.record(thread, envelope, body, sources, this.now(), { ...(options?.idempotent && { idempotent: true }) });
    if (!options?.defer && this.identityReady) this.sendMailbox(text);
    return envelope.id;
  }

  /** Everything `sendTaskCommand` checks before it writes, with the envelope signed and sealed. Writes nothing. */
  private checkTaskCommand(thread: string, target: string, body: Record<string, unknown> & {
    op: "task_spawn" | "task_send" | "task_cancel";
  }, options?: { id?: string; localOnly?: boolean; idempotent?: boolean; replaces?: string | undefined }, at = this.now()) {
    if (!this.reads.ownsThread(thread)) throw new CommandError("not_found");
    this.opts.identity.list.requireOpen();
    if (this.opts.identity.list.get(target)?.revokedSeq !== undefined) throw new CommandError("target_revoked");
    this.opts.identity.list.requireActive(target, "machine");
    if (!this.recovered.has(thread) || !this.opts.identity.canWriteThread(thread)) throw new CommandError("busy");
    const refs = body.op === "task_cancel" ? [] : body.refs ?? [];
    if (!Array.isArray(refs)) throw new CommandError("invalid");
    const sources = refs.flatMap((value: unknown) => {
      const ref = typeof value === "string" ? value
        : value && typeof value === "object" && "ref" in value ? value.ref : undefined;
      if (typeof ref !== "string") throw new CommandError("invalid_ref");
      const records = this.reads.refRecords(ref).filter(entry => !options?.localOnly || entry.thread === thread);
      if (options?.localOnly && records.length !== 1) throw new CommandError("invalid_ref");
      return records.length === 1 ? [{ thread: records[0]!.thread, ref }] : [];
    });
    const wire = options?.localOnly && body.op !== "task_cancel"
      ? { ...body, refs: this.wireTaskReferences(thread, target, sources) } : body;
    const { envelope, text } = this.taskEnvelope(target, options?.id ?? "cmd_" + crypto.randomUUID(), wire);
    this.taskGrants.admit(thread, envelope, body, at,
      { ...(options?.idempotent && { idempotent: true }), ...(options?.replaces && { replaces: options.replaces }) });
    return { envelope, text, sources };
  }

  /**
   * A user retry's spawn checked in full, read-only: staging, content, ownership, identity, writer readiness, the
   * sealed envelope under its real command id, and the outbox admission at this time. The result is persisted as is.
   */
  private sealRetrySpawn(spawn: Spawn, id: string, stageRefusal: (spawn: Spawn) => ResultReason | undefined,
    replaces?: string): SealedSpawn | { reason: ResultReason } {
    const stage = stageRefusal(spawn);
    if (stage) return { reason: stage };
    const thread = spawn.parentThread;
    if (!this.reads.ownsThread(thread)) return { reason: "not_target" };
    try {
      this.validateTaskContent(thread, spawn);
    } catch (error) {
      const code = error instanceof TaskToolError ? error.code : undefined;
      return { reason: code === "unknown_project" || code === "runtime_unavailable" ? code : "invalid" };
    }
    const list = this.opts.identity.list;
    if (list.frozen) return { reason: "fork" };
    const device = list.get(spawn.target);
    if (!device || device.revokedSeq !== undefined || device.role !== "machine") return { reason: "unknown_target" };
    if (!this.taskWriterReady(thread)) return { reason: "busy" };
    const at = this.now();
    try {
      const { envelope } = this.checkTaskCommand(thread, spawn.target, { ...wireSpawn(spawn), op: "task_spawn" },
        { id, localOnly: true, replaces }, at);
      return { spawn: structuredClone(spawn), envelope, at };
    } catch (error) {
      const code = error instanceof CommandError || error instanceof ProtocolError ? error.code : undefined;
      if (code === "too_large" || code === "busy" || code === "fork" || code === "invalid") return { reason: code };
      if (code === "not_found") return { reason: "not_target" };
      if (code === "target_revoked" || code === "revoked_device" || code === "unknown_device") return { reason: "unknown_target" };
      this.log(`task retry preflight failed error=${errorName(error)}`);
      return { reason: "internal_error" };
    }
  }

  /** Persist the outbox entry a user retry already checked; the spawn and its command id must be the ones sealed. */
  private recordSealedSpawn(spawn: Spawn, id: string, sealed: SealedSpawn): void {
    if (sealed.envelope.id !== id || sealed.envelope.to !== spawn.target || !Bun.deepEquals(sealed.spawn, spawn, true)) {
      throw new RetryInvariantError();
    }
    this.taskGrants.record(spawn.parentThread, sealed.envelope, { ...wireSpawn(spawn), op: "task_spawn" }, [], sealed.at);
  }

  /**
   * How a user retry withdraws the ended attempt's claimed native result: only a still pending message that names the
   * attempt and never recorded a dispatch. A tool claim, a dispatched or unmatched message is a handoff in progress.
   */
  private retryWithdrawal(row: ParentAttempt, claim: ResultClaim): "busy" | (() => void) {
    const rt = this.threads.get(row.parentThread);
    const receipt = claim.receipt;
    if (claim.source !== "native" || !receipt || !rt || claim.parentThread !== row.parentThread) return "busy";
    const message = this.opts.store.item(row.parentThread, receipt);
    if (message?.kind !== "user_message" || message.data.taskResultAttempt !== row.attempt || message.status !== "pending" ||
        Object.hasOwn(message.data, "dispatch") || this.opts.store.sessionReplacement(row.parentThread)?.turn?.item === receipt) {
      return "busy";
    }
    return () => {
      rt.writer.write({ ...message, ts: this.now(), status: "cancelled", data: { ...message.data, reason: "superseded" } });
      if (this.subtasks.journal.finishResult("native", receipt, row.parentThread, claim.runtimeGen, "refused") !== row.attempt) {
        throw new RetryInvariantError();
      }
    };
  }

  private async sendRemotePeerMessage(
    caller: TaskCaller,
    target: TargetAttempt,
    input: { to: string; message: string },
  ): Promise<{ id: string; from: string; fromAttempt: string; to: string; toAttempt: string; status: "queued" | "woken" }> {
    if (this.stopping || !this.identityReady || (this.relay && !this.relay.connected)) {
      throw new TaskToolError("unavailable");
    }
    this.opts.identity.list.requireOpen();
    try {
      this.opts.identity.list.requireActive(target.parent, "machine");
    } catch {
      throw new TaskToolError("closed");
    }
    const id = "cmd_peer_fwd_" + crypto.randomUUID();
    const { text } = this.taskEnvelope(target.parent, id, {
      op: "task_peer_send",
      task: target.task,
      attempt: target.attempt,
      to: input.to,
      message: input.message,
    });
    const receipt = await new Promise<{ outcome: string; run?: string; item?: string }>(resolve => {
      const unknown = () => settle({ outcome: "delivery_unknown" });
      const settle = (outcome: { outcome: string; run?: string; item?: string }) => {
        clearTimeout(timer);
        caller.signal.removeEventListener("abort", unknown);
        this.taskSendReceipts.delete(id);
        resolve(outcome);
      };
      const timer = setTimeout(unknown, 15_000);
      this.taskSendReceipts.set(id, { target: target.parent, settle });
      if (caller.signal.aborted) {
        unknown();
        return;
      }
      caller.signal.addEventListener("abort", unknown, { once: true });
      if (!this.sendMailbox(text)) settle({ outcome: "unavailable" });
    });
    if ((receipt.outcome === "queued" || receipt.outcome === "dispatched") && receipt.item && receipt.run) {
      return {
        id: receipt.item,
        from: target.task,
        fromAttempt: target.attempt,
        to: input.to,
        toAttempt: receipt.run,
        status: receipt.outcome === "dispatched" ? "woken" : "queued",
      };
    }
    if (receipt.outcome === "denied" && receipt.item === "peer_denied") {
      throw new TaskToolError("peer_denied");
    }
    const code = receipt.outcome;
    throw new TaskToolError(
      code === "closed" || code === "stale_attempt" || code === "queue_full" || code === "too_large" ||
      code === "busy" || code === "denied" || code === "invalid"
        ? code : "unavailable",
    );
  }

  private sendTaskFollowUp(
    row: ParentAttempt, input: Parameters<TaskToolsHost["send"]>[1], signal: AbortSignal,
    options?: { id?: string; idempotent?: boolean },
  ): Promise<{ outcome: string; run?: string }> {
    if (this.opts.store.deletionFenced(row.childThread) || this.taskDependencyFenced(row)) {
      return Promise.resolve({ outcome: "closed" });
    }
    const id = this.sendTaskCommand(row.parentThread, row.target, {
      op: "task_send", task: row.task, attempt: row.attempt, text: input.text, refs: input.refs ?? [],
      delivery: input.delivery, origin: "agent", ...(input.expectedRun && { expectedRun: input.expectedRun }),
    }, { ...(options?.id && { id: options.id }), ...(options?.idempotent && { idempotent: true }), localOnly: true, defer: true });
    this.wakeTasks();
    return new Promise(resolve => {
      const unknown = () => settle({ outcome: "delivery_unknown" });
      const settle = (outcome: { outcome: string; run?: string }) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", unknown);
        this.taskSendReceipts.delete(id);
        resolve(outcome);
      };
      const timer = setTimeout(unknown, 15_000);
      this.taskSendReceipts.set(id, { target: row.target, settle });
      if (signal.aborted) unknown();
      else signal.addEventListener("abort", unknown, { once: true });
    });
  }

  private wakeTasks(): void {
    if (!this.subtasks || this.taskPumpQueued || this.stopping) return;
    this.taskPumpQueued = true;
    queueMicrotask(() => {
      this.taskPumpQueued = false;
      if (!this.stopping) this.pumpTasks(this.subtasks!);
    });
  }

  private wakeChildLaunches(tasks: Subtasks): void {
    const token = this.taskRelaySession;
    const admit = this.opts.taskMcp?.admit;
    if (token === undefined || (!admit && !(this.grantFirst && this.inventory)) || !this.drained || !this.identityReady || this.opts.identity.list.frozen) return;
    const now = this.now();
    for (const [thread, at] of this.childFolderRetry) if (at <= now) this.childFolderRetry.delete(thread);
    const start = tasks.claimStart(token, admit, thread => !this.childFolderRetry.has(thread) &&
      (!this.opts.store.thread(thread) || this.taskWriterReady(thread)));
    if (!start || this.childLaunches.has(start.claim)) return;
    this.childLaunches.add(start.claim);
    void this.launchChild(tasks, token, start).finally(() => {
      this.childLaunches.delete(start.claim);
      this.wakeTasks();
    });
  }

  private async launchChild(tasks: Subtasks, token: number, start: StartChild): Promise<void> {
    const { spawn } = start;
    let runtime = this.threads.get(start.childThread);
    let deferred = false;
    try {
      using reservation = this.retirement?.reserve(spawn.project, "child");
      await this.verifyProjectFolders(spawn.project, [start.directory]);
      const workspaceRequest = spawn.workspace === "worktree"
        ? commandDigest({ source: "task", parent: start.parent, attempt: spawn.attempt, project: spawn.project, base: spawn.base ?? null })
        : null;
      let cwd = start.directory;
      if (workspaceRequest) {
        cwd = await this.workspaces.reserve(start.childThread, spawn.project, start.directory, spawn.base, workspaceRequest,
          spawn.orchestrationVersion);
        await this.workspaces.provision(start.childThread, { exact: spawn.exactStart === true });
      } else if (!this.workspaces.matches(start.childThread, null)) throw new CommandError("thread_exists");
      if (!runtime) {
        try {
          this.opts.store.durable(() => {
            this.opts.store.createThread({
              thread: start.childThread, runtime: spawn.runtime, project: spawn.project, cwd,
              model: spawn.model ?? null, mode: start.mode,
            }, this.now());
            this.opts.identity.createChildKey(spawn.childKey, start.parent);
            runtime = this.runtime(this.opts.store.thread(start.childThread)!);
            // A profile child records its profile in the same transaction that creates it.
            const header = this.header({ ...runtime.info, ...(profilesEnforced() && spawn.profile && { profile: spawn.profile }) });
            const title = cutUtf8(spawn.text.trim().split(/[\r\n]/, 1)[0]!.trimEnd(), 256);
            runtime.writer.write({ ...header, data: { ...header.data, title, parent: {
              thread: spawn.parentThread, task: spawn.task, attempt: spawn.attempt, run: spawn.parentRun,
            } } });
            this.workspaces.publishInitial(start.childThread, runtime.writer);
          });
        } catch (error) {
          this.threads.delete(start.childThread);
          throw error;
        }
        this.recovered.add(start.childThread);
        this.flushGrants();
      }
      const childHeader = this.opts.store.item(start.childThread, "itm_thread")?.data;
      const header = childHeader?.parent;
      if (!header || !Bun.deepEquals(header, { thread: spawn.parentThread, task: spawn.task, attempt: spawn.attempt, run: spawn.parentRun }) ||
          runtime!.info.mode !== start.mode || runtime!.info.cwd !== cwd) throw new CommandError("invalid");
      if (profilesEnforced() && !childRuntimeMatches(childHeader!, runtime!.info.runtime, spawn)) throw new CommandError("invalid");
      const result = await runtime!.startTask(start.input, (_run, _gen, first) => {
        return this.identityReady && tasks.beginStart(token, start, first);
      }, (run, gen) => {
        if (tasks.runtimeStarted(start, run, gen)) this.observeChildPrompts(start.childThread, run, gen);
        this.wakeTasks();
      }, "new", undefined, workspaceRequest ? {
        ...(spawn.exactStart && { prepare: () => this.workspaces.verifyInitial(start.childThread, { exact: true }) }),
      } : undefined, spawn.handoff !== undefined);
      if (result && "deferred" in result) {
        // The runtime session changed during preparation: the claim is released below and taken again.
        deferred = true;
      } else if (result && "refused" in result && result.gated) {
        // The child's profile gate refused it before anything reached the runtime: the operator or its authorization.
        tasks.runtimeState(start, { ...start.id, state: "not_started", reason: "runtime_not_allowed" });
        result.settle?.();
      } else if (result && "refused" in result) {
        const inventory = this.opts.discovery?.inventory.inventory().find(entry => entry.id === spawn.runtime);
        const startFailure = inventory?.installed === false ? "runtime_missing"
          : inventory?.login === "logged_out" ? "runtime_logged_out"
            : result.failedStart ? "native_start_refused" : undefined;
        tasks.runtimeState(start, { ...start.id, state: "not_started", reason: "runtime_unavailable",
          // An exact start has no failed-start successor: it would not carry the requirement the user approved.
          ...(spawn.orchestrationVersion === 1 && !spawn.exactStart && startFailure && { startFailure }) });
        result.settle?.();
      }
    } catch (error) {
      this.log(`task launch attempt=${start.id.attempt} error=${errorName(error)}`);
      // A stale launch, whose attempt was claimed again, records nothing and delays nothing.
      // After a stop the store may be closed. The next start takes the claim again.
      const row = this.stopping ? null : tasks.launchRow(start);
      if (row?.startHandoff === false && (error instanceof CommandError || error instanceof ProtocolError) &&
          (error.code === "not_readable" || error.code === "busy")) {
        deferred = true;
        return;
      }
      if (row?.startHandoff === false) tasks.runtimeState(start, {
        ...start.id, state: "not_started",
        reason: error instanceof ProtocolError || error instanceof CommandError ? resultReason(error.code) : "runtime_unavailable",
      });
    } finally {
      if (!this.stopping) {
        if (!deferred) this.workspaces.observe(start.childThread);
        if (runtime && (runtime !== this.threads.get(start.childThread) || !this.opts.identity.canWriteThread(start.childThread))) {
          tasks.releaseUnstarted(token, start);
        }
        // A claim this launch still owns, neither handed off nor settled, is released and taken again. The journal row
        // decides: `beginStart` may have consumed the ticket without settling.
        const owned = tasks.launchRow(start);
        if (owned?.state === "accepted" && owned.startHandoff === false) {
          this.childFolderRetry.set(start.childThread, this.now() + 2_000);
          tasks.releaseUnstarted(token, start);
        }
      }
    }
  }

  private childRun(thread: string, runtimeGen: string, run?: string): ChildRun | null {
    if (this.opts.store.deletionFenced(thread)) return null;
    const row = this.subtasks?.journal.targets().find(row => row.childThread === thread);
    return row?.startClaim && row.run && row.runtimeGen === runtimeGen && (!run || row.run === run)
      ? { id: { task: row.task, attempt: row.attempt }, childThread: thread, claim: row.startClaim, run: row.run, runtimeGen }
      : null;
  }

  private observeChildPause(thread: string, run: string, limit: LimitState): void {
    const tasks = this.subtasks;
    const row = limit.attempt ? tasks.journal.target(limit.attempt) : null;
    if (!row?.startClaim || !row.runtimeGen || row.childThread !== thread || row.run !== run) return;
    const id = { task: row.task, attempt: row.attempt };
    if (tasks.runtimeState({ id, childThread: thread, claim: row.startClaim, run, runtimeGen: row.runtimeGen },
      { ...id, state: "paused", reason: "usage_limit", limit: this.pausedLimit(thread, limit) })) this.wakeTasks();
  }

  /**
   * The pause as its parent is told it. A child that asked for a secret is never carried (§8.8); no run is active at a
   * pause, so none appears later.
   */
  private pausedLimit(thread: string, limit: LimitState): LimitState {
    if (!profilesEnforced() || !this.opts.store.items(thread, "secret_request").length) return limit;
    return { ...limit, noCarry: "secret_request" };
  }

  private observeChildRun(thread: string, run: string, runtimeGen: string, outcome: RunOutcome | "continued"): void {
    const tasks = this.subtasks;
    if (!tasks) return;
    if (outcome === "continued") {
      const row = tasks.journal.targets().find(row => row.childThread === thread && row.state === "paused");
      if (row?.startClaim && tasks.runtimeStarted({ id: row, childThread: thread, claim: row.startClaim },
          run, runtimeGen, row.outcome?.limit?.pauseId)) this.observeChildPrompts(thread, run, runtimeGen);
      this.wakeTasks();
      return;
    }
    const ref = this.childRun(thread, runtimeGen, run);
    if (!ref) return;
    const runtime = this.threads.get(thread);
    const target = tasks.journal.target(ref.id.attempt);
    if (outcome.status === "completed") {
      const message = this.opts.store.items(thread, "assistant_message", "completed").filter(item => item.run === run).at(-1);
      const finish = () => {
        runtime?.discardTaskFollowUps();
        const text = typeof message?.data.text === "string" ? message.data.text : "";
        const changes = this.opts.store.items(thread, "file_change", "completed");
        if (target?.returns !== undefined && runtime) this.completeStructuredChild(ref, runtime);
        else tasks.runtimeState(ref, { ...ref.id, state: "done", result: taskResult(text, changes) });
        this.wakeTasks();
      };
      const pending = runtime?.nextTaskFollowUp();
      const peerPending = !pending ? tasks.undeliveredPeerMessages(ref.id) : [];
      const peerBatch = peerPending.length && runtime
        ? selectPeerDeliveryBatch(
          peerPending,
          Math.min(MAX_PEER_BATCH_BYTES, Math.max(MAX_PEER_MESSAGE_BYTES + 512, Math.floor((runtime.writer.maxBytes - 2048) * 3 / 4))),
        )
        : { messages: [] as PeerMessage[], text: "" };
      if (runtime && (pending || peerBatch.messages.length) && target?.state === "running" && target.cancellingAt === undefined) {
        let handoff: ChildRun | undefined;
        let confirmed = false;
        const peerBatchIds = peerBatch.messages.map(msg => msg.id);
        const peerItem = peerBatch.messages.length
          ? (!this.opts.store.item(thread, "itm_peer_" + peerBatch.messages[0]!.id)
            ? "itm_peer_" + peerBatch.messages[0]!.id
            : defaultNewId("itm_peer"))
          : undefined;
        const startFollowUp = pending
          ? runtime.startTaskFollowUp(pending, (nextRun, gen) => {
            if (!tasks.beginFollowUp(ref, nextRun, gen)) return false;
            handoff = { ...ref, run: nextRun, runtimeGen: gen };
            return true;
          }, (nextRun, gen) => {
            confirmed = true;
            tasks.confirmFollowUp({ ...ref, run: nextRun, runtimeGen: gen });
            this.observeChildPrompts(thread, nextRun, gen);
            this.wakeTasks();
          })
          : runtime.startPeerFollowUp({
            item: peerItem!,
            text: peerBatch.text,
            origin: "agent",
            from: target.parentThread ?? peerBatch.messages[0]!.fromTask,
          }, (nextRun, gen) => {
            if (!tasks.beginFollowUp(ref, nextRun, gen)) return false;
            tasks.markPeerDelivered(ref.id, peerBatchIds);
            handoff = { ...ref, run: nextRun, runtimeGen: gen };
            return true;
          }, (nextRun, gen) => {
            confirmed = true;
            tasks.confirmFollowUp({ ...ref, run: nextRun, runtimeGen: gen });
            this.observeChildPrompts(thread, nextRun, gen);
            this.wakeTasks();
          });
        const failUnconfirmedHandoff = (failureClass: "runtime_unavailable" | "transport_error", messageText: string, retryable: boolean) => {
          if (!handoff || confirmed) return;
          if (peerBatchIds.length) tasks.unmarkPeerDelivered(ref.id, peerBatchIds);
          runtime.discardTaskFollowUps();
          tasks.runtimeState(handoff, { ...handoff.id, state: "failed", failure: {
            class: failureClass, message: messageText, retryable,
          } });
          this.wakeTasks();
        };
        void startFollowUp.then(result => {
          if (!handoff) finish();
          else if (result && "refused" in result) {
            // A cancel recorded before the runtime's final gate wrote nothing: the attempt is cancelled, not failed.
            if (!confirmed && tasks.journal.target(handoff.id.attempt)?.cancellingAt !== undefined) {
              if (peerBatchIds.length) tasks.unmarkPeerDelivered(ref.id, peerBatchIds);
              runtime.discardTaskFollowUps();
              tasks.runtimeState(handoff, { ...handoff.id, state: "cancelled" });
              this.wakeTasks();
            } else failUnconfirmedHandoff("runtime_unavailable", "Child follow-up could not start", false);
          } else if (!confirmed) {
            failUnconfirmedHandoff("transport_error", "Child follow-up handoff failed", true);
          }
        }).catch(error => {
          if (handoff) {
            failUnconfirmedHandoff("transport_error", "Child follow-up handoff failed", true);
            return;
          }
          if (error instanceof CommandError && (error.code === "not_readable" || error.code === "busy")) {
            setTimeout(() => {
              if (!this.stopping && this.threads.get(thread) === runtime) this.observeChildRun(thread, run, runtimeGen, outcome);
            }, 2_000).unref();
          } else finish();
        });
        return;
      }
      finish();
    } else if (outcome.status === "cancelled" || outcome.status === "interrupted") {
      runtime?.discardTaskFollowUps();
      tasks.runtimeState(ref, { ...ref.id, state: "cancelled" });
    } else if (outcome.failure?.class === "usage_limit") {
      const item = this.opts.store.item(thread, LIMIT_ITEM);
      if (item?.status === "waiting" && item.run === run) {
        tasks.runtimeState(ref, { ...ref.id, state: "paused", reason: "usage_limit",
          limit: this.pausedLimit(thread, parseLimitRecord(item).data) });
      }
    } else {
      runtime?.discardTaskFollowUps();
      tasks.runtimeState(ref, { ...ref.id, state: "failed", failure: outcome.failure ?? {
        class: "provider_error", message: "Child runtime failed", retryable: false,
      } });
    }
    this.wakeTasks();
  }

  private completeStructuredChild(ref: ChildRun, runtime: ThreadRuntime): void {
    const tasks = this.subtasks;
    const submission = tasks.journal.target(ref.id.attempt)?.structuredResult;
    if (!submission) {
      tasks.runtimeState(ref, { ...ref.id, state: "failed", failure: {
        class: "validation_error", retryable: false, message: "The child ended without a valid structured result.",
      } });
      return;
    }
    runtime.writer.atomic(() => {
      const { result } = submission;
      let ack: TaskAck = { ...ref.id, state: "done", resultFormat: "json", result };
      if (Buffer.byteLength(canonicalize(result)) > MAX_TASK_RESULT_BYTES) {
        const data = makeTaskOutputData(ref.id.task, ref.id.attempt, result);
        const item = "itm_task_output";
        const body: RecordBody = { item, kind: "task_output", status: "completed", ts: this.now(), run: ref.run, data };
        if (runtime.writer.measure(body, true) > TASK_OUTPUT_ENVELOPE_BYTES) {
          tasks.runtimeState(ref, { ...ref.id, state: "failed", failure: {
            class: "validation_error", retryable: false, message: "The structured output exceeds its record bound.",
          } });
          return;
        }
        if (!this.opts.store.item(ref.childThread, item)) runtime.writer.write(body);
        ack = { ...ref.id, state: "done", resultFormat: "json", resultOverflow: { item, bytes: data.bytes, digest: data.digest } };
      }
      tasks.runtimeState(ref, ack);
    }, true);
  }

  private observeChildPrompts(thread: string, run: string, runtimeGen: string): void {
    const ref = this.childRun(thread, runtimeGen, run);
    if (!ref) return;
    if (this.reconcileChildQuestion(ref)) this.wakeTasks();
    this.reconcileChildApproval(ref);
  }

  private observeChildRecord(thread: string, runtimeGen: string, body: RecordBody): void {
    if (!body.run || body.data.runtimeGen !== runtimeGen) return;
    const ref = this.childRun(thread, runtimeGen, body.run);
    if (!ref) return;
    if (body.kind === "question" && body.status === "waiting") {
      if (this.reconcileChildQuestion(ref)) this.wakeTasks();
    } else if (body.kind === "approval_request" || body.kind === "plan_review") {
      // Codex can withdraw and republish the action synchronously. Read the committed projection
      // after both records arrive, so a replacement does not briefly make the child steerable.
      queueMicrotask(() => {
        if (!this.stopping) this.reconcileChildApproval(ref);
      });
    }
  }

  private reconcileChildQuestion(ref: ChildRun): boolean {
    for (const body of this.opts.store.items(ref.childThread, "question", "waiting")) {
      const { request, questions, runtimeGen } = body.data;
      if (body.run !== ref.run || runtimeGen !== ref.runtimeGen || typeof request !== "string") continue;
      return this.subtasks.runtimeQuestion(ref, { item: body.item, request, questions });
    }
    return false;
  }

  private reconcileChildApproval(ref: ChildRun): void {
    const tasks = this.subtasks;
    if (!tasks) return;
    const pending = tasks.journal.target(ref.id.attempt)?.outcome?.pending;
    const selected = pending && "approval" in pending ? pending.approval : undefined;
    const waiting = ["approval_request", "plan_review"]
      .flatMap(kind => this.opts.store.items(ref.childThread, kind, "waiting"))
      .filter(body => body.run === ref.run && body.data.runtimeGen === ref.runtimeGen &&
        typeof body.data.request === "string" && typeof body.data.bind === "string");
    const next = waiting.find(body => body.item === selected) ?? waiting[0];
    if (!tasks.runtimeApproval(ref, next?.item)) return;
    // A question can be committed in the same provider batch as the approval settlement.
    if (!next) this.reconcileChildQuestion(ref);
    this.wakeTasks();
  }

  /** A redelivered result needs a fresh queue item: the unsent one stays cancelled in the log. */
  private taskResultItem(thread: string, attempt: string): string {
    const base = "itm_task_result_" + attempt;
    let item = base;
    for (let n = 2; this.opts.store.item(thread, item); n++) item = base + "_" + n;
    return item;
  }

  /**
   * A restart turns every open native result claim uncertain. When the queued result never left the queue (no
   * dispatch was ever recorded), the runtime cannot have it: release the claim and deliver the outcome again.
   * Anything that reached a dispatch boundary keeps its uncertain or delivered state.
   */
  private reopenUnsentTaskResults(rt: ThreadRuntime): void {
    const tasks = this.subtasks;
    for (const { attempt, receipt } of tasks.journal.settledNativeResults(rt.thread)) {
      const row = tasks.journal.parent(attempt);
      const message = this.opts.store.item(rt.thread, receipt);
      if (!row?.current || !row.delegation || message?.kind !== "user_message" ||
          message.data.taskResultAttempt !== attempt || Object.hasOwn(message.data, "dispatch") ||
          (message.status !== "pending" && message.status !== "cancelled")) continue;
      rt.writer.atomic(() => {
        if (message.status === "pending") rt.writer.write({ ...message, ts: this.now(), status: "cancelled" });
        if (tasks.journal.releaseNativeResult(attempt, receipt)) tasks.redeliverOutcome(attempt);
      });
      this.log(`task result redelivery thread=${rt.thread} attempt=${attempt}`);
    }
    this.wakeTasks();
  }

  private pumpTasks(tasks: Subtasks): void {
    if (this.relay && (!this.identityReady || this.devPage)) return;
    tasks.advanceQueue();
    tasks.advanceAutomaticRetries();
    this.taskTools?.advance();
    this.reconcileChildResources(tasks);
    this.watchTaskHeartbeats();
    const revokes: { id: string; to: string }[] = [];
    const blockedPeerAttempts = new Set<string>();
    const batch = 100;
    // Leave blocked effects durable without starving cards and cancellations later in the journal.
    const effects = function* () {
      let after = 0;
      for (;;) {
        const page = tasks.journal.effects(batch, after);
        for (const row of page) yield row;
        if (page.length < batch) return;
        after = page[page.length - 1]!.id;
      }
    };
    for (const { id, effect } of effects()) {
      try {
        switch (effect.kind) {
          case "card": {
            const parent = effect.card.parentThread;
            if (this.threads.has(parent) ? !this.taskWriterReady(parent) : this.taskThreadKept(parent)) continue;
            this.writeTaskCard(effect.card, id);
            break;
          }
          case "spawn": break; // Committed to the sealed outbox with the attempt.
          case "notice": {
            const { parentThread, parentRun, item, data } = effect;
            if (!this.taskThreadKept(parentThread)) break;
            const runtime = this.threads.get(parentThread);
            if (!runtime || !this.taskWriterReady(parentThread)) continue;
            if (!this.opts.store.item(parentThread, item)) {
              runtime.writer.write({ kind: "notice", item, run: parentRun, status: "completed", ts: this.now(), data });
            }
            break;
          }
          case "cancel": {
            const row = tasks.journal.parent(effect.id.attempt);
            tasks.journal.atomic(() => {
              if (row && !row.abandoned && (row.state === "cancelling" || (row.state === "done" && !row.current))) this.sendTaskCommand(row.parentThread, effect.to, {
                ...effect.id, op: "task_cancel", reason: effect.reason,
              }, { id: "cmd_task_cancel_" + id, defer: true });
              tasks.journal.finishEffect(id);
            });
            continue;
          }
          case "revoke": {
            if (!this.identityReady || !this.relay?.connected) continue;
            const row = tasks.journal.parent(effect.id.attempt);
            if (row?.state === "cancelling") {
              // Keep the idempotent revoke pending until verified proof or a terminal target ack.
              revokes.push({ id: effect.commandId, to: row.target });
              continue;
            }
            break;
          }
          case "result": {
            const row = tasks.journal.parent(effect.id.attempt);
            if (row?.current && this.taskTools?.waitingFor(row)) continue;
            if (!row?.current || !row.delegation) break;
            const parentThread = row.parentThread;
            if (!this.taskThreadKept(parentThread)) {
              this.log(`task result not delivered thread=${parentThread} attempt=${row.attempt} reason=thread_deleted`);
              break;
            }
            const delivery = tasks.journal.resultDelivery(row.attempt);
            if (delivery === "claimed") continue;
            if (delivery === "delivered" || delivery === "uncertain") break;
            // A thread without a loaded runtime keeps its result until the runtime is opened, including after a restart.
            const runtime = this.threads.get(parentThread);
            if (!runtime || !this.taskWriterReady(parentThread)) continue;
            const item = this.taskResultItem(parentThread, row.attempt);
            const { runtimeGen, deliveryRun, deliverySession } = row.delegation;
            const input = { item, text: "[result of " + row.task + "]\n" + effect.result, origin: "agent" as const, from: row.childThread };
            const latest = () => tasks.journal.parent(row.attempt);
            const ready = () => this.taskThreadKept(parentThread) && this.threads.get(parentThread) === runtime &&
              this.taskWriterReady(parentThread);
            const queue = (gen: string, session: typeof deliverySession, rebind = false) => {
              const attempt = latest();
              if (!attempt?.current || !attempt.delegation || !ready() || this.taskTools?.waitingFor(attempt)) return false;
              return runtime.queueTaskResult(input, gen, row.attempt, () =>
                (!rebind || tasks.rebindResultDelivery(row.attempt, gen, session)) &&
                tasks.journal.claimResult(attempt, "native", item, gen, deliveryRun), session);
            };
            if ((this.taskResultRetryAt.get(id) ?? 0) > this.now()) continue;
            if (queue(runtimeGen, deliverySession)) break;
            if (!this.drained) continue;
            this.taskResultRetryAt.set(id, Infinity);
            const retryLater = () => this.taskResultRetryAt.set(id, this.now() + 30_000);
            const finish = () => {
              tasks.journal.finishEffect(id);
              this.taskResultRetryAt.delete(id);
            };
            const canRecover = () => {
              if (this.stopping) return false;
              const attempt = latest();
              if (!attempt?.current || !attempt.delegation || !this.taskThreadKept(parentThread)) return false;
              return ready() && !this.taskTools?.waitingFor(attempt);
            };
            void (async () => {
              const gen = deliverySession ? await runtime.resumeTaskResultSession(deliverySession) : undefined;
              if (this.stopping) return;
              if (!canRecover() || gen === false) {
                retryLater();
                return;
              }
              if (gen) {
                if (queue(gen, deliverySession)) finish();
                else {
                  const state = tasks.journal.resultDelivery(row.attempt);
                  if (state === "refused" || state === "delivered" || state === "uncertain") finish();
                  else retryLater();
                }
                return;
              }
              // A refused claim leaves only the other path, which may try once.
              const delivery = tasks.journal.resultDelivery(row.attempt);
              if (delivery !== undefined) {
                if (delivery === "claimed") retryLater();
                else finish();
                return;
              }
              // The spawning session was replaced. The claim spans the thread's sessions, so the current one takes it.
              const current = await runtime.openTaskResultSession();
              if (this.stopping) return;
              if (current && canRecover() && queue(current.runtimeGen, current.session, true)) finish();
              else retryLater();
            })().catch(error => {
              if (this.stopping) return;
              retryLater();
              this.log(`task result recovery id=${id} error=${errorName(error)}`);
            });
            continue;
          }
          case "interrupt": {
            if (!tasks.needsInterrupt(effect)) break;
            const runtime = this.threads.get(effect.childThread);
            if (!runtime || this.childInterrupts.has(id) || runtime.activeRun !== effect.run ||
                runtime.currentAdapter?.runtimeGen !== effect.runtimeGen) continue;
            this.childInterrupts.add(id);
            void runtime.interruptTask(effect.run, effect.runtimeGen).then(ok => {
              if (ok) tasks.journal.finishEffect(id);
            }).catch(() => {}).finally(() => this.childInterrupts.delete(id));
            continue;
          }
          case "cancel_limit": {
            // The owner completes the stop and removes this effect; nothing here waits for it (§5.7).
            const info = this.opts.store.thread(effect.childThread);
            (this.threads.get(effect.childThread) ?? (info && this.runtime(info)))?.requestStop(effect.id.attempt);
            continue;
          }
          case "peer_message": {
            const message = tasks.journal.peerMessage(effect.messageId);
            const row = tasks.journal.parent(effect.to.attempt);
            if (!message || message.deliveredAt !== null || !row?.current || row.task !== effect.to.task ||
                !tasks.canAcceptPeerMessage(row) || row.outcome?.followupsClosed === true || row.outcome?.destroyed === true) {
              this.peerWakeRetry.delete(id);
              break;
            }
            if (!tasks.canDeliverPeer(row)) continue;
            if (this.peerWakes.has(row.attempt) || blockedPeerAttempts.has(row.attempt)) continue;
            const retry = this.peerWakeRetry.get(id);
            if (retry && retry.nextAt > this.now()) {
              blockedPeerAttempts.add(row.attempt);
              continue;
            }
            this.peerWakes.add(row.attempt);
            const scheduleRetry = () => {
              const attempts = (this.peerWakeRetry.get(id)?.attempts ?? 0) + 1;
              if (attempts >= PEER_WAKE_MAX_RETRIES) {
                this.peerWakeRetry.delete(id);
                tasks.journal.finishEffect(id);
                this.log(`peer wake dropped effect=${id} attempts=${attempts}`);
                this.wakeTasks();
              } else {
                const delay = Math.min(PEER_WAKE_BASE_RETRY_MS * (2 ** (attempts - 1)), PEER_WAKE_MAX_RETRY_MS);
                this.peerWakeRetry.set(id, { attempts, nextAt: this.now() + delay });
              }
            };
            void this.deliverPeerMessage(row, message).then(outcome => {
              if (this.stopping) return;
              if (outcome === "delivered") {
                this.peerWakeRetry.delete(id);
                tasks.markPeerDelivered(effect.to, [message.id]);
                tasks.journal.finishEffect(id);
                this.wakeTasks();
              } else if (outcome === "permanent") {
                this.peerWakeRetry.delete(id);
                tasks.journal.finishEffect(id);
                this.wakeTasks();
              } else {
                scheduleRetry();
              }
            }).catch(() => {
              if (!this.stopping) scheduleRetry();
            }).finally(() => {
              this.peerWakes.delete(row.attempt);
            });
            continue;
          }
          case "peer_audit": {
            if (this.threads.has(effect.parentThread) && !this.taskWriterReady(effect.parentThread)) continue;
            const row = tasks.journal.parent(effect.from.attempt);
            this.recordPeerAudit(
              effect.parentThread, row?.parentRun, effect.messageId,
              effect.from, effect.to, effect.bodyBytes, effect.status,
            );
            break;
          }
          case "ack": continue; // The shared ACK drain owns this effect.
          default: continue; // The separately gated target-side runtime host owns these effects.
        }
        tasks.journal.finishEffect(id);
        if (effect.kind === "result") this.taskResultRetryAt.delete(id);
      } catch (error) {
        this.log(`task effect kind=${effect.kind} id=${id} error=${errorName(error)}`);
      }
    }
    try {
      this.wakeChildLaunches(tasks);
    } catch (error) {
      this.log(`task launch scheduling failed error=${errorName(error)}`);
    }
    try {
      this.flushTaskAcks();
    } catch (error) {
      this.log(`task acknowledgement flush failed error=${errorName(error)}`);
    }
    if (this.identityReady && !this.opts.identity.list.frozen) {
      this.flushUnsentTasks();
      for (const revoke of revokes) this.relay?.send({ v: 0, t: "revoke", ...revoke });
    }
  }

  private reconcileChildResources(tasks: Subtasks): void {
    if (!this.drained || this.stopping || this.opts.identity.list.frozen) return;
    for (const row of tasks.journal.targets()) {
      if (row.orchestrationVersion !== 1 || !isTerminal(row.state) || row.outcome?.destroyed === true) continue;
      const { childThread } = row;
      if (!childThread || this.opts.store.deletionFenced(childThread)) continue;
      const runtime = this.threads.get(childThread);
      const isolated = this.workspaces.owns(childThread);
      if (isolated && this.workspaces.destroyed(childThread)) {
        tasks.terminalResources(row, { destroyed: true, ...(row.state === "done" && { followupsClosed: true }) });
        continue;
      }
      if (row.state === "done" && row.cancellingAt === undefined) continue;
      if (runtime && !runtime.fenceTaskFollowUps(row.attempt)) {
        const run = runtime.activeRun;
        const generation = runtime.currentAdapter?.runtimeGen;
        if (row.state === "done" && run && generation && this.retiringChildRuns.get(row.attempt) !== run) {
          this.retiringChildRuns.set(row.attempt, run);
          void runtime.interruptTask(run, generation).then(ok => {
            if (!ok) this.retiringChildRuns.delete(row.attempt);
          }, () => this.retiringChildRuns.delete(row.attempt));
        }
        continue;
      }
      this.retiringChildRuns.delete(row.attempt);
      if (row.state === "done" && row.cancellingAt !== undefined && (runtime || !this.opts.store.thread(childThread)))
        tasks.terminalResources(row, { followupsClosed: true });
      if (isolated) continue;
      if (!runtime) {
        if (!this.opts.store.thread(childThread)) tasks.terminalResources(row, { destroyed: true });
      } else if (!this.childResourceClosures.has(row.attempt)) {
        this.childResourceClosures.add(row.attempt);
        let closed = false;
        void runtime.closeIdleWorkspaceAdapter().then(() => {
          closed = tasks.terminalResources(row, { destroyed: true });
        }).catch(() => {}).finally(() => {
          this.childResourceClosures.delete(row.attempt);
          if (closed) this.wakeTasks();
        });
      }
    }
  }

  /** A parent thread that still exists keeps its task effects while its runtime is not loaded. */
  private taskThreadKept(thread: string): boolean {
    return !!this.opts.store.thread(thread) && !this.opts.store.deletionFenced(thread);
  }

  private taskWriterReady(thread: string): boolean {
    return this.recovered.has(thread) && this.opts.identity.canWriteThread(thread);
  }

  private async deliverPeerMessage(row: ParentAttempt, message: PeerMessage): Promise<"delivered" | "permanent" | "retry"> {
    if (!row.current || !this.subtasks.canDeliverPeer(row) ||
        this.opts.store.deletionFenced(row.parentThread) || this.opts.store.deletionFenced(row.childThread) ||
        this.taskDependencyFenced(row) || this.opts.identity.list.get(row.target)?.revokedSeq !== undefined) {
      return "permanent";
    }
    const cmdId = "cmd_peer_" + message.id;
    if (row.target === this.deviceId) {
      const known = this.opts.store.ledger(this.deviceId, cmdId);
      if (known) {
        if (known.outcome === "accepted:queued" || known.outcome === "accepted:dispatched" || known.outcome === "accepted:applied") {
          return "delivered";
        }
        if (known.outcome.startsWith("rejected:")) {
          return PERMANENT_PEER_WAKE_OUTCOMES.has(known.outcome.slice("rejected:".length)) ? "permanent" : "retry";
        }
      }
    }
    if (this.stopping || !this.identityReady || !this.drained || (this.relay && !this.relay.connected) ||
        !this.recovered.has(row.parentThread) || !this.opts.identity.canWriteThread(row.parentThread)) {
      return "retry";
    }
    const signal = AbortSignal.timeout(15_000);
    try {
      const result = await this.sendTaskFollowUp(row, {
        task: row.task,
        text: formatPeerMessageForDelivery(message),
        delivery: "queue",
      }, signal, { id: cmdId, idempotent: true });
      if (result.outcome === "queued" || result.outcome === "dispatched" || result.outcome === "applied") {
        return "delivered";
      }
      return PERMANENT_PEER_WAKE_OUTCOMES.has(result.outcome) ? "permanent" : "retry";
    } catch (error) {
      if ((error instanceof CommandError || error instanceof ProtocolError) && PERMANENT_PEER_WAKE_OUTCOMES.has(error.code)) {
        return "permanent";
      }
      return "retry";
    }
  }

  private recordPeerAudit(
    parentThread: string,
    parentRun: string | undefined,
    messageId: string,
    from: AttemptId,
    to: AttemptId,
    bodyBytes: number,
    status: "queued" | "woken" | "delivered",
  ): void {
    const rt = this.threads.get(parentThread);
    if (!rt || !this.taskWriterReady(parentThread)) return;
    const item = "ntc_peer_" + messageId;
    if (this.opts.store.item(parentThread, item)) return;
    rt.writer.write({
      kind: "notice",
      item,
      ...(parentRun && { run: parentRun }),
      status: "completed",
      ts: this.now(),
      data: {
        level: "info",
        code: "peer_message",
        messageId,
        fromTask: from.task,
        fromAttempt: from.attempt,
        toTask: to.task,
        toAttempt: to.attempt,
        bodyBytes,
        delivery: status,
      },
    });
  }

  private writeTaskCard(row: ParentAttempt, effectId: number): void {
    const rt = this.threads.get(row.parentThread);
    const original = row.delegation?.input;
    if (!rt || !original) return;
    const status = row.state === "queued" ? "pending" : row.state === "done" ? "completed" : row.state === "cancelled" ? "cancelled"
      : isTerminal(row.state) ? "failed" : "waiting";
    const outcome = row.outcome?.state === row.state ? row.outcome : undefined;
    const run = row.state === "stalled" ? row.outcome?.run : outcome?.run;
    const retirement = this.subtasks.retirementCard(row);
    let card: RecordBody = { item: row.task, kind: "task", run: row.parentRun, ts: row.since, status, data: {
      task: row.task, attempt: row.attempt, state: row.state, since: row.since,
      ...(row.state !== "queued" && { childThread: row.childThread }),
      ...(row.isolation && { isolation: row.isolation }), ...(row.queue && { queue: row.queue }),
      ...(row.profile && { profile: row.profile }),
      ...(row.breaker && { breaker: row.breaker }), ...(row.lifecycle && { lifecycle: row.lifecycle }),
      ...(row.lastHeartbeat !== undefined && { lastHeartbeat: row.lastHeartbeat }),
      target: { machine: row.target, runtime: original.runtime, project: original.project },
      title: cutUtf8(original.text.trim(), 256),
      ...(row.blockedBy && { blockedBy: row.blockedBy }), ...(row.supersedes && { supersedes: row.supersedes }),
      ...(row.delegation?.dependencies.length && { dependsOn: row.delegation.dependencies }),
      ...(run && { run }), ...(outcome?.reason && { reason: outcome.reason }),
      ...(row.breaker?.state === "open" && { reason: "start_breaker_open" }),
      ...(row.queueApproved && row.state === "blocked" && !this.subtasks.taskRetirementPending(row.task) && { reason: "queue_full" }),
      ...retirement,
      ...(outcome?.pending && { pending: outcome.pending }), ...(outcome?.limit && { limit: outcome.limit }),
      ...(outcome?.resultFormat === "json" ? { resultFormat: "json",
        ...(outcome.result !== undefined && { result: outcome.result }),
        ...(outcome.resultOverflow && { resultOverflow: outcome.resultOverflow }),
      } : outcome?.result !== undefined && { result: { summary: outcome.result } }),
      ...(outcome?.failure && { failure: outcome.failure }),
    } };
    // A replacement that ended before it was sent has nothing sent. The text it was to send stays on its card, marked as
    // never sent: a reader checks the offers against it, and says its context never arrived.
    const unsent = row.sentText === undefined && endedUnsent(row);
    const text = offeredText(row);
    if (text !== undefined) {
      const withContext = { ...card, data: { ...card.data, contextSent: {
        text,
        refs: original.refs.map(ref => ref.ref),
        attachments: original.attachments.map(attachment => attachment.id),
        parentHistory: false,
        ...(unsent && { unsent: true }),
      } } };
      // A reader checks the retry action against the exact text sent, so the action needs the context beside it.
      // The reassign action binds that text too.
      const retry = this.subtasks.retryCard(row);
      const reassign = this.subtasks.reassignCard(row);
      const withRetry = (retry || reassign) &&
        { ...withContext, data: { ...withContext.data, ...(retry && { retry }), ...(reassign && { reassign }) } };
      // Keep the state and prompt bindings intact when the child record is needed for the full context.
      if (withRetry && rt.writer.measure(withRetry, true) <= rt.writer.maxBytes) card = withRetry;
      else if (rt.writer.measure(withContext, true) <= rt.writer.maxBytes) card = withContext;
    }
    const previous = this.opts.store.item(row.parentThread, row.task);
    if (Bun.deepEquals(previous, card)) return;
    const priorState = previous?.data.state;
    const code = row.state === "blocked_failed" && priorState !== "blocked_failed" ? "dependency_failed"
      : row.state === "requested" && priorState === "blocked" ? "task_dispatched" : undefined;
    rt.writer.atomic(() => {
      rt.writer.write(card);
      if (code) rt.writer.write({
        kind: "notice", item: "ntc_task_" + effectId, run: row.parentRun, status: "completed", ts: row.since,
        data: { level: code === "dependency_failed" ? "warning" : "info", code, task: row.task,
          text: code === "dependency_failed" ? "A prerequisite task failed." : "The prerequisite tasks finished and the task was dispatched." },
      });
    });
  }

  private prunePrivateState(): void {
    const now = this.now();
    this.opts.store.expireFrames(now);
    this.opts.store.pruneCommands(now - SEVEN_DAYS);
    this.taskGrants.prune(now);
    this.subtasks.tick();
    this.flushTaskAdmission();
  }

  private flushTaskAdmission(): void {
    // On restart, the relay may have a revocation that would invalidate the local inbox key.
    if (this.opts.identity.list.frozen || (this.relay && !this.identityReady)) return;
    try {
      this.publishIncomingTaskCards();
      this.wakeTasks();
    } catch (error) {
      // The journal keeps anything that could not be published. Maintenance or reconnect retries it.
      this.log(`task admission publication failed error=${errorName(error)}`);
    }
  }

  private publishIncomingTaskCards(): void {
    const { store, identity } = this.opts;
    const { journal } = this.subtasks;
    if (!journal.nextCard()) return;
    const created = store.atomic(() => {
      let thread = journal.incomingThread();
      // The writer rotation service can resume this queue once a new epoch key is committed.
      if (thread && !identity.canWriteThread(thread)) return false;
      let created = false;
      if (!thread) {
        const descriptor = newThread(identity.account, this.deviceId);
        thread = descriptor.thread;
        const info = { thread, runtime: "bosun", project: INCOMING_TASKS, cwd: "", model: null, mode: "read_only" };
        store.createThread(info, this.now());
        identity.createThreadKey(thread, descriptor.nonce);
        journal.setIncomingThread(thread);
        created = true;
      }
      // Use a transaction-local cursor so a rolled-back append can be retried from the committed head.
      const writer = new ThreadWriter(thread, store, identity, scope => this.uplink.kick(scope));
      if (created) {
        const header = this.header(store.thread(thread)!);
        writer.write({ ...header, data: { ...header.data, purpose: INCOMING_TASKS } });
      }
      for (let next = journal.nextCard(); next; next = journal.nextCard()) {
        writer.write(next.card);
        journal.finishCard(next.id);
      }
      return created;
    });
    if (created && this.identityReady) this.flushGrants();
  }

  private syncThreadClientGrants(): void {
    const { identity, store } = this.opts;
    if (!this.identityReady || this.devPage || identity.list.frozen) return;
    for (const { thread } of store.threads()) {
      if (!store.isImportedThread(thread) && identity.canWriteThread(thread)) identity.grantThreadClients(thread);
    }
  }

  private flushTaskAcks(): void {
    if (!this.identityReady || !this.relay?.connected || this.opts.identity.list.frozen) return;
    const { journal } = this.subtasks;
    for (const { id, effect } of journal.acks()) {
      if (!this.opts.identity.list.isActive(effect.to)) {
        journal.finishEffect(id);
        continue;
      }
      const wire = effect.wire ?? this.opts.identity.buildCommand(effect.to, `cmd_task_ack_${crypto.randomUUID()}`, { op: "task_ack", ...effect.ack });
      if (this.sentTaskAcks.has(wire.id)) continue;
      if (!effect.wire) journal.sealAck(id, { ...effect, wire });
      if (this.sendMailbox(JSON.stringify(wire))) this.sentTaskAcks.add(wire.id);
    }
  }

  private reserveFileRead(sender: string, reserve: number): () => void {
    const store = this.opts.store;
    store.expireFrames(this.now());
    const current = this.fileSpools.get(sender) ?? [];
    const staged = Array.from(this.fileSpools.values()).flat().reduce((sum, bytes) => sum + bytes, 0);
    if (current.length >= 2 || current.reduce((sum, bytes) => sum + bytes, 0) + reserve + store.frameBytes(sender) > SENDER_QUOTA ||
        staged + reserve + store.frameBytes() > WRITER_QUOTA) throw new CommandError("busy");
    current.push(reserve);
    this.fileSpools.set(sender, current);
    return () => {
      current.splice(current.indexOf(reserve), 1);
      if (!current.length) this.fileSpools.delete(sender);
    };
  }

  private clearPrivateSend(): void {
    clearTimeout(this.privateSend?.timer);
    this.privateSend = undefined;
  }

  private checkoutBinding(thread: string, repo: string): CheckoutBinding {
    const { identity: machineIdentity, store, projects } = this.opts;
    const info = store.thread(thread);
    if (info && store.isImportedThread(thread)) throw new CommandError("read_only_thread");
    if (!info || !this.reads.ownsThread(thread) || !machineIdentity.canWriteThread(thread)) throw new CommandError("not_found");
    if (this.reads.ownedRecord(thread, 0, 1)?.data.project === null) throw new CommandError("unknown_project");
    const signed = this.reads.ownedProject(thread);
    const project = signed?.id;
    const registration = project && projects.resolve(project);
    const links = project && projects.list?.().filter(row => row.id === project);
    if (!project || info.project !== project || !registration ||
        !links || links.length !== 1 || links[0]?.path !== registration.path ||
        links[0].remote?.toLowerCase() !== "github.com/" + repo) throw new CommandError("not_found");
    // Every checkout from an attached thread would switch the branch of a worktree it does not own (§5.6.3).
    if (this.workspaces.attached(thread) && signed?.path === undefined) throw new CommandError("conflict");
    try {
      const pin = projects.terminalDirectory?.(project);
      if (projects.terminalDirectory && (!pin || pin.path !== registration.path || !verifyDirectoryName(pin))) {
        throw new CommandError("not_found");
      }
      const isolated = this.workspaces.owns(thread);
      if (signed?.path !== (isolated ? undefined : registration.path)) throw new CommandError("not_found");
      const gitDir = join(registration.path, ".git");
      const location = isolated ? this.workspaces.checkoutLocation(thread, project, registration.path)
        : { root: registration.path, gitDir, common: gitDir };
      if (!location || location.root !== info.cwd) throw new CommandError("not_found");
      const paths = [registration.path, location.root, location.gitDir, location.common, join(location.common, "objects")];
      const rootPin = checkoutDirectoryPin(location.root);
      const pins = [...new Set(paths)].map(path => path === location.root ? rootPin : checkoutDirectoryPin(path));
      return { project, ...location, rootPin, pin: JSON.stringify([registration.path, ...pins]) };
    } catch { throw new CommandError("not_found"); }
  }

  private requireCheckoutIdle(thread: string, root: string): void {
    if (!this.drained || this.stopping || !this.recovered.has(thread)) throw new CommandError("busy");
    for (const info of this.opts.store.threads()) {
      if (this.opts.store.isImportedThread(info.thread)) continue;
      // Runtime folder admission requires the recorded cwd to be canonical before dispatch.
      // Do not resolve unrelated stored checkout paths while holding this checkout's lock.
      if ((info.cwd === root || this.workspaces.rootIs(info.thread, root)) &&
          (!this.recovered.has(info.thread) || this.workspaceRuntime(info.thread).active)) {
        throw new CommandError("busy");
      }
    }
  }

  private githubPreviewProject(sender: string, thread: string, target: GitHubTarget): PreviewProject | undefined {
    try {
      const project = this.reads.ownedProject(thread)?.id;
      const epoch = this.opts.identity.threadKeyEpoch(thread);
      const root = this.reads.registeredRoot(thread);
      if (!project || !root || epoch === undefined || !this.reads.allows(sender, { kind: "pr", thread, epoch, root })) return;
      const registered = this.opts.projects.list?.().find(item => item.id === project);
      if (registered?.remote?.toLowerCase() !== `github.com/${target.repo}`) return;
      const checkout = statSync(root, { bigint: true });
      const registration = statSync(registered.path, { bigint: true });
      if (!checkout.isDirectory() || !registration.isDirectory()) return;
      const binding = JSON.stringify([registered.path, String(registration.dev), String(registration.ino), String(checkout.dev), String(checkout.ino)]);
      return { thread, epoch, root, project, binding };
    } catch { return; }
  }

  private githubPreviewProjectMatches(sender: string, project: PreviewProject, target: GitHubTarget): boolean {
    const current = this.githubPreviewProject(sender, project.thread, target);
    return current?.epoch === project.epoch && current.root === project.root &&
      current.project === project.project && current.binding === project.binding;
  }

  private purgeGitHubPreviews(): void {
    this.githubPreviews.purgeInvalid((sender, project, target) => this.githubPreviewProjectMatches(sender, project, target));
  }

  private allowsPrivateReply(sender: string, scope: ReadScope): boolean {
    if (this.opts.store.deletionFenced(scope.thread)) return false;
    if (scope.kind === "pr_checkout") {
      try {
        this.opts.identity.list.requireOpen();
        this.opts.identity.list.approver(sender);
        return Bun.deepEquals(this.checkoutBinding(scope.thread, scope.repo), scope.binding);
      } catch { return false; }
    }
    if (scope.kind === "handoff") {
      const { store, identity } = this.opts;
      const local = scope.writer === this.deviceId;
      return !identity.list.frozen && identity.list.isActive(sender) && identity.list.get(sender)?.role === "client" &&
        identity.list.isActive(scope.writer) && !!store.thread(scope.thread) && identity.canWriteThread(scope.thread) &&
        !store.deletionFenced(scope.child) && (!local || !!store.thread(scope.child));
    }
    if (scope.kind !== "github_preview") return this.reads.allows(sender, scope);
    return this.now() < scope.expiresAt && this.now() < scope.until &&
      this.githubPreviewProjectMatches(sender, scope, scope.target);
  }

  private queuePrivateReply(sender: string, id: string): boolean {
    if (this.stopping || !this.identityReady || this.privateSend || !this.relay?.connected) return false;
    const next = this.opts.store.nextPrivateReply(sender, id);
    if (!next || !this.sendMailbox(next.text)) return false;
    const timer = setTimeout(() => this.relay?.reset("private reply enqueue timeout"), PRIVATE_SEND_TIMEOUT);
    timer.unref();
    this.privateSend = { id: next.id, timer };
    return true;
  }

  private flushPrivateReplies(skipped = new Set<string>()): void {
    if (this.stopping || !this.identityReady || this.privateSend || !this.relay?.connected) return;
    const store = this.opts.store;
    store.expireFrames(this.now());
    const entries = store.pendingPrivateReplies();
    // A reply that depends on state held elsewhere is checked there before every enqueue and replay.
    const remote = (scope: ReadScope) => scope.kind === "github_preview" || scope.kind === "handoff" && scope.writer !== this.deviceId;
    const preview = entries.find(({ sender, id, scope }) => remote(scope) && !skipped.has(id) && this.allowsPrivateReply(sender, scope));
    for (const { sender, id, scope } of entries) {
      if (!remote(scope) && this.allowsPrivateReply(sender, scope) && this.queuePrivateReply(sender, id)) return;
    }
    if (this.checkingPreviewReply || !preview || preview.scope.kind !== "github_preview" && preview.scope.kind !== "handoff") return;
    this.checkingPreviewReply = true;
    const { sender, id, scope } = preview;
    const session = this.session;
    const allowed = () => session === this.session && !this.stopping && this.allowsPrivateReply(sender, scope);
    // The account service confirms the child's history was not deleted, as remote recall does.
    const checked = scope.kind === "handoff"
      ? threadLive(scope.child, scope.writer, {
        identity: this.opts.identity, signal: this.carryAbort.signal, ...(this.opts.relay && { relay: this.opts.relay }),
      })
      : this.githubPreviews.canDeliver(scope as Extract<ReadScope, { kind: "github_preview" }>, allowed);
    void checked.then(valid => {
      this.checkingPreviewReply = false;
      if (valid && allowed() && this.queuePrivateReply(sender, id)) return;
      skipped.add(id);
      this.flushPrivateReplies(skipped);
    }).catch(() => { this.checkingPreviewReply = false; });
  }

  private recoverCommand(thread: string, progress: Exclude<CommandProgress, { kind: "thread_create" }>): CommandDisposition {
    if (progress.kind === "final") return progress.result;
    if (progress.kind === "file_read" || progress.kind === "pr_read" || progress.kind === "github_preview") return { outcome: "rejected", reason: "unavailable" };
    if (progress.kind === "mcp_oauth") return { outcome: "rejected", reason: "oauth_unavailable" };
    if (progress.kind === "scratch_remove") return { outcome: "indeterminate", reason: "delivery_unknown", thread };
    if (progress.kind === "thread_delete") return { outcome: "indeterminate", reason: "delivery_unknown", thread };
    if (progress.kind === "pr_checkout") return { outcome: "indeterminate", reason: "delivery_unknown", thread };
    if (progress.kind === "pr_merge") return { outcome: "indeterminate", reason: "delivery_unknown" };
    const info = this.opts.store.thread(thread);
    return info ? this.runtime(info).recoverHandoff(progress) : { outcome: "indeterminate", reason: "delivery_unknown" };
  }

  /** Persist the sealed reply before acknowledging. A missing outbox row is reconstructed from command_progress. */
  private finishCommand(id: string, sender: DeviceInfo, digest: string, op: string, thread: string, result: CommandDisposition, payload?: PrivateReply): boolean {
    const logId = isBoundedLogId(id) ? id : "unknown";
    let reply;
    try {
      reply = this.result(id, sender, { ...result, ...(thread && !payload ? { thread } : {}) });
      if (Buffer.byteLength(JSON.stringify(reply)) > MAX_ENVELOPE_BYTES) {
        result = { outcome: "rejected", reason: "too_large" };
        payload = undefined;
        reply = this.result(id, sender, result);
      }
    } catch (error) {
      this.log(`command result not built id=${logId} code=${error instanceof ProtocolError ? relayLogCode(error.code) : "unknown"}`);
      return false;
    }
    const sealed = JSON.stringify(reply);
    const record = () => this.opts.store.recordCommand({
      sender: sender.device, id, digest,
      ...(thread && op !== THREAD_DELETE && !SCRATCH_DIRECTORY_OPS.has(op) && { thread }),
      outcome: result.outcome === "accepted" ? `accepted:${result.disposition}` : `${result.outcome}:${result.reason}`,
      resultId: reply.id, result: sealed,
    }, this.now(), payload);
    const durable = op === PR_CHECKOUT || op === PROJECT_REMOVE || op === THREAD_DELETE || op === CODEX_RESET_CREDIT_DETAILS ||
      // The sealed excerpt and its two-thread read scope are one disposition, durable before the acknowledgement (§5.5.1).
      op === "task_handoff_preview";
    if (durable) this.opts.store.durable(record);
    else record();
    this.log(`command id=${logId} op=${durable || isFileOperation(op) || isPrReadOperation(op) || isGitHubPreviewOp(op) || PR_MERGE_OPERATIONS.has(op) || CLIENT_OPS.has(op) || FORK_CLIENT_OPS.has(op) || WORKSPACE_CLIENT_OPS.has(op) || SECRET_OPS.has(op) || SCRATCH_DIRECTORY_OPS.has(op) || MACHINE_SETTINGS_NETWORK_OPS.has(op) || TASK_POLICY_CLIENT_OPS.has(op) || op === RECALL_GRANT || op === "task_spawn" || op === "task_cancel" || op === "task_retry" || op === "task_handoff_preview" || op === CAPTURE_REF || op === "read_ref" || op === "project_add" || op === "project_folders" || op === "project_folder_add" || op === "task_ack" || op === "task_peer_send" || op === TERMINAL_POLICY_SET || op === RUNTIME_BILLING_SET || op === RUNTIME_UPDATE_CHECKS_SET || op === "quota_refresh" || op === "runtime_refresh" || op === "usage_history_import" ? op : "unknown"} from=${sender.device} outcome=${result.outcome}${result.reason ? `:${result.reason}` : ""}`);
    if (payload) this.flushPrivateReplies();
    else this.sendBacklog([sealed]);
    return true;
  }

  /** The sealed `command_result` for one command, signed by this machine, to the sender's mailbox (§5.5). */
  private result(commandId: string, to: DeviceInfo, body: CommandDisposition) {
    const ref = { from: to.device, to: this.deviceId, id: commandId };
    const full = { op: "command_result", replyTo: commandId, ...body, at: this.now() };
    return this.opts.identity.buildCommand(to.device, resultCommandId(ref), full);
  }

  private async applySecret(body: { op: string; [key: string]: unknown }, ctx: CommandContext): Promise<ApplyResult> {
    if (!this.secrets) throw new CommandError("stale_secret");
    if (typeof body.thread === "string" && this.opts.store.thread(body.thread) &&
        (!this.recovered.has(body.thread) || !this.opts.identity.canWriteThread(body.thread))) {
      throw new CommandError("busy");
    }
    const result = {
      outcome: "accepted", disposition: "applied",
      ...(typeof body.item === "string" ? { item: body.item } : {}),
    } as const;
    const applied = await this.secrets.applyAuthorized(body, ctx.from, write => {
      this.opts.store.atomic(() => {
        ctx.persist({ kind: "final", result });
        write();
      });
    }, card => {
      // The runtime may have saved its own credential before a crash. Resume from the intent without running it again.
      ctx.persist({ kind: "handoff", accepted: { ...result, ...(card.run ? { run: card.run } : {}) } });
    });
    if (!applied.ok) throw new CommandError(applied.code);
    return result;
  }

  private async apply(body: Exclude<CommandBody, { op: "thread_create" | "thread_continue_import" | "thread_fork" }>, ctx: CommandContext): Promise<ApplyResult> {
    const switching = body.op === "thread_runtime_switch";
    if (switching && this.runtimePrefs.snapshot().disabled.includes(body.runtime)) throw new CommandError("runtime_unavailable");
    const settling = body.op === "thread_fork_seed_settle";
    const artifactOp = body.op === "artifact_reply" || body.op === "artifact_delete";
    if (body.thread === this.subtasks.journal.incomingThread()) throw new CommandError(switching ? "closed" : "not_found");
    if ((switching || artifactOp) && this.opts.store.isImportedThread(body.thread)) throw new CommandError("read_only_thread");
    const existing = this.threads.get(body.thread);
    const info = existing ? null : this.opts.store.thread(body.thread);
    if (!existing && !info) {
      const author = (body.op === "limit_resume" || body.op === "session_restart" || switching || artifactOp || settling) ? this.opts.store.lastEnvelope(body.thread)?.author : undefined;
      throw new CommandError(author && author !== this.deviceId ? "not_target" : "unknown_thread");
    }
    if (!this.opts.identity.canWriteThread(body.thread)) {
      throw new CommandError(body.op === "session_restart" || switching || artifactOp || settling ? "not_target" : "busy");
    }
    if (this.opts.store.scratchRemoval(body.thread) && (body.op === "send" || body.op === "queue_edit" || body.op === "artifact_reply")) {
      throw new CommandError("unavailable");
    }
    if (body.op === "send" && this.runtimePrefs.snapshot().disabled.includes((existing?.info ?? info!).runtime)) throw new CommandError("runtime_unavailable");
    const runtime = existing ?? this.runtime(info!);
    if ((body.op === "send" || artifactOp) && !this.recovered.has(body.thread) && this.recoveryFailed.has(body.thread)) {
      await this.recoverWritableThread(runtime, this.opts, true);
      ctx.reauthorize?.();
    }
    using reservation = this.reserveRuntimeProject(runtime.info);
    if (!this.recovered.has(body.thread)) throw new CommandError("busy");
    if (this.workspaces.blocked(body.thread)) throw new CommandError("closed");
    return await runtime.apply(body, ctx);
  }

  private async createThread(body: Extract<CommandBody, { op: "thread_create" }>, persist: CommandContext["persist"], session: number): Promise<boolean> {
    if (body.thread === this.subtasks.journal.incomingThread()) throw new CommandError("not_found");
    const { store, identity } = this.opts;
    if (identity.list.frozen) throw new CommandError("fork");
    if (this.runtimePrefs.snapshot().disabled.includes(body.runtime)) throw new CommandError("runtime_unavailable");
    const modeCap = this.opts.openAdapter.permissionModeCap?.(body.runtime);
    if ((body.mode === "auto_edit" || body.mode === "full_access") &&
        (!modeCap || effectiveMode(body.mode, modeCap) !== body.mode)) {
      throw new CommandError("unsupported_setting");
    }
    if (identity.threadIdFor(body.nonce) !== body.thread) throw new CommandError("bad_thread_id");
    using reservation = body.project && this.retirement ? this.retirement.reserve(body.project, "runtime") : undefined;
    const selection = {
      ...(body.model !== undefined && { model: body.model }),
      ...(body.effort !== undefined && { effort: body.effort }),
      ...(body.fast !== undefined && { fast: body.fast }),
    };
    const workspaceRequest = body.workspace === "worktree"
      ? commandDigest({
          source: "client", project: body.project, runtime: body.runtime, mode: body.mode,
          ...selection, model: body.model ?? null, base: body.base ?? null, ...(body.profile !== undefined && { profile: body.profile }),
        })
      : null;
    const attachRequest = body.workspace === "attach"
      ? commandDigest({
          source: "client", project: body.project, runtime: body.runtime, mode: body.mode,
          ...selection, model: body.model ?? null, attach: body.worktree, ...(body.profile !== undefined && { profile: body.profile }),
        })
      : null;
    const existing = store.preparedThread(body.thread) ?? store.thread(body.thread);
    if (existing) {
      if (("nonce" in existing && (existing.continuation || existing.fork)) || store.importContinuation(body.thread) ||
          store.forkIntent(body.thread)) throw new CommandError("thread_exists");
      const creation = ("nonce" in existing ? existing.creation?.selection : store.threadSettings(body.thread)?.creation)
        ?? (existing.model === null ? {} : { model: existing.model });
      let creationRuntime = existing.scratch?.creationRuntime ?? store.item(body.thread, "itm_thread")?.data.runtime ?? existing.runtime;
      let sameProfile = true;
      if (profilesEnforced()) {
        // Compare against the intent stored when the creation was signed, never the current header. A record committed
        // before profiles were recorded keeps the earlier comparison and matches only a create without a profile.
        const recorded = "nonce" in existing
          ? { runtime: existing.scratch?.creationRuntime ?? existing.runtime, profile: existing.profile ?? null }
          : store.profiles?.creation(body.thread) ?? { runtime: creationRuntime, profile: null };
        creationRuntime = recorded.runtime;
        sameProfile = recorded.profile === (body.profile ?? null);
      }
      const same = sameProfile && existing.project === body.project && creationRuntime === body.runtime &&
        creation.model === selection.model && creation.effort === selection.effort && creation.fast === selection.fast &&
        ("nonce" in existing ? existing.mode : store.creationPermissionMode(existing)) === body.mode && (!("nonce" in existing) || existing.nonce === body.nonce);
      // A rejected attach keeps its intent in the preparation; its row is gone.
      const intent = workspaceRequest ?? attachRequest;
      const sameIntent = "nonce" in existing && existing.attach ? existing.attach.request === intent
        : this.workspaces.matches(body.thread, intent);
      if (!same || !sameIntent) throw new CommandError("thread_exists");
      if (body.project === null && store.scratchRemoval(body.thread)) throw new CommandError("unavailable");
      if (!("nonce" in existing)) {
        if (existing.project === null && !this.scratchValid(existing)) throw new CommandError("unavailable");
        return true;
      }
      if (existing.rejected) throw new CommandError(existing.rejected);
      persist({ kind: "thread_create" });
      return await this.completePreparedThread(existing, session);
    }
    if (profilesEnforced()) this.admitCreateProfile(body);
    if (body.project === null) {
      if (!this.workspaces.matches(body.thread, null)) throw new CommandError("thread_exists");
      if (!this.scratch) throw new CommandError("unsupported_op");
      if (!this.scratch.available()) throw new CommandError("unavailable");
      const settings = resolveSettings(this.models(body.runtime), selection);
      const token = crypto.getRandomValues(new Uint8Array(32));
      let cwd: string;
      try { cwd = this.scratch.path(body.thread, token); }
      catch { throw new CommandError("unavailable"); }
      return await this.prepareGenesis({
        thread: body.thread, nonce: body.nonce, runtime: body.runtime, project: null, cwd,
        model: settings.model, mode: body.mode, createdAt: this.now(), creation: { selection, settings },
        ...(body.profile !== undefined && { profile: body.profile as ProfileId }),
        scratch: { token: b64u(token), creationRuntime: body.runtime },
      }, persist, session, false);
    }
    const project = this.opts.projects.resolve(body.project);
    if (!project) throw new CommandError("unknown_project");
    const settings = resolveSettings(this.models(body.runtime), selection);
    if (!workspaceRequest && !this.workspaces.matches(body.thread, null)) throw new CommandError("thread_exists");
    if (this.opts.projects.folderAccess) {
      await this.verifyProjectFolders(project.id, [project.path]);
      if (this.opts.projects.resolve(project.id)?.path !== project.path) throw new CommandError("unavailable");
    }
    const attached = attachRequest !== null && body.workspace === "attach"
      ? await attachWorktree(this.attachHost(), () => this.workspaces.activeOwner, {
          thread: body.thread, project: project.id, checkout: project.path, worktree: body.worktree, request: attachRequest,
        }) : undefined;
    const cwd = attached?.path ?? (workspaceRequest
      ? await this.workspaces.reserve(body.thread, project.id, project.path, body.base, workspaceRequest) : project.path);
    const info: PreparedThread = {
      thread: body.thread, nonce: body.nonce, runtime: body.runtime, project: project.id,
      cwd, model: settings.model, mode: body.mode, createdAt: this.now(),
      ...(body.profile !== undefined && { profile: body.profile as ProfileId }),
      creation: { selection, settings },
      ...(attached && body.workspace === "attach" && attachRequest !== null &&
        { attach: { worktree: body.worktree, request: attachRequest } }),
    };
    if (!attached) return await this.prepareGenesis(info, persist, session, workspaceRequest !== null);
    // The owner's item says the workspace is held while the thread is still being created.
    this.workspaces.republish(attached);
    try {
      return await this.prepareGenesis(info, persist, session, false);
    } finally {
      // Without a thread or a preparation nothing can complete this attachment.
      if (!store.thread(body.thread) && !store.preparedThread(body.thread)) this.workspaces.releaseAttachment(body.thread);
    }
  }

  /**
   * Create admission for profiles (§5.3): a profile for a runtime without one is `invalid`; a profile runtime needs its
   * own profile and `approval_required` (`unsupported_setting`); a profile this writer does not execute now is
   * `runtime_unavailable`.
   */
  private admitCreateProfile(body: { thread: string; runtime: string; project: string | null; mode: BosunMode; profile?: string }): void {
    const profile = runtimeProfile(body.runtime);
    if (!profile) {
      if (body.profile !== undefined) throw new CommandError("invalid");
      return;
    }
    if (body.profile !== profile || body.mode !== "approval_required") throw new CommandError("unsupported_setting");
    if (!IMPLEMENTED_PROFILES.includes(profile) || !this.profileMachine.enabled(profile)) throw new CommandError("runtime_unavailable");
    if (can(body.runtime, "runtimeGate")) {
      // An outdated, unparsable or quarantined version, a missing CLI or a signed-out one cannot run.
      if (this.agyUnavailable()) throw new CommandError("runtime_unavailable");
      // The Antigravity CLI cannot enforce Bosun approval rules: any applicable deny or ask rule refuses it.
      const rules = body.project === null ? [] : this.approvalRules.list({ thread: body.thread, project: body.project, session: "" });
      if (restrictiveRules(rules)) throw new CommandError("unsupported_setting");
    }
  }

  /**
   * Why the Antigravity CLI cannot run on this machine now (§10.5), from the latest inventory and the shared state:
   * not installed, an outdated, unparsable or quarantined reported version, or signed out.
   */
  private agyUnavailable(): Failure | undefined {
    const state = this.opts.openAdapter.agy;
    const row = this.opts.discovery?.inventory.inventory().find(entry => entry.id === AGY.id);
    if (!state || !row?.installed) return AGY_NOT_INSTALLED;
    const gate = state.versionGate(row.version);
    if (gate) return gate.failure;
    if (row.login === "logged_out") return AGY_SIGNED_OUT;
    return;
  }

  /** A committed approval rule change reaches every open thread, so an adapter that cannot enforce it stops in time. */
  private approvalRulesChanged(): void {
    for (const runtime of this.threads.values()) {
      try { runtime.rulesChanged(); } catch { /* Every thread is told. */ }
    }
  }

  private async continueImport(
    body: Extract<CommandBody, { op: "thread_continue_import" }>, persist: CommandContext["persist"], session: number,
  ): Promise<boolean> {
    const { store, identity, projects } = this.opts;
    if (identity.threadIdFor(body.nonce) !== body.thread) throw new CommandError("bad_thread_id");
    using destination = this.retirement?.reserve(body.project, "import");
    using sourceReservation = this.reserveImportSource(body.sourceThread);
    const prepared = store.preparedThread(body.thread);
    if (prepared || store.thread(body.thread)) {
      const sealed = prepared?.continuation?.sealed ?? store.importContinuation(body.thread);
      if (!sealed) throw new CommandError("thread_exists");
      const intent = openContinuation(identity.machine, body.thread, sealed);
      if (intent.nonce !== body.nonce || intent.sourceThread !== body.sourceThread ||
          intent.method !== body.method || intent.project !== body.project) throw new CommandError("thread_exists");
      if (!prepared) return true;
      if (prepared.rejected) throw new CommandError(prepared.rejected);
      persist({ kind: "thread_create" });
      return await this.completePreparedThread(prepared, session);
    }
    const source = importedSource(store, identity, body.sourceThread);
    // An imported history continues only in a runtime that needs no execution profile.
    if (profilesEnforced() && !can(source.runtime, "nativeHistory")) throw new CommandError("runtime_unavailable");
    const project = projects.resolve(body.project);
    if (!project) throw new CommandError("unknown_project");
    const location = this.locateImportWorkspace(source.cwd, project);
    if (!location.cwd || location.cwd !== source.cwd || !location.project) throw new CommandError("unavailable");
    if (location.project.id !== body.project) throw new CommandError("unknown_project");
    const workspace = pinNativeHistoryWorkspace(location);
    const registered = projects.terminalDirectory?.(body.project);
    if (!workspace || (registered && !sameTerminalDirectory(registered, workspace.registration))) throw new CommandError("unavailable");
    const runtime = this.opts.discovery?.inventory.inventory().find(entry => entry.id === source.runtime);
    if (this.opts.discovery && (!runtime?.installed || runtime.login === "logged_out" ||
        (!runtime.health.ok && runtime.health.failure?.class !== "unknown"))) throw new CommandError("runtime_unavailable");
    if (!this.workspaces.matches(body.thread, null)) throw new CommandError("thread_exists");
    const settings = resolveSettings(this.models(source.runtime), {});
    // §5.2: refuse a directory inside an attached worktree, and keep one from being attached around this one.
    using _pin = this.workspaces.continuations.hold(body.thread, workspace.cwd.path);
    const continuation = body.method === "native"
      ? await this.prepareNativeImport(body, source, workspace, settings.model)
      : prepareImportContext(store, identity, this.writer(source.thread), { ...body, workspace });
    const mode = effectiveMode("approval_required",
      this.opts.openAdapter.creationModeCap?.() ?? this.opts.openAdapter.permissionModeCap?.(source.runtime) ?? "approval_required");
    const info: PreparedThread = {
      thread: body.thread, nonce: body.nonce, runtime: source.runtime, project: body.project,
      cwd: location.cwd, model: settings.model, mode, createdAt: this.now(),
      creation: { selection: {}, settings }, continuation,
    };
    return await this.prepareGenesis(info, persist, session, false);
  }

  private openFork(thread: string, sealed: string): PreparedFork {
    return openForkState<PreparedFork>(this.opts.identity.machine, thread, sealed);
  }

  /** `thread_fork` (§*Thread fork*): checks F2 to F14 in order. Authority is fixed at the synchronous prepare commit. */
  private async forkThread(body: ThreadForkCommand, persist: CommandContext["persist"], session: number): Promise<boolean> {
    const { store, identity, projects } = this.opts;
    if (body.thread === this.subtasks.journal.incomingThread()) throw new CommandError("not_found");
    if (identity.list.frozen) throw new CommandError("fork");
    if (identity.threadIdFor(body.nonce) !== body.thread) throw new CommandError("bad_thread_id");
    // The destination answers before any current state is read, so a completed or rejected intent replays unchanged.
    if (store.deletionFenced(body.thread)) throw new CommandError("thread_exists");
    const intent = forkIntent(body);
    const prepared = store.preparedThread(body.thread);
    if (prepared || store.thread(body.thread)) {
      const saved = prepared ? prepared.fork && this.openFork(body.thread, prepared.fork.sealed).intent
        : (sealed => sealed ? openForkState<ForkIntent>(identity.machine, body.thread, sealed) : undefined)(store.forkIntent(body.thread));
      if (!saved || !sameForkIntent(saved, intent)) throw new CommandError("thread_exists");
      if (!prepared) return true;
      if (prepared.rejected) throw new CommandError(prepared.rejected);
      persist({ kind: "thread_create" });
      return await this.completePreparedThread(prepared, session);
    }
    if (body.method !== "context") throw new CommandError("unavailable");
    const projectId = this.forkSource(body).source.project!;
    using reservation = this.retirement?.reserve(projectId, "runtime");
    const project = projects.resolve(projectId);
    if (!project) throw new CommandError("unknown_project");
    if (projects.folderAccess) {
      await this.verifyProjectFolders(project.id, [project.path]);
      if (projects.resolve(project.id)?.path !== project.path) throw new CommandError("unavailable");
    }
    this.admitFork(body, this.forkSource(body).source);
    const workspaceRequest = body.workspace === "worktree"
      ? commandDigest({ source: "fork", project: project.id, intent }) : null;
    if (!workspaceRequest && !this.workspaces.matches(body.thread, null)) throw new CommandError("thread_exists");
    const cwd = workspaceRequest
      ? await this.workspaces.reserve(body.thread, project.id, project.path, body.base, workspaceRequest) : project.path;
    const directory = this.forkSource(body).source.cwd;
    const changesNotCopied = cwd === directory ? false : await this.forkSourceChanges(body.sourceThread, directory);

    // The final snapshot. Nothing awaits from here to the prepare commit.
    const { source, cut } = this.forkSource(body);
    if (source.project !== project.id || projects.resolve(project.id)?.path !== project.path) throw new CommandError("unavailable");
    this.admitFork(body, source);
    const route = forkRoute(store, source);
    const workspace = workspaceRequest ? "worktree" : cwd === source.cwd ? "same" : "checkout";
    const estimator = this.threads.get(source.thread)?.currentAdapter ?? undefined;
    const { seed, empty } = forkSeedContent(store, source.thread, cut.kept, workspace,
      text => withinContextBudget(estimator, text));
    const fork: PreparedFork = {
      intent, kept: cut.kept, seed, empty, workspace, changesNotCopied, route, sourceMode: source.mode,
      lineage: { sourceThread: source.thread, anchor: body.item, through: cut.through, method: "context",
        seed: cut.through === null ? "none" : "excerpt" },
    };
    const settings: RunSettings = { model: route.settingsModel, effort: route.effort as RunSettings["effort"], fast: route.fast };
    const profile = profilesEnforced() ? body.profile as ProfileId | undefined : undefined;
    const info: PreparedThread = {
      thread: body.thread, nonce: body.nonce, runtime: source.runtime, project: project.id, cwd,
      model: settings.model, mode: body.mode, createdAt: this.now(), ...(profile !== undefined && { profile }),
      creation: { selection: {
        ...(settings.model !== null && { model: settings.model }), ...(settings.effort !== null && { effort: settings.effort }),
        ...(settings.fast && { fast: true }),
      }, settings },
      fork: { sealed: sealForkState(identity.machine, body.thread, fork) },
    };
    return await this.prepareGenesis(info, persist, session, workspaceRequest !== null);
  }

  /** F5 to F9: the source and the cut, from current state. */
  private forkSource(body: ThreadForkCommand): { source: ThreadInfo; cut: ReturnType<typeof resolveForkCut> } {
    const { store, identity } = this.opts;
    const source = store.thread(body.sourceThread);
    if (!source) {
      const author = store.lastEnvelope(body.sourceThread)?.author;
      throw new CommandError(author && author !== this.deviceId ? "not_target" : "unknown_thread");
    }
    if (!identity.canWriteThread(source.thread)) throw new CommandError("not_target");
    if (store.isImportedThread(source.thread)) throw new CommandError("read_only_thread");
    if (store.item(source.thread, "itm_thread")?.data.parent || source.scratch || source.project === null ||
        source.thread === this.subtasks.journal.incomingThread()) throw new CommandError("unsupported_target");
    if (store.deletionFenced(source.thread) || this.workspaces.blocked(source.thread)) throw new CommandError("closed");
    if (!this.recovered.has(source.thread)) throw new CommandError("busy");
    if (runtimeEpochOf(store, source.thread) !== body.expectedRuntimeEpoch) throw new CommandError("stale_runtime");
    return { source, cut: resolveForkCut(store, source.thread, body.item) };
  }

  /** F11 and F12: the runtime is usable, the mode narrows and the profile is freshly consented. */
  private admitFork(body: ThreadForkCommand, source: ThreadInfo): void {
    const runtime = this.opts.discovery?.inventory.inventory().find(entry => entry.id === source.runtime);
    if (this.opts.discovery && (!runtime?.installed || runtime.login === "logged_out" ||
        (!runtime.health.ok && runtime.health.failure?.class !== "unknown"))) throw new CommandError("runtime_unavailable");
    if (this.forkModeWider(body.mode, source)) throw new CommandError("unsupported_setting");
    if (profilesEnforced()) this.admitCreateProfile({ thread: body.thread, runtime: source.runtime, project: source.project,
      mode: body.mode, ...(body.profile !== undefined && { profile: body.profile }) });
  }

  private forkModeWider(mode: BosunMode, source: ThreadInfo): boolean {
    const cap = this.opts.openAdapter.permissionModeCap?.(source.runtime);
    return modeRank(mode) > modeRank(source.mode as BosunMode) ||
      ((mode === "auto_edit" || mode === "full_access") && (!cap || effectiveMode(mode, cap) !== mode));
  }

  /** The genesis recheck of a prepared fork. Synchronous: it runs inside the genesis transaction. */
  private revalidateFork(info: PreparedThread): ResultReason | undefined {
    const { store, projects } = this.opts;
    const fork = this.openFork(info.thread, info.fork!.sealed);
    const source = store.thread(fork.intent.sourceThread);
    if (!source || store.deletionFenced(source.thread)) return "closed";
    if (runtimeEpochOf(store, source.thread) !== fork.intent.expectedRuntimeEpoch ||
        !sameForkRoute(forkRoute(store, source), fork.route)) return "stale_runtime";
    if (this.forkModeWider(info.mode as BosunMode, source)) return "unsupported_setting";
    if (profilesEnforced() && info.profile !== undefined) {
      try {
        this.admitCreateProfile({ thread: info.thread, runtime: info.runtime, project: info.project, mode: info.mode as BosunMode,
          profile: info.profile });
      } catch (error) {
        if (error instanceof CommandError) return resultReason(error.code);
        throw error;
      }
    }
    if (info.project === null || !projects.resolve(info.project)) return "project_removed";
  }

  private reserveImportSource(thread: string): Disposable | undefined {
    if (!this.retirement) return;
    const project = verifiedImportProject(this.opts.store, this.opts.identity, thread);
    return project ? this.retirement.reserve(project, "import") : undefined;
  }

  private runtimeProjectMatches(info: ThreadInfo, repairGenesis = false): boolean {
    try {
      const sealed = this.opts.store.importContinuation(info.thread);
      if (repairGenesis && !this.opts.store.log.head(info.thread) && !sealed && info.project) {
        const checkout = this.opts.projects.resolve(info.project)?.path;
        return !!checkout && this.workspaces.recordedRoot(info.thread, checkout) === info.cwd;
      }
      if (this.reads.ownedProject(info.thread)?.id !== info.project) return false;
      if (sealed && info.project) {
        const intent = openContinuation(this.opts.identity.machine, info.thread, sealed);
        const registered = this.opts.projects.resolve(info.project);
        return !!registered && intent.project === info.project && intent.workspace?.cwd.path === info.cwd &&
          intent.workspace.registration.path === registered.path;
      }
      const signed = this.reads.ownedProject(info.thread);
      const checkout = signed && this.opts.projects.resolve(signed.id)?.path;
      return !!signed && !!checkout && signed.path === (this.workspaces.bound(info.thread) ? undefined : checkout) &&
        this.workspaces.recordedRoot(info.thread, checkout) === info.cwd;
    } catch {
      return false;
    }
  }

  /** Whether a fork's source has changes the fork leaves behind. A thread bound to a worktree is read only in its
   * verified directory, and the answer is discarded if the directory changed meanwhile (§5.11). */
  private async forkSourceChanges(thread: string, directory: string): Promise<boolean | "unknown"> {
    const bound = this.workspaces.bound(thread);
    const root = bound ? this.workspaces.verifiedRoot(thread, "read") : undefined;
    if (bound && root?.path !== directory) return "unknown";
    const changed = await workspaceStatus(directory, workspaceGit(directory))
      .then(status => status.modified + status.untracked > 0, () => "unknown" as const);
    return root && !this.workspaces.unchanged(root) ? "unknown" : changed;
  }

  private attachHost(): ListingHost {
    const { store, projects, home } = this.opts;
    return {
      home, store, projects, workspaces: this.workspaces,
      deleted: thread => store.deletionFenced(thread) ||
        !!store.log.db.query("SELECT 1 FROM thread_delete_workspace WHERE thread = ?").get(thread),
      committed: thread => !!store.thread(thread),
      threads: () => store.threads().filter(info => !store.deletionFenced(info.thread) && !store.isImportedThread(info.thread))
        .map(info => ({ thread: info.thread, cwd: info.cwd })),
    };
  }

  private async listWorkspaces(project: string) {
    using reservation = this.retirement?.reserve(project, "runtime");
    const registration = this.opts.projects.resolve(project);
    if (!registration) throw new CommandError("unknown_project");
    if (this.opts.projects.folderAccess) {
      await this.verifyProjectFolders(project, [registration.path]).catch(error => {
        throw error instanceof CommandError && error.code === "not_found" ? new CommandError("unavailable") : error;
      });
    }
    return await listProjectWorkspaces(this.attachHost(), project, registration.path);
  }

  /** The directory a thread's file reads use. A bound thread's is verified now and carries its identity. */
  private readRoot(thread: string): { path: string; identity?: DirectoryIdentity } | undefined {
    // Verified before anything else looks: the registration check verifies again, and must not supply the identity.
    const bound = this.workspaces.bound(thread);
    const verified = bound ? this.workspaces.verifiedRoot(thread, "read") : undefined;
    const path = this.reads.registeredRoot(thread);
    if (!path) return;
    if (!bound) return { path };
    return verified?.path === path ? { path, identity: verified.identity } : undefined;
  }

  private prWatcherRoot(thread: string): string | undefined {
    const binding = this.reads.ownedProject(thread);
    const checkout = binding && this.opts.projects.resolve(binding.id)?.path;
    if (checkout && binding.path === (this.workspaces.bound(thread) ? undefined : checkout)) {
      return this.workspaces.bound(thread) ? this.workspaces.verifiedRoot(thread, "watch")?.path : checkout;
    }
  }

  private async verifyRuntimeFolder(info: ThreadInfo, background?: ThreadRuntime): Promise<void> {
    if (!info.project) {
      await this.verifyProjectFolders(null, [info.cwd]);
      return;
    }
    const checkout = this.opts.projects.resolve(info.project)?.path;
    if (!checkout) throw new CommandError("unknown_project");
    if (this.workspaces.attached(info.thread)) return this.verifyAttachedFolder(info, info.project, checkout);
    const checking = this.verifyProjectFolders(info.project, [...new Set([checkout, info.cwd])]);
    const probes = await (background ? this.recoveryFolderCheck(background, checking) : checking);
    const verified = await this.workspaces.verifyRuntimeRoot(info.thread, checkout).catch(error => {
      if (error instanceof ProtocolError && (error.code === "not_readable" || error.code === "busy")) {
        throw new CommandError(error.code);
      }
      throw error;
    });
    if (!verified ||
        this.opts.projects.resolve(info.project)?.path !== checkout) throw new CommandError("unavailable");
    const root = probes.find(probe => probe.status === "ready" && probe.directory.path === info.cwd);
    if (root?.status === "ready") this.workspaces.recordRoot(info.thread, root.directory);
  }

  /** Budget only the read-only probes on the shared startup queue. No recovery writes,
   * reservations or verified roots can outlive that queue. An explicit send still runs
   * the full check, sharing any pending open via scheduleFolderProbe. */
  private async recoveryFolderCheck<T>(rt: ThreadRuntime, checking: Promise<T>): Promise<T> {
    const slow = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      slow.reject(new CommandError("busy"));
      // When a slow open eventually succeeds, re-enter the command queue and redo
      // all checks under a fresh reservation. Never trust an old probe after rotation.
      void checking.then(() => {
        if (this.stopping) return;
        this.enqueue(async () => {
          if (this.identityReady && this.threads.get(rt.thread) === rt && this.recoveryFailed.has(rt.thread)) {
            await this.recoverWritableThread(rt, this.opts, true);
          }
        });
      }, () => {});
    }, 200);
    try {
      return await Promise.race([checking, slow.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async verifyAttachedFolder(info: ThreadInfo, project: string, checkout: string): Promise<void> {
    await this.verifyProjectFolders(project, [checkout]);
    const check = await this.workspaces.probeAttachment(info.thread);
    if (check === "replaced" || check === "absent") await this.settleAttachment(info.thread);
    if (check === "denied") throw new CommandError("not_readable");
    if (check !== "verified") throw new CommandError("unavailable");
    const root = this.workspaces.verifiedRoot(info.thread, "runtime");
    if (root?.path !== info.cwd) throw new CommandError("unavailable");
    this.workspaces.recordRoot(info.thread, root.identity);
  }

  /** §5.11 "Missing worktree": end unsent work, record the state and close the thread, once. */
  private async settleAttachment(thread: string): Promise<boolean> {
    const rt = this.threads.get(thread);
    if (!rt || this.stopping || !this.opts.identity.canWriteThread(thread)) return false;
    return await this.workspaces.settleMissing(thread, attachment => {
      rt.writer.atomic(() => {
        setAttachmentState(this.opts.store.log.db, thread, "missing");
        rt.settleMissingWorktree();
        const item = this.opts.store.item(thread, WORKSPACE_ATTACHMENT_ITEM);
        if (item) {
          rt.writer.write({ ...item, ts: this.now(), data: { ...item.data, state: "missing" } });
        }
      }, true);
    });
  }

  /** §5.11: the branch of an attached worktree may move under the thread; its item follows it. */
  private async observeAttachment(thread: string): Promise<void> {
    const rt = this.threads.get(thread);
    const root = this.workspaces.attached(thread) ? this.workspaces.verifiedRoot(thread, "runtime") : undefined;
    if (!rt || !root || !this.opts.identity.canWriteThread(thread)) return;
    const head = await runArgv(projectGit(root.path, ["symbolic-ref", "--quiet", "HEAD"]), { cwd: "/", timeoutMs: 2_000 });
    const branch = head.exitCode === 0 ? head.stdout.trim() : head.exitCode === 1 ? null : undefined;
    // Read by path: discarded if the directory changed meanwhile.
    const item = this.opts.store.item(thread, WORKSPACE_ATTACHMENT_ITEM);
    if (branch === undefined || !item || item.data.branch === branch || !this.workspaces.unchanged(root)) return;
    rt.writer.write({ ...item, ts: this.now(), data: { ...item.data, branch } });
  }

  private probeProjectFolder(path: string) {
    return this.opts.projects.folderAccess?.(path) ??
      probeTerminalDirectory(path, undefined, folderProbeRoot(path, undefined, this.opts.home));
  }

  private async verifyProjectFolders(project: string | null, locations: readonly string[]) {
    const probes = await Promise.all(locations.map(path => this.probeProjectFolder(path)));
    if (probes.some(probe => probe.status === "busy")) {
      this.log(project ? `project folder check busy id=${project}` : "thread cwd check busy");
      throw new CommandError("busy");
    }
    if (probes.some(probe => probe.status === "folder_access" || probe.status === "unavailable")) {
      this.log(project ? `project needs folder access id=${project}` : "thread cwd needs folder access");
      throw new CommandError("not_readable");
    }
    if (probes.some(probe => probe.status === "missing")) throw new CommandError("not_found");
    if (probes.some(probe => probe.status !== "ready")) throw new CommandError("unavailable");
    return probes;
  }

  private reserveRuntimeProject(info: ThreadInfo, repairGenesis = false): Disposable | undefined {
    if (!this.retirement || info.project === null) return;
    const reservation = this.retirement.reserve(info.project, "runtime");
    try {
      if (!this.runtimeProjectMatches(info, repairGenesis)) {
        throw new CommandError(this.opts.store.importContinuation(info.thread) ? "runtime_error" : "unavailable");
      }
      return reservation;
    } catch (error) {
      reservation[Symbol.dispose]();
      throw error;
    }
  }

  private async prepareNativeImport(body: Extract<CommandBody, { op: "thread_continue_import" }>,
    source: ReturnType<typeof importedSource>, workspace: NativeHistoryWorkspace, model: string | null) {
    const { store, identity, openAdapter } = this.opts;
    const billing = this.billingPreferences.admit(source.runtime);
    try {
      if (billing?.mode === "api_key") throw new RuntimeBillingUnavailable();
      const provider = await (source.runtime === CLAUDE.id ? openAdapter.claudeNativeFork?.() : openAdapter.codexNativeFork?.());
      if (!provider) throw new CommandError("unavailable");
      const { thread, nonce, project } = body;
      return await prepareNativeContinuation(store, identity, source, { thread, nonce, project, workspace }, provider, this.now(), model);
    } finally {
      billing?.release();
    }
  }

  private locateImportWorkspace(cwd: string, project: Project) {
    return resolveNativeHistoryGroup(cwd, this.opts.projects.list?.() ?? [project], {
      worktrees: this.workspaces.importRoots(), scratchRoot: this.scratchRoot,
      ...(this.opts.nativeHistoryEnv && { env: this.opts.nativeHistoryEnv }),
    });
  }

  private importApprovalRoot(info: ThreadInfo): (() => string | undefined) | undefined {
    const projectId = info.project;
    if (projectId === null) return;
    const { store, identity, projects } = this.opts;
    const sealed = store.importContinuation(info.thread);
    if (sealed === undefined) return;
    // Pre-pin continuations have no trusted evidence of the directory used at creation.
    // Require a new signed continuation rather than blessing the directory found at recovery.
    let original: NativeHistoryWorkspace | undefined;
    try {
      const intent = openContinuation(identity.machine, info.thread, sealed);
      if (intent.project === info.project && intent.workspace?.cwd.path === info.cwd) original = intent.workspace;
    } catch { /* Unreadable state cannot authorize a provider dispatch. */ }
    return () => {
      try {
        const project = original && projects.resolve(projectId);
        if (!original || !project) return;
        const registered = projects.terminalDirectory?.(projectId);
        if (registered && !sameTerminalDirectory(registered, original.registration)) return;
        const location = this.locateImportWorkspace(info.cwd, project);
        if (location.cwd === original.cwd.path && location.checkout === original.checkout.path &&
            location.project?.id === info.project && location.project.path === original.registration.path &&
            verifyTerminalDirectory(original.registration) &&
            (location.checkout === original.registration.path
              ? sameTerminalDirectory(original.checkout, original.registration) : verifyTerminalDirectory(original.checkout)) &&
            (location.cwd === original.checkout.path
              ? sameTerminalDirectory(original.cwd, original.checkout) : verifyTerminalDirectory(original.cwd))) {
          return original.checkout.path;
        }
      } catch { /* An absent or invalid workspace cannot authorize a provider dispatch. */ }
    };
  }

  private async prepareGenesis(info: PreparedThread, persist: CommandContext["persist"], session: number, worktree: boolean): Promise<boolean> {
    if (this.runtimePrefs.snapshot().disabled.includes(info.runtime)) throw new CommandError("runtime_unavailable");
    const { store, identity } = this.opts;
    try {
      if (this.grantFirst) {
        store.durable(() => {
          if (info.scratch && store.scratchAllocations() >= 64) throw new CommandError("unavailable");
          identity.createThreadKey(info.thread, info.nonce);
          // Validate the header before exposing a grant that reserves the thread at the relay.
          const writer = this.writer(info.thread);
          const bytes = writer.measure(this.header(info));
          if (bytes > writer.maxBytes) throw new RecordTooLargeError(bytes);
          if (info.continuation) this.workspaces.continuations.confirm(info.thread);
          store.prepareThread(info);
          if (info.fork) store.setForkPrepare(info.thread, true);
          persist({ kind: "thread_create" });
        });
        return this.completePreparedThread(info, session);
      }
      // Shared-token development and local-only creation can commit without a relay pin.
      if (worktree) await this.workspaces.provision(info.thread);
      store.atomic(() => {
        const stale = info.fork && this.revalidateFork(info);
        if (stale) throw new CommandError(stale);
        if (info.continuation) this.workspaces.continuations.confirm(info.thread);
        identity.createThreadKey(info.thread, info.nonce);
        this.writeGenesis(info);
        persist({ kind: "final", result: info.continuation ? IMPORT_CONTINUED : THREAD_CREATED });
      });
    } catch (e) {
      if (e instanceof RecordTooLargeError) throw new CommandError("too_large");
      if (e instanceof ProtocolError) throw new CommandError(e.code);
      throw e;
    }
    this.threadCreated(info);
    return true;
  }

  private flushGrants(prepared = this.opts.store.preparedThreads()): void {
    if (!this.identityReady || this.devPage) return;
    const excluded = new Set(prepared.map(t => t.thread));
    for (const grant of this.opts.identity.pendingGrants(excluded,
      scope => this.nativeHistoryActive || !this.opts.store.isNativeImportedThread(scope))) this.relay?.sendText(grant);
  }

  private selfGrantResponse(msg: RelayMessage, outcome: SelfGrantOutcome): void {
    if (msg.v === 0 && msg.key === "k1" && msg.to === this.deviceId && typeof msg.scope === "string") {
      this.selfGrants.get(msg.scope)?.settle(outcome);
    }
  }

  private waitForSelfGrant(thread: string): Promise<SelfGrantOutcome> {
    const inflight = this.selfGrants.get(thread);
    if (inflight) return inflight.response;
    const text = this.opts.identity.pendingGrant(thread, "k1", this.deviceId);
    if (!text) throw new Error("prepared thread has no self-grant");
    const { promise: response, resolve } = Promise.withResolvers<SelfGrantOutcome>();
    const timer = setTimeout(() => {
      this.identityReady = false;
      this.relay?.reset("thread self-grant ACK timeout");
      settle("retry");
    }, SELF_GRANT_TIMEOUT);
    timer.unref();
    const settle = (outcome: SelfGrantOutcome) => {
      clearTimeout(timer);
      this.selfGrants.delete(thread);
      resolve(outcome);
    };
    this.selfGrants.set(thread, { response, settle });
    if (!this.relay?.sendText(text)) settle("retry");
    return response;
  }

  private schedulePreparedRetry(session: number): void {
    if (this.prepareRetry || this.stopping || session !== this.session || !this.identityReady) return;
    const delay = this.prepareRetryDelay;
    this.prepareRetryDelay = Math.min(delay * 2, MAX_PREPARE_RETRY_MS);
    this.prepareRetry = setTimeout(() => {
      this.prepareRetry = undefined;
      this.enqueue(async () => this.resumePreparedThreads(session));
    }, delay);
    this.prepareRetry.unref();
  }

  private async resumePreparedThreads(session: number, prepared = this.opts.store.preparedThreads()): Promise<void> {
    for (const thread of prepared) {
      if (this.stopping || session !== this.session || !this.identityReady || this.opts.identity.list.frozen) return;
      if (thread.rejected) continue;
      try {
        using reservation = thread.project && this.retirement
          ? this.retirement.reserve(thread.project, thread.continuation ? "import" : "runtime") : undefined;
        using source = thread.continuation ? this.reserveImportSource(thread.continuation.sourceThread) : undefined;
        await this.completePreparedThread(thread, session);
      } catch (error) {
        this.log(`thread creation paused thread=${thread.thread} error=${errorName(error)}`);
        this.schedulePreparedRetry(session);
      }
    }
  }

  private scratchValid(info: Pick<ThreadInfo, "thread" | "cwd" | "scratch">, budget = false): boolean {
    const { scratch } = info;
    if (this.opts.store.scratchRemoval(info.thread)) return false;
    if (!this.scratch || !scratch?.pin || scratch.pin.path !== info.cwd) return false;
    try {
      const token = fromB64u(scratch.token);
      return budget ? this.scratch.hasBudget(info.thread, token, scratch.pin) :
        this.scratch.validate(info.thread, token, scratch.pin);
    } catch { return false; }
  }

  private ownsScratch(thread: string): boolean {
    return this.opts.store.isScratchThread(thread) && this.opts.identity.canWriteThread(thread) && this.reads.ownsThread(thread);
  }

  private pinScratch(info: PreparedThread): PreparedThread | undefined {
    const workspace = this.scratch;
    if (!workspace || !info.scratch) return;
    const { token, pin: saved } = info.scratch;
    let pin = saved;
    let rawToken: Uint8Array;
    try {
      rawToken = fromB64u(token);
      pin ??= workspace.prepare(info.thread, rawToken);
    } catch { return; }
    const pinned = { ...info, scratch: { ...info.scratch, pin } };
    if (!this.scratchValid(pinned)) return;
    if (!saved) this.opts.store.durable(() => this.opts.store.updateThreadPrepare(pinned));
    try { workspace.retireMarker(info.thread, rawToken, pin); }
    catch { return; }
    if (this.scratchValid(pinned)) return pinned;
  }

  private async completePreparedThread(info: PreparedThread, session: number): Promise<boolean> {
    const { store, identity } = this.opts;
    const intents = () => store.pendingThreadCommands(info.thread).filter(c => c.progress.kind === "thread_create");
    const eligible = () => !this.stopping && session === this.session && this.identityReady && this.grantFirst &&
      !identity.list.frozen && identity.canWriteThread(info.thread) &&
      intents().some(c => identity.list.isActive(c.sender));
    if (!eligible()) return false;
    const pinned = info.project === null ? this.pinScratch(info) : info;
    if (pinned) info = pinned;
    let grant = pinned ? await this.waitForSelfGrant(info.thread) : "unavailable" as const;
    if (grant === "retry") {
      this.schedulePreparedRetry(session);
      return false;
    }
    if (!store.preparedThread(info.thread)) return !!store.thread(info.thread);
    if (!eligible()) return false;
    if (grant === "stored" && info.project === null && !this.scratchValid(info)) grant = "unavailable";
    if (grant === "stored" && this.workspaces.owns(info.thread)) {
      await this.workspaces.provision(info.thread);
      if (!store.preparedThread(info.thread)) return !!store.thread(info.thread);
      if (!eligible()) return false;
    }
    const finalized = intents();
    const replies: string[] = [];
    let refused: ResultReason | undefined = grant === "stored" ? undefined : grant;
    store.durable(() => {
      // A fork is not created under authority that changed since it was prepared.
      if (!refused && info.fork) refused = this.revalidateFork(info);
      const result: CommandDisposition = refused ? { outcome: "rejected", reason: refused }
        : info.continuation ? IMPORT_CONTINUED : THREAD_CREATED;
      if (grant === "stored") identity.markGrantStored(info.thread, "k1", this.deviceId);
      if (!refused) {
        this.writeGenesis(info);
        store.clearThreadPrepare(info.thread);
      } else {
        // Keep the original key fenced even when this grant was refused.
        store.rejectThreadPrepare(store.preparedThread(info.thread) ?? info, refused);
        this.workspaces.continuations.remove(info.thread);
        if (info.attach) this.workspaces.releaseAttachment(info.thread);
      }
      if (info.fork) store.setForkPrepare(info.thread, false);
      for (const { sender, id, digest } of finalized) {
        const client = identity.list.isActive(sender) ? identity.list.get(sender) : undefined;
        const reply = client && this.result(id, client, { ...result, thread: info.thread });
        const sealed = reply ? JSON.stringify(reply) : null;
        store.recordCommand({
          sender, id, digest, resultId: reply ? reply.id : null, result: sealed,
          outcome: reply ? refused ? `rejected:${refused}` : "accepted:applied" : "dropped",
        }, this.now());
        if (sealed) replies.push(sealed);
      }
    });
    this.prepareRetryDelay = PREPARE_RETRY_MS;
    // Offer reader grants before the accepted result lets the client send the first message.
    if (!refused) this.threadCreated(info);
    for (const reply of replies) this.sendMailbox(reply);
    for (const { sender, id } of finalized) this.relay?.send({ v: 0, t: "ack", from: sender, id });
    return true;
  }

  private writeGenesis(info: PreparedThread): void {
    const { store } = this.opts;
    store.createThread(info, info.createdAt);
    if (info.continuation) this.workspaces.continuations.remove(info.thread);
    const binding = info.attach ? this.workspaces.binding(info.thread) : undefined;
    // The row admitted this thread; without it the thread would read as one in the registered checkout.
    const attachment = binding && "attachment" in binding ? binding.attachment : undefined;
    if (info.attach && !attachment) throw new CommandError("unavailable");
    if (store.profiles) {
      store.profiles.recordCreation(info.thread, { runtime: info.scratch?.creationRuntime ?? info.runtime, profile: info.profile ?? null });
      // A preparation recorded before profiles existed completes as the thread it was admitted as.
      if (store.profiles.preparedException(info.thread)) store.profiles.convertPrepared(info.thread);
    }
    if (info.creation) store.initializeThreadSettings(info.thread, info.creation.selection, info.creation.settings);
    if (info.continuation && info.project !== null) {
      store.saveImportContinuation(info.thread, info.continuation.sealed);
      if (info.continuation.method === "context") store.setRuntimeHandoff(info.thread, { epoch: 0, imported: true, source: {
        machine: this.deviceId, project: info.project, workspace: info.cwd,
        branch: null, detached: null, head: null, status: null, diff: null,
      } });
    }
    const writer = this.writer(info.thread);
    const fork = info.fork && this.openFork(info.thread, info.fork.sealed);
    if (fork) {
      const { machine } = this.opts.identity;
      store.saveForkIntent(info.thread, sealForkState(machine, info.thread, fork.intent));
      store.setForkSeed(info.thread, { sealed: sealForkState(machine, info.thread, fork.seed), state: "pending",
        attempt: null, item: null, run: null, session: null, combined: false });
    }
    writer.write(this.header(info));
    if (fork) writer.write(threadForkedNotice(fork, info.createdAt));
    this.workspaces.publishInitial(info.thread, writer);
    if (attachment) {
      setAttachmentState(store.log.db, info.thread, "attached");
      writer.write(attachmentItem(attachment, (attachment.data.branch as string | null) ?? null, "attached", info.createdAt));
    }
  }

  private threadCreated(info: PreparedThread): void {
    this.runtime(this.opts.store.thread(info.thread)!);
    this.recovered.add(info.thread);
    const binding = info.attach ? this.workspaces.binding(info.thread) : undefined;
    if (binding && "attachment" in binding) this.workspaces.republish(binding.attachment);
    this.flushGrants();
    this.prs.wake();
    this.log(`thread created thread=${info.thread} runtime=${info.runtime}`);
  }

  /**
   * The operator rows of the version-8 fence (§11.5): a profile the operator disabled at this start holds the database
   * away from writers that would run it anyway; a start with it enabled removes the row. Written before any recovery.
   */
  private fenceDisabledProfiles(): void {
    const { db } = this.opts.store.log;
    this.opts.store.durable(() => {
      // Only DSH: earlier writers have no Antigravity adapter, so disabling it needs no fence against them.
      for (const id of IMPLEMENTED_PROFILES.filter(profile => profile === "dsh_native_default")) {
        if (this.profileMachine.enabled(id)) db.query("DELETE FROM native_profile_fence WHERE kind = 'operator' AND key = ?").run(id);
        else db.query("INSERT OR IGNORE INTO native_profile_fence (kind, key) VALUES ('operator', ?)").run(id);
      }
      syncSchemaVersion(db);
    });
  }

  /** Thread header: the first record of epoch 0 (protocol §3.3 `thread`). */
  private header(info: Pick<PreparedThread, "thread" | "runtime" | "model" | "mode" | "project" | "cwd" | "createdAt" | "creation" | "continuation" | "profile" | "fork">) {
    return {
      item: "itm_thread", kind: "thread" as const, ts: info.createdAt, status: "completed" as const,
      data: {
        machine: this.deviceId, runtime: info.runtime,
        ...(info.creation?.settings ?? (info.model ? { model: info.model } : {})), mode: info.mode,
        project: info.project === null ? null : { id: info.project, ...(!this.workspaces.bound(info.thread) && { path: info.cwd }) },
        ...(info.continuation && { runtimeEpoch: 0,
          continuedFrom: { sourceThread: info.continuation.sourceThread, method: info.continuation.method },
          ...(info.continuation.method === "context" && { continuationContext: info.continuation.context }) }),
        ...(info.fork && { runtimeEpoch: 0, forkedFrom: this.openFork(info.thread, info.fork.sealed).lineage }),
        ...(info.profile && { profile: headerProfile(info.profile, 0) }),
      },
    };
  }

  private writer(thread: string, runProgress = false): ThreadWriter {
    const scratchPrivacy = this.scratchPrivacy.get(thread);
    return new ThreadWriter(thread, this.opts.store, this.opts.identity, (t) => this.uplink.kick(t), {
      runProgress, ...(scratchPrivacy && { scratchPrivacy }),
      ...(this.opts.maxRecordBytes !== undefined ? { maxBytes: this.opts.maxRecordBytes } : {}),
    });
  }

  private models(runtime: string) {
    return this.opts.discovery?.inventory.inventory().find(entry => entry.id === runtime)?.models;
  }

  private canCreatePermissionRule(): boolean {
    const count = this.opts.store.log.db.query<{ count: number }, []>(`SELECT
      (SELECT COUNT(*) FROM approval_policy_rules) + (SELECT COUNT(*) FROM approval_session_rules) +
      (SELECT COUNT(*) FROM approval_exact_machine_rules) + (SELECT COUNT(*) FROM approval_exact_session_rules) +
      (SELECT COUNT(*) FROM mcp_authorization WHERE kind != 'classification') AS count`);
    if (count.get()!.count < MAX_PERMISSION_RULES) return true;
    this.mcp.rules.pruneRetiredSessions((thread, runtimeGen) => {
      // A native session may resume, but opening an adapter always assigns a fresh generation.
      // Keep rules for the current generation even when its MCP binding is temporarily unavailable.
      const adapter = this.threads.get(thread)?.currentAdapter;
      return !adapter || adapter.isClosed || adapter.runtimeGen !== runtimeGen;
    });
    return count.get()!.count < MAX_PERMISSION_RULES;
  }

  private permissionProjectRegistration(project: string): string | undefined {
    const registered = this.opts.projects.resolve(project);
    if (!registered) return;
    try {
      const path = realpathSync(registered.path);
      const { dev, ino } = statSync(path, { bigint: true });
      return JSON.stringify([path, String(dev), String(ino)]);
    } catch {
      return;
    }
  }

  private nativeChild(info: ThreadInfo, binding: NativeChildBinding, parentWriter: ThreadWriter): NativeChildSink | undefined {
    const { store, identity } = this.opts;
    if (store.deletionFenced(info.thread)) return;
    const scope = { account: identity.account, writer: this.deviceId };
    const staged = nativeHistoryStagedId(nativeHistoryScope(scope.account, scope.writer),
      { source: CODEX.id, sessionId: binding.child });
    if (isImportSuppressed(store.log.db, scope, staged)) return;
    const card = store.item(info.thread, binding.card);
    if (card?.kind !== "subagent" || card.native?.provider !== CODEX.id || card.native.thread !== binding.parentSession ||
        card.data.origin !== "native" || card.data.parent !== binding.parentSession || card.data.nativeChild !== binding.child) return;

    if (info.project === null) {
      if (card.data.childThread !== undefined || !this.scratchValid(info)) return;
      // Scratch has a single owner. Observe verified turns for approvals on that parent,
      // without creating another thread with its private cwd or publishing worker content.
      return { thread: null, record() {}, frame() {} };
    }

    let thread: string;
    if (typeof card.data.childThread === "string") {
      thread = card.data.childThread;
      if (store.deletionFenced(thread)) return;
      const header = store.item(thread, "itm_thread");
      if (!store.isNativeChildThread(thread) || header?.native?.thread !== binding.child ||
          !Bun.deepEquals(header.data.parent, { thread: info.thread })) return;
    } else {
      const descriptor = newThread(identity.account, this.deviceId);
      thread = descriptor.thread;
      const childInfo = { thread, runtime: CODEX.id, project: info.project, cwd: info.cwd, mode: "read_only",
        model: typeof card.data.model === "string" ? card.data.model : null, createdAt: this.now() };
      const header = this.header(childInfo);
      parentWriter.atomic(() => {
        store.createThread(childInfo, childInfo.createdAt);
        identity.createThreadKey(thread, descriptor.nonce);
        this.writer(thread).write({ ...header, native: { provider: CODEX.id, thread: binding.child },
          data: { ...header.data, parent: { thread: info.thread } } });
        parentWriter.write({ ...card, ts: this.now(), data: { ...card.data, childThread: thread } });
      }, true);
      this.flushGrants();
    }

    return {
      thread,
      record: (body: RecordBody) => {
        if (identity.canWriteThread(thread)) this.writer(thread).write(body);
      },
      frame: body => {
        if (!store.deletionFenced(thread)) this.sendFrame(thread, { ...body });
      },
    };
  }

  private async isThreadArchived(thread: string): Promise<boolean> {
    if (this.opts.isThreadArchived?.(thread) === true) return true;
    if (this.opts.store.item(thread, "itm_thread")?.data.archived === true) return true;
    const head = this.opts.store.lastEnvelope(thread);
    if (!head || this.stopping || this.opts.identity.list.frozen) return false;
    const ack = this.opts.store.uplink(thread);
    const probe = ack.epoch === head.epoch && ack.seq === head.seq
      ? head
      : (!ack.diverged && ack.seq > 0 ? this.opts.store.envelopesAfter(thread, ack.epoch, ack.seq - 1, 1)[0]?.envelope : undefined);
    if (!probe) return false;
    const source = this.opts.snapshotProofs ??
      (this.snapshotMeta && this.relay?.connected
        ? (target: Readonly<CaptureHead>, signal: AbortSignal) => this.snapshotMeta!.read(target, signal)
        : undefined);
    if (!source) return false;
    try {
      const target: CaptureHead = { thread, epoch: probe.epoch, seq: probe.seq, headHash: b64u(envelopeHash(probe)) };
      const signal = this.snapshotSession
        ? AbortSignal.any([this.snapshotSession.signal, AbortSignal.timeout(3_000)])
        : AbortSignal.timeout(3_000);
      const proofs = await source(target, signal);
      if (!proofs) return false;
      return projectThreadMeta(proofs, this.opts.identity.threadMetaContext(thread), probe.epoch, this.now()).fields.archived?.value === true;
    } catch {
      return false;
    }
  }

  private runtime(info: ThreadInfo): ThreadRuntime {
    const existing = this.threads.get(info.thread);
    if (existing) return existing;
    if (info.scratch) this.scratchPrivacy.set(info.thread, new ScratchPrivacy(info.cwd, info.scratch.token));
    const writer = this.writer(info.thread, true);
    const { identity, store, openAdapter } = this.opts;
    const project = info.project;
    const approvalProjectRoot = this.importApprovalRoot(info);
    const continuation = () => {
      const sealed = store.importContinuation(info.thread);
      return sealed ? openContinuation(identity.machine, info.thread, sealed) : undefined;
    };
    const nativePending = () => {
      const provenance = store.item(info.thread, "itm_thread")?.data.continuedFrom as { method?: string } | undefined;
      if (provenance?.method !== "native") return false;
      try {
        const intent = continuation();
        return intent?.method !== "native" || !intent.result || !("session" in intent.result);
      } catch { return true; }
    };
    const approvalContext = (projectId: string, native: string | null, runtimeGen: string): RememberedApprovalContext => ({
      thread: info.thread, project: projectId, workspace: info.cwd, runtime: info.runtime, runtimeGen,
      ...(native && { session: native }),
      child: !!this.opts.store.item(info.thread, "itm_thread")?.data.parent,
    });
    const rt = new ThreadRuntime(info, writer, {
      store: this.opts.store,
      openForkSeed: sealed => openForkState<ForkSeedContent>(identity.machine, info.thread, sealed),
      profiles: this.profileMachine,
      agyUnavailable: () => this.agyUnavailable(),
      importContext: () => {
        try {
          const intent = continuation();
          if (intent?.method === "context") return formatImportContext(intent);
        }
        catch { return; }
      },
      importNativePending: nativePending,
      importedCodexFork: () => {
        const intent = continuation();
        if (intent?.method !== "native" || !intent.codex) return;
        const reply = intent.attempt?.codexReply;
        if (reply && intent.result && "session" in intent.result && reply.destination === intent.result.session &&
            typeof intent.result.codexDigest === "string") {
          return { path: reply.path, source: reply.source, pin: intent.pin, model: intent.codex.model, digest: intent.result.codexDigest };
        }
      },
      prepareImportedNative: async message => {
        const intent = continuation();
        if (intent?.method !== "native" || !can(info.runtime, "nativeHistory") ||
            (intent.codex ? info.runtime !== CODEX.id : info.runtime !== CLAUDE.id) || message.origin !== "user") {
          throw new CommandError("unavailable");
        }
        const authorized = () => this.drained && !this.stopping && !identity.list.frozen && identity.canWriteThread(info.thread) &&
          identity.list.isActive(message.from) && identity.list.get(message.from)?.role === "client" &&
          !!approvalProjectRoot?.();
        if (!authorized()) throw new CommandError("unavailable");
        const billing = this.billingPreferences.admit(info.runtime);
        try {
          // Imported native histories have a legacy subscription account and no API generation.
          if (billing?.mode === "api_key") throw new RuntimeBillingUnavailable();
          const provider = await (info.runtime === CLAUDE.id ? openAdapter.claudeNativeFork?.() : openAdapter.codexNativeFork?.());
          if (!provider) throw new CommandError("unavailable");
          await startNativeContinuation(store, identity, writer, intent, provider, message, this.now(), authorized);
          if (info.runtime === CODEX.id) return authorized;
        } finally {
          billing?.release();
        }
      },
      secrets: () => this.secrets,
      ...(project !== null && { recall: {
        allowed: (scope, binding, tool) => {
          if (this.stopping || this.workspaces.blocked(info.thread) || this.opts.identity.list.frozen ||
              this.workspaces.bound(info.thread) && !this.workspaces.verifiedRoot(info.thread, "recall") ||
              !this.opts.identity.canWriteThread(info.thread) ||
              (this.opts.store.item(info.thread, "itm_thread")?.data.parent && scope !== "project")) return false;
          const ruleBinding = { ...binding, project, workspace: info.cwd };
          const available = (name: string) =>
            this.mcp.rules.decision(RECALL_REGISTRATION, name, "read", binding.session, false, ruleBinding) !== "deny";
          return tool ? available(tool) : recallTools.some(entry => available(entry.name));
        },
        activeClient: device => this.opts.identity.list.get(device)?.role === "client" &&
          this.opts.identity.list.isActive(device),
        revision: () => this.opts.identity.list.checkpoint().hash,
        page: (request, after, signal) => this.recallHistory.page(info.thread, request, after, signal),
      } }),
      ...(project !== null && this.taskTools && { taskTools: this.taskTools }),
      taskResultSchema: () => {
        const parent = this.opts.store.item(info.thread, "itm_thread")?.data.parent;
        const binding = parent && typeof parent === "object" && "attempt" in parent && typeof parent.attempt === "string"
          ? this.subtasks.journal.target(parent.attempt) : null;
        return binding?.childThread === info.thread ? binding.returns : undefined;
      },
      taskResultId: attempt => this.subtasks.journal.parent(attempt)?.task,
      ...(project === null && { scratchAvailable: (budget: boolean) => this.scratchValid(info, budget) }),
      openAdapter: this.opts.openAdapter,
      uploadAttachment: bytes => this.uploadAttachmentBlob(info.thread, bytes),
      ...(project !== null && { reserveProject: () => this.reserveRuntimeProject(info) }),
      checkProject: () => this.verifyRuntimeFolder(info),
      runtimeRoot: () => {
        if (!this.workspaces.bound(info.thread)) return;
        const root = this.workspaces.verifiedRoot(info.thread, "runtime");
        if (!root || root.path !== info.cwd) throw new CommandError("unavailable");
        return { identity: root.identity, unchanged: () => this.workspaces.unchanged(root) };
      },
      billingPreferences: this.billingPreferences,
      approvalProjectRoot,
      ...(project !== null && { rememberApproval: (authorization, binding, native) => {
        const projectRegistration = this.permissionProjectRegistration(project);
        if (!projectRegistration) return;
        return this.rememberedApprovals.remember(authorization, {
          ...approvalContext(project, native, binding.runtimeGen), projectRegistration,
        }, binding);
      },
      matchesRememberedApproval: (candidate, native, generation) => {
        const projectRegistration = this.permissionProjectRegistration(project);
        return projectRegistration !== undefined && this.rememberedApprovals.match({
          ...approvalContext(project, native, generation), projectRegistration,
        }, candidate) !== undefined;
      },
      expireApprovalSession: (native, generation) => {
        this.approvalRules.expireSession(generation);
        this.rememberedApprovals.expireSession(approvalContext(project, native, generation));
      } }),
      projectReadRoot: client => {
        const { identity, store } = this.opts;
        if (this.stopping || identity.list.frozen || !identity.canWriteThread(info.thread) ||
            identity.threadKeyEpoch(info.thread) !== store.log.head(info.thread)?.epoch ||
            this.workspaces.blocked(info.thread) ||
            (client && (identity.list.get(client)?.role !== "client" || !identity.list.isActive(client)))) return;
        const directory = this.readRoot(info.thread);
        const root = directory?.path;
        if (!root || root !== info.cwd) return;
        try {
          const stat = statSync(root, { bigint: true });
          if (directory.identity && (String(stat.dev) !== directory.identity.device ||
              String(stat.ino) !== directory.identity.inode)) return;
          if (stat.isDirectory()) return { path: root, dev: String(stat.dev), ino: String(stat.ino) };
        } catch {
          return;
        }
      },
      approvalRules: generation => {
        if (project === null || this.opts.store.item(info.thread, "itm_thread")?.data.parent) return [];
        return this.approvalRules.list({ thread: info.thread, project, session: generation });
      },
      models: () => this.models(info.runtime),
      runtimeTarget: runtime => this.opts.discovery?.inventory.inventory().find(entry => entry.id === runtime),
      mcp: this.mcp,
      artifacts: this.artifacts,
      ...(this.artifactIpc && { artifactIpc: this.artifactIpc }),
      isArchived: () => this.isThreadArchived(info.thread),
      prepareInput: (input) => prepareAttachments(threadAttachmentSpool(this.attachmentDir, info.thread), input,
        reference => this.downloadAttachmentBlob(info.thread, reference)),
      activeAttachmentSender: (device) => !this.stopping && this.opts.identity.list.isActive(device),
      ...(this.opts.store.item(info.thread, "itm_thread")?.data.parent || this.subtasks?.journal.targets().some(row => row.childThread === info.thread)
        ? {
          taskRun: (run, gen, outcome) => this.observeChildRun(info.thread, run, gen, outcome),
          taskPaused: (run, limit) => this.observeChildPause(info.thread, run, limit),
          canResumeTask: (attempt, pauseId) => {
            const row = this.subtasks?.journal.target(attempt);
            return row?.childThread === info.thread && row.state === "paused" && row.outcome?.limit?.pauseId === pauseId;
          },
          taskStop: {
            dispatchOpen: attempt => this.subtasks.dispatchOpen(attempt),
            requested: attempt => this.subtasks.journal.stopRequested(attempt),
            complete: attempt => this.subtasks.journal.finishStop(attempt),
            recovered: () => this.recovered.has(info.thread),
            released: () => this.wakeTasks(),
          },
          taskRecord: (body, gen) => this.observeChildRecord(info.thread, gen, body),
          carried: {
            pending: () => this.subtasks.pendingFirstTurn(info.thread),
            accept: attempt => this.subtasks.journal.acceptIncoming(attempt),
            refuse: (attempt, run) => { if (this.subtasks.refuseFirstTurn(attempt, run)) this.wakeTasks(); },
            unconfirmed: (attempt, run) => this.unconfirmedAttempt(attempt, run),
          },
          taskAnswered: (run, gen, request, item) => {
            const ref = this.childRun(info.thread, gen, run);
            if (ref && this.subtasks?.resolveQuestion(ref, request, item)) {
              this.reconcileChildApproval(ref);
              this.wakeTasks();
            }
          },
        } : {}),
      ...(this.workspaces.bound(info.thread) && {
        workspaceRun: () => {
          this.workspaces.observeBound(info.thread);
          void this.observeAttachment(info.thread).catch(error => this.log(`worktree observation failed error=${errorName(error)}`));
        },
        workspaceBlocked: () => this.workspaces.blocked(info.thread),
      }),
      defaultAutoResume: child => {
        if (!this.identityReady || !this.relay?.connected || !this.opts.identity.list.isActive(this.deviceId)) return false;
        const snapshot = this.settings?.snapshot();
        return snapshot !== undefined && usageLimitDefaults(snapshot, child);
      },
      ...(this.opts.limitClock && { limitClock: this.opts.limitClock }),
      ...(this.opts.processProof && { processProof: this.opts.processProof }),
      ...(this.inventory && { claudeUsageAccount: (binding) => this.inventory?.claudeUsageAccount(binding) }),
      ...((this.inventory || this.opts.quota) && { quota: (snapshot) => {
        this.opts.quota?.(snapshot);
        this.inventory?.quota(snapshot);
        if (this.inventory && !this.stopping && this.discoveryPublishTimer === undefined) {
          this.discoveryPublishTimer = setTimeout(() => {
            this.discoveryPublishTimer = undefined;
            this.publishInventory();
          }, 1_000);
          this.discoveryPublishTimer.unref();
        }
      } }),
      frame: (thread, body) => this.sendFrame(thread, body),
      ...((project !== null || info.scratch) && { nativeChild: (binding, writer) => this.nativeChild(info, binding, writer) }),
      log: line => this.log(this.scratchPrivacy.get(info.thread)?.text(line) ?? line),
      now: this.now,
      canWrite: () => this.opts.identity.canWriteThread(info.thread),
      canDispatch: () => this.drained && !this.stopping && this.recovered.has(info.thread) &&
        !this.workspaces.blocked(info.thread) && !this.workspaces.checkoutLocked(info.cwd) && (!info.scratch || !this.opts.store.scratchRemoval(info.thread)) &&
        (!this.workspaces.bound(info.thread) || !!this.workspaces.verifiedRoot(info.thread, "runtime")) &&
        (project === null || !this.retirement ||
          this.retirement.available(project, "runtime") && this.runtimeProjectMatches(info)) &&
        this.opts.identity.canWriteThread(info.thread),
      canDispatchTaskInput: attempt => {
        const row = this.subtasks.journal.target(attempt);
        return !!row && row.childThread === info.thread && row.state === "done" && row.cancellingAt === undefined &&
          row.outcome?.followupsClosed !== true && row.outcome?.destroyed !== true && !this.subtasks.stopPending(attempt) &&
          !this.subtasks.journal.tombstoned(row.parent, attempt, this.now()) &&
          this.subtasks.journal.parent(attempt)?.current !== false;
      },
      heartbeatMs: this.opts.heartbeatMs ?? 15_000,
    });
    this.threads.set(info.thread, rt);
    return rt;
  }

  private heartbeatWriter(key: { attempt: string; target: string; listSeq: number }): DeviceInfo | undefined {
    const { list } = this.opts.identity;
    const writer = list.get(key.target);
    if (writer?.role !== "machine" || writer.revokedSeq !== undefined || list.entries.slice(key.listSeq).some(entry =>
        entry.op === "revoke" && list.get(entry.device)?.role === "client")) {
      this.subtasks.journal.retireHeartbeatKey(key.attempt);
      return;
    }
    return writer;
  }

  private watchTaskHeartbeats(): void {
    if (!this.identityReady || !this.relay?.connected || this.opts.identity.list.frozen) return;
    for (const key of this.subtasks.journal.heartbeatKeys()) {
      if (key.target === this.deviceId || !this.heartbeatWriter(key) || this.taskHeartbeatSubscriptions.has(key.thread)) continue;
      // Skip bootstrap history, but catch up later epochs to observe signed key cutovers.
      // Keep attempted scopes for this socket, including subscription-limit refusals (§9.1).
      if (this.relay.send({ v: 0, t: "sub", thread: key.thread, epoch: 0, after: Number.MAX_SAFE_INTEGER })) {
        this.taskHeartbeatSubscriptions.add(key.thread);
      }
    }
  }

  private receiveTaskHeartbeat(raw: RelayMessage): void {
    if (!this.identityReady || this.opts.identity.list.frozen || typeof raw.thread !== "string") return;
    if (raw.author !== this.deviceId && !this.taskHeartbeatSubscriptions.has(raw.thread)) return;
    const key = this.subtasks.journal.heartbeatKeys().find(candidate => candidate.thread === raw.thread);
    if (!key || raw.author !== key.target || raw.key !== key.key) return;
    const writer = this.heartbeatWriter(key);
    if (!writer) return;
    try {
      const { body } = openFrame(raw, { thread: key.thread, author: { deviceId: writer.device, publicKey: writer.sign },
        frameKeys: id => id === key.key ? fromB64u(key.secret) : undefined });
      const counter = body.fctr as { boot?: unknown; n?: unknown } | undefined;
      if (body.kind !== "heartbeat" || typeof body.run !== "string" || typeof body.state !== "string" ||
          typeof body.at !== "number" || typeof counter?.boot !== "string" || fromB64u(counter.boot).length !== 16 ||
          typeof counter.n !== "number") return;
      if (this.subtasks.observeHeartbeat({ device: writer.device, role: "machine" }, key.attempt,
          { run: body.run, state: body.state, at: body.at, boot: counter.boot, counter: counter.n })) this.wakeTasks();
    } catch { /* Invalid or undecryptable frames never affect task state. */ }
  }

  private retireTaskHeartbeatOnCutover(raw: RelayMessage): void {
    if (!this.identityReady || this.opts.identity.list.frozen || typeof raw.thread !== "string" ||
        !this.taskHeartbeatSubscriptions.has(raw.thread) || typeof raw.epoch !== "number" ||
        !Number.isSafeInteger(raw.epoch) || raw.epoch < 1) return;
    const key = this.subtasks.journal.heartbeatKeys().find(candidate => candidate.thread === raw.thread);
    if (!key || raw.author !== key.target || raw.key === key.key) return;
    const writer = this.heartbeatWriter(key);
    if (!writer) return;
    try {
      const record = parseRecordEnvelope(raw);
      if (ed25519Verify(writer.sign, recordSigningHash(headerOf(record), fromB64u(record.ct)), fromB64u(record.sig))) {
        this.subtasks.journal.retireHeartbeatKey(key.attempt);
      }
    } catch { /* An unsigned epoch hint cannot retire the bootstrap key. */ }
  }

  /** Only the ephemeral view is coalesced. The writer persists every record independently. */
  private sendFrame(thread: string, body: FramePayload): void {
    const privacy = this.scratchPrivacy.get(thread);
    if (privacy) {
      try {
        const projected = privacy.frame(body);
        if (!projected) return;
        body = projected;
      } catch { return; }
    }
    if (!this.identityReady || this.devPage || !this.relay?.connected || !this.opts.identity.canWriteThread(thread)) return;
    const head = this.opts.store.log.head(thread);
    if (!head || head.epoch !== this.opts.store.uplink(thread).epoch) return;
    const key = this.opts.identity.frameKey(thread, head.epoch);
    if (!key) return;
    const state = body.kind === "heartbeat" && typeof body.run === "string"
      ? this.subtasks.childHeartbeatState(thread, body.run) : undefined;
    this.ephemeralFrames.offer({ thread, key: key.id, epoch: head.epoch }, { ...body, ...(state && { state }) },
      frame => this.writeEphemeral(frame.scope, frame.body));
    this.scheduleEphemeral();
  }

  private writeEphemeral(scope: FrameScope, body: FramePayload): boolean {
    const relay = this.relay;
    const { identity, store } = this.opts;
    if (!this.identityReady || this.devPage || !relay?.connected || !identity.canWriteThread(scope.thread) ||
        scope.epoch !== store.log.head(scope.thread)?.epoch || scope.epoch !== store.uplink(scope.thread).epoch) return true;
    const key = identity.frameKey(scope.thread, scope.epoch);
    if (!key || key.id !== scope.key) return true;
    if (body.kind === "delta_snapshot" && typeof body.item === "string") {
      const record = store.item(scope.thread, body.item);
      if (record && !["pending", "running", "waiting"].includes(record.status)) return true;
    }
    if (!relay.ephemeralWritable && body.kind !== "heartbeat") return false;
    let env;
    try {
      env = this.frameSender.build({ thread: scope.thread, body, key,
        author: { deviceId: this.deviceId, signingSeed: identity.machine.sign.seed } });
    } catch { return true; /* Durable records remain authoritative. */ }
    if (body.kind === "heartbeat") this.receiveTaskHeartbeat({ ...env });
    return relay.sendEphemeral(JSON.stringify(env));
  }

  private scheduleEphemeral(): void {
    if (this.ephemeralRetry || !this.ephemeralFrames.pending) return;
    this.ephemeralRetry = setTimeout(() => {
      this.ephemeralRetry = undefined;
      this.ephemeralFrames.flush(frame => this.writeEphemeral(frame.scope, frame.body));
      this.scheduleEphemeral();
    }, 100);
    this.ephemeralRetry.unref();
  }

  private clearEphemeralFrames(): void {
    clearTimeout(this.ephemeralRetry);
    this.ephemeralRetry = undefined;
    this.ephemeralFrames.clear();
  }

  private syncUserS3Settings(): void {
    const snapshot = this.settings?.snapshot();
    if (!snapshot) return;
    if (this.userS3.applyAccountSettings(snapshot) && this.s3Outbox.status().pending > 0) {
      void this.s3Outbox.drain();
    }
  }

  /** Downloads and verifies a blob from either user-managed S3 (by `storageId`) or relay storage. */
  async downloadAttachmentBlob(thread: string, reference: BlobReference): Promise<Uint8Array> {
    if (reference.storageId !== undefined) {
      const client = this.userS3.clientForStorageId(reference.storageId);
      if (!client) throw new CommandError("attachment_unavailable");
      return client.downloadBlob(reference);
    }
    if (!this.blobs) throw new CommandError("attachment_unavailable");
    return this.blobs.download(thread, reference);
  }

  /** Encrypts and uploads a daemon-produced attachment to active user S3 (when enabled) or relay storage. */
  async uploadAttachmentBlob(thread: string, plaintext: Uint8Array): Promise<BlobReference> {
    const s3 = this.userS3.activeUploadClient();
    if (s3) return s3.uploadBlob(plaintext);
    if (!this.blobs) throw new CommandError("attachment_unavailable");
    return this.blobs.upload(this.relay?.supportsThreadDelete ? thread : null, plaintext);
  }

  /** Current pending/failed user-S3 object deletion outbox counts. */
  s3OutboxStatus(): S3OutboxStatus {
    return this.s3Outbox.status();
  }

  /** Triggers an immediate forced drain of pending user-S3 object deletions. */
  retryS3Deletes(): Promise<S3DrainResult> {
    return this.s3Outbox.drain({ force: true });
  }
}

function errorName(e: unknown): string {
  return e instanceof Error ? e.name : typeof e;
}

function remoteDeviceHead(raw: unknown): { seq: number; hash: string } | null {
  if (raw === null) return null;
  if (typeof raw !== "object") throw new ProtocolError("invalid", "device head missing");
  const { seq, hash } = raw as Record<string, unknown>;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 || typeof hash !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(hash)) {
    throw new ProtocolError("invalid", "invalid device head");
  }
  return { seq, hash };
}

/** Summarize the child's completed edit records, without paths or patch contents in the result. */
function taskResult(text: string, records: readonly RecordBody[]): string {
  const paths = new Set<string>();
  let additions = 0;
  let deletions = 0;
  let complete = true;
  for (const { data } of records) {
    if (!Array.isArray(data.changes)) continue;
    for (const change of data.changes) {
      if (typeof change?.path !== "string") continue;
      paths.add(change.path);
      if (Number.isSafeInteger(change.additions) && change.additions >= 0 &&
          Number.isSafeInteger(change.deletions) && change.deletions >= 0) {
        additions += change.additions;
        deletions += change.deletions;
      } else if (typeof change.diff === "string" && !change.diffTruncated && !data.truncated) {
        const counts = approvalDiffStats(change.diff);
        additions += counts.additions;
        deletions += counts.deletions;
      } else {
        complete = false;
      }
    }
  }
  if (!paths.size) return text;
  const lines = complete ? ` (+${additions} / −${deletions})` : "";
  const summary = `Recorded edits: ${paths.size} ${paths.size === 1 ? "file" : "files"}${lines}.`;
  if (!text) return summary;
  const tail = "\n\n" + summary;
  return cutUtf8(text, MAX_TASK_RESULT_BYTES - Buffer.byteLength(tail)) + tail;
}
