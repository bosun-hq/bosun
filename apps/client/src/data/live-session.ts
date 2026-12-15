import type { InteractivePreviewPlatform } from "./preview-bridge";
import { LiveGitHubPreviews } from "./github-previews";
import type { GitHubTarget } from "@bosun/protocol";
import { AccountSettingsSubscription } from "@bosun/identity/account-settings";
import { isStorageId, type BlobReference } from "@bosun/crypto";
import { createArtifactPublishPort, type PublishVault } from "./artifact-publish";
import { hereNowPublisher, type PublishRequest } from "./here-now";
import { verifyArtifactPlaintext, type ArtifactSourcePort, type ArtifactHostModule, type ArtifactStorageStore } from "./artifacts";
import { ThreadBlobTransfers } from "@bosun/crypto/blob-transfer";
import { LOCAL_RELAY_URL } from "../net/dual-path-socket";
import {
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_IMAGE_BYTES,
  AttachmentReadFailure,
  classifyReadAttachmentError,
  classifyUploadError,
  type AttachmentReadStage,
  type AttachmentStorageAvailability,
  type WriterLocalAttachmentReader,
} from "./attachment-storage";
import { authenticateThreadMeta, isDeviceId, newThread, verifyMetadataCheckpoint, waitForPair, type CutoffItem, type ThreadMetaView } from "@bosun/identity";
import { compareReadPosition, equalMetaCursor, HlcClock, isTerminalEnvelopeId, normalizePermissionMode, parseArtifactRecord, parseMetaCheckpoint, parseMetaEnvelope, ProtocolError, TICKET_MAX, type MetaDraft, type MetaStreamCursor, type MetaUpdate, type ReadPosition, type WorkStatus } from "@bosun/protocol";
import { CommandClient } from "../commands/client";
import { FirstMessageJournal } from "../commands/first-message-journal";
import { ImportContinuation } from "../commands/import-continuation";
import { SignedCommandDataSource } from "../commands/data-source";
import type { ClientIdentityPort } from "../identity";
import { RelayConnection, type RelayConnectionOptions, type RelayMessage } from "../net/relay-connection";
import { sqliteChatSettings, type ChatSettingsBridge } from "./chatSettings";
import { ComposerDraftJournal } from "./composer-draft-journal";
import { LiveIncomingTasks } from "./live-incoming-tasks";
import { isInboxHeader } from "./cached";
import { LiveDevelopmentPorts } from "./live-development-ports";
import { LiveFilePreviews } from "./live-files";
import { LiveTerminalTransport, type TerminalAvailability, type TerminalTarget } from "./live-terminal";
import { LiveThreadMetadata } from "./live-thread-metadata";
import { compactThreadMetadata } from "./meta-compaction";
import type { DesktopProjectPicker } from "../enrollment/local-project-registration";
import { MachineDirectory } from "./machine-directory";
import type { PushRegistration, PushRegistrationResult } from "../notify/live-activity";
import type { FcmPushRegistration } from "../notify/android-fcm";
import type { PdfRasterizer } from "./pdf-preview";
import { RecordProjection, type ProjectionStore, type S3AttachmentRef } from "./record-projection";
import { object } from "./record-view";
import { isNativeImportSource } from "./t3";
import { ThreadMetadataSync } from "./thread-meta-sync";
import type { DataEvent, PendingAttachment, ThreadSummary } from "./types";
import { LiveUserS3Storage } from "./s3-storage";
import type { CommandActions } from "../commands/types";
import type { DataSource } from "./source";

type Options = Pick<RelayConnectionOptions, "url" | "liveRelayUrl" | "token" | "allowInsecureLoopback" | "openSocket" | "openPrivateSocket" |
  "initiallyUnconfirmedPrivatePermission" | "minRetryMs" | "maxRetryMs" | "recovery" | "requestMetaHistory" | "bootstrapSnapshots" | "onIssue" | "onInstanceFenced"> & {
  identity: ClientIdentityPort;
  store: ProjectionStore & Partial<ChatSettingsBridge>;
  rasterizePdf?: PdfRasterizer;
  previewPlatform?: InteractivePreviewPlatform;
  publishPlatform?: { vault: PublishVault; request: PublishRequest; scope: string };
  artifactPlatform?: { host?: ArtifactHostModule; storage?: ArtifactStorageStore };
  blobFetch?: typeof fetch;
  writerLocalAttachment?: WriterLocalAttachmentReader;
  metadataCompactionRows?: number;
  /** Maximum number of already-synced idle threads followed eagerly on startup; older idle threads follow on demand. Default: 12. */
  maxEagerFollowThreads?: number;
  /** Maximum number of threads kept fully hydrated in RecordProjection RAM. Default: 5. */
  maxHotThreads?: number;
  removeMachine?: CommandActions["removeMachine"];
  localTerminalAccess?: DataSource["localTerminalAccess"];
  desktopProjectPicker?: DesktopProjectPicker;
  nativeHistoryConsent?: DataSource["nativeHistoryConsent"];
  onJoinAnnouncement?: (message: RelayMessage) => void;
};

const META_COMPACTION_ROWS = 512;
const META_COMPACTION_TRIES = 3;
const META_COMPACTION_RETRY_MS = 1_000;
const SETTING_ACK_TIMEOUT_MS = 10_000;
const S3_DELETE_OUTBOX_KEY = "s3.delete.outbox.v1";
export const DEFAULT_MAX_EAGER_FOLLOW_THREADS = 12;
const ACTIVE_SUBTASK_STATES = new Set(["running", "waiting", "waiting_approval", "waiting_input", "pending_policy"]);

type CachedThreadHeader = {
  id: string;
  archived?: boolean;
  header?: unknown;
};

function cachedHeaderUrgent(row: CachedThreadHeader): boolean {
  const index = object(object(row.header).cachedIndex);
  const status = object(index.status);
  const badge = status.badge ?? index.badge;
  if (badge === "running" || badge === "waiting_approval") return true;
  if (Array.isArray(status.waiting) && status.waiting.length > 0) return true;
  if (Array.isArray(status.subtasks) && status.subtasks.some(t => ACTIVE_SUBTASK_STATES.has(String(object(t).state)))) return true;
  return false;
}

function cachedHeaderUpdatedAt(row: CachedThreadHeader): number {
  const h = object(row.header);
  const index = object(h.cachedIndex);
  if (typeof index.updatedAt === "number") return index.updatedAt;
  if (typeof h.updatedAt === "number") return h.updatedAt;
  return 0;
}

type PendingS3DeleteItem = S3AttachmentRef & { attempts: number; failed: boolean };
type PendingSettingAck = {
  rev: number;
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

type CompactionRequest = { seq: number; atQuota: boolean; attempts: number; retryAt: number };

const DROPPED_FRAME_ERRORS = new Set([
  "invalid", "bad_signature", "decrypt_failed", "missing_key", "wrong_thread", "wrong_author",
  "unknown_device", "revoked_device", "wrong_writer", "not_client", "stale_frame", "replay", "too_many_boots",
]);

async function unsupported(): Promise<never> {
  throw new ProtocolError("unsupported_op", "This action needs a live service that is not connected");
}

/** `capture_ref` (§5.2) has no `file_range` or `image` capture, and live threads list no preview sources. */
async function referenceCaptureUnavailable(): Promise<never> {
  throw new ProtocolError("unsupported_op", "Capturing a file or image reference is not part of the protocol yet");
}

/** Owns one verified identity, transport and projection for a live desktop session. */
export class LiveSession {
  readonly source: SignedCommandDataSource;
  private readonly relay: RelayConnection;
  private pushRegistration: { settle(value: PushRegistrationResult): void } | undefined;
  private readonly identity: ClientIdentityPort;
  private readonly store: ProjectionStore & Partial<ChatSettingsBridge>;
  private readonly onJoinAnnouncement: Options["onJoinAnnouncement"];
  private readonly projection: RecordProjection;
  private readonly maxEagerFollowThreads: number;
  private readonly deferredFollowThreads = new Set<string>();
  private startupHeaders: Map<string, CachedThreadHeader> | null = null;
  private startupEagerThreads: Set<string> | null = null;
  private activeThreadId: string | null = null;
  private readonly publishLifetime = new AbortController();
  private readonly artifactPlatform?: Options["artifactPlatform"];
  private readonly unsubscribeArtifacts?: () => void;
  private readonly githubPreviews: LiveGitHubPreviews;
  private readonly unsubscribePreviews: () => void;
  private readonly metadata: LiveThreadMetadata;
  private readonly metaSync: ThreadMetadataSync | undefined;
  private readonly legacyMetadata: boolean;
  private readonly metadataEpochs = new Map<string, number>();
  private readonly metadataRecovery = new Set<string>();
  private readonly commands: CommandClient;
  private readonly inbox: LiveIncomingTasks;
  private readonly listeners = new Set<(event: DataEvent) => void>();
  private readonly ports?: LiveDevelopmentPorts;
  private readonly terminals?: LiveTerminalTransport;
  private readonly blobs: ThreadBlobTransfers;
  private attachmentConnectionGeneration = 0;
  private readonly userS3: LiveUserS3Storage;
  private readonly unsubscribeUserS3: () => void;
  private readonly localOnly: boolean;
  private readonly activeUploadControllers = new Map<string, AbortController>();
  private readonly cancelledUploads = new Set<string>();
  private readonly compact?: (thread: string, signal: AbortSignal) => ReturnType<typeof compactThreadMetadata>;
  private compaction?: AbortController;
  private readonly compactionBases = new Map<string, number>();
  private readonly compactionRequests = new Map<string, CompactionRequest>();
  private readonly compactionResends = new Map<string, number>();
  private compactionTimer?: ReturnType<typeof setTimeout>;
  private compactionDisabled = false;
  private readonly compactionRows: number;
  private readonly unsubscribe: () => void;
  private uploads: Promise<unknown> = Promise.resolve();
  private readonly queuedUploads = new Map<string, Promise<void>>();
  private readonly pendingSettings = new Map<string, Awaited<ReturnType<NonNullable<ClientIdentityPort["stageUsageLimitSetting"]>>>>();
  private readonly pendingSettingAcks = new Map<string, PendingSettingAck>();
  private readonly s3DeleteQueue = new Map<string, PendingS3DeleteItem>();
  private readonly s3DeleteSettings: Pick<ChatSettingsBridge, "getSetting" | "setSetting"> | undefined;
  private s3DeleteDraining: Promise<{ remaining: number; failed: number }> | null = null;
  private settings: AccountSettingsSubscription | undefined;
  private grantAfter: number | null = null;
  private usedEnrollmentGrantCursor = false;
  private discAfter: string | null = null;
  private discRefresh = false;
  private initialGrants = false;
  private readonly revokedGrantThreads = new Set<string>();
  private readonly directory = new MachineDirectory(
    (machine, candidate) => this.commands.addProjectCandidate(machine, candidate),
    machine => this.identity.canApplyLocalProjectResult?.(machine) === true,
    (machine, project) => this.commands.projectRemove(machine, project),
    {
      list: (machine, navigation) => this.commands.listProjectFolders(machine, navigation),
      add: (machine, folder) => this.commands.addProjectFolder(machine, folder),
    },
  );
  private readonly unsubscribeConnection: () => void;

  verifiedRemovalCutoff<T>(writer: string, sign: (cutoff: CutoffItem[]) => T) {
    return this.projection.verifiedRemovalCutoff(writer, thread => this.identity.recordContext(thread), sign);
  }

  async readLocalAttachmentBlob(reference: BlobReference, signal: AbortSignal): Promise<Uint8Array> {
    if (!this.localOnly) return unsupported();
    if (this.relay.connection() !== "connected") {
      let unsubscribe = () => {};
      const connected = new Promise<void>(resolve => {
        unsubscribe = this.relay.subscribe(event => {
          if (event.type === "connection" && event.state === "connected") resolve();
        });
      });
      try {
        await waitForPair(connected, AbortSignal.any([signal, AbortSignal.timeout(8_000)]));
      } finally {
        unsubscribe();
      }
    }
    return this.blobs.legacy.download(reference, { signal });
  }

  constructor(options: Options) {
    const { identity, store, rasterizePdf, previewPlatform, artifactPlatform, publishPlatform, blobFetch, writerLocalAttachment, metadataCompactionRows, maxEagerFollowThreads, maxHotThreads, onJoinAnnouncement, localTerminalAccess, desktopProjectPicker, nativeHistoryConsent, ...transport } = options;
    this.identity = identity;
    this.store = store;
    this.artifactPlatform = artifactPlatform;
    this.compactionRows = metadataCompactionRows ?? META_COMPACTION_ROWS;
    this.maxEagerFollowThreads = Math.max(1, maxEagerFollowThreads ?? DEFAULT_MAX_EAGER_FOLLOW_THREADS);
    const settingsClock = new HlcClock(identity.deviceId);
    this.onJoinAnnouncement = onJoinAnnouncement;
    this.legacyMetadata = transport.requestMetaHistory === true;
    const projection = this.projection = new RecordProjection(
      store,
      thread => this.blobs.snapshot(thread),
      (thread, writer) => identity.writerRevocation(thread, writer),
      maxHotThreads !== undefined ? { maxHotThreads } : undefined,
    );
    if (artifactPlatform) {
      this.unsubscribeArtifacts = projection.subscribe(event => {
        if (event.type === "item" && event.item.kind === "artifact" && event.item.state === "deleted") {
          const id = event.item.artifact;
          try { artifactPlatform.host?.deleteCacheEntry?.(identity.account, id); } catch { /* Best-effort cache cleanup. */ }
          void artifactPlatform.storage?.deleteArtifactStorage(identity.account, id).catch(() => {});
        }
      });
    }
    const metadata = this.metadata = new LiveThreadMetadata(identity.deviceId,
      (thread) => projection.threadMeta(identity.cachedMetaContext(thread)));
    const sync = this.metaSync = store.getSetting && !transport.requestMetaHistory && !transport.token
      ? new ThreadMetadataSync(identity.account, store as ProjectionStore & Required<Pick<ProjectionStore, "getSetting">>,
        thread => identity.recordContext(thread))
      : undefined;
    const verifyDeletion = identity.verifyThreadDeletion?.bind(identity);
    const forgetKey = identity.retireThreadKeys?.bind(identity);
    this.relay = new RelayConnection({
      ...transport,
      activeThread: () => this.activeThreadId,
      log: line => console.warn(line),
      identity,
      ...(verifyDeletion && forgetKey && store.threadDeletionState && store.commitThreadDeletions && {
        deletions: {
          cursor: () => projection.deletionCursor(identity.account, threads => this.retireThreads(threads)),
          isDeleted: thread => projection.isDeleted(thread),
          apply: (after, next, markers) => projection.applyDeletions(
            identity.account,
            after,
            next,
            markers,
            verifyDeletion,
            threads => this.retireThreads(threads),
            (_threads, s3Refs) => this.enqueueS3Deletes(s3Refs),
          ),
        },
      }),
      projection: {
        threads: () => projection.threads(),
        recoveryThreadIds: () => projection.recoveryThreadIds(),
        thread: (thread) => projection.thread(thread),
        subscribe: (listener) => projection.subscribe(listener),
        cursor: (thread) => projection.cursor(thread),
        verifyRecord: (record) => { identity.openRecord(record.thread, record); },
        applyRecord: async (record) => {
          const previousEpoch = projection.committedTerminalThread(record.thread)?.epoch;
          const cursor = await projection.applyRecord(record, identity.recordContext(record.thread));
          metadata.head(record.thread, cursor.epoch);
          if (previousEpoch !== cursor.epoch) void this.githubPreviews?.revalidate().catch(() => {});
          this.terminals?.recheck();
          if (sync && this.metadataEpochs.get(record.thread) !== cursor.epoch) {
            this.metadataEpochs.set(record.thread, cursor.epoch);
            await this.flushMetadata(record.thread);
          }
          await this.refreshInbox(record.thread);
          return cursor;
        },
        applyRecords: async (records) => {
          const thread = records[0]!.thread;
          const previousEpoch = projection.committedTerminalThread(thread)?.epoch;
          const cursors = await projection.applyRecordBatch(records, identity.recordContext(thread));
          const lastCursor = cursors[cursors.length - 1]!;
          metadata.head(thread, lastCursor.epoch);
          if (previousEpoch !== lastCursor.epoch) void this.githubPreviews?.revalidate().catch(() => {});
          this.terminals?.recheck();
          if (sync && this.metadataEpochs.get(thread) !== lastCursor.epoch) {
            this.metadataEpochs.set(thread, lastCursor.epoch);
            await this.flushMetadata(thread);
          }
          await this.refreshInbox(thread);
          return cursors;
        },
        applyFrame: (frame) => projection.applyFrame(frame.thread, (epoch, key) => identity.openFrame(frame.thread, frame, epoch, key))
          .catch((error: unknown) => {
            if (!(error instanceof ProtocolError) || !DROPPED_FRAME_ERRORS.has(error.code)) throw error;
          }),
        applyMeta: async (message) => {
          if (await projection.applyMeta(message, identity.recordContext(message.thread))) metadata.invalidate(message.thread);
        },
        clearFrames: () => projection.clearFrames(),
        writerRevocation: (thread) => identity.writerRevocation(thread),
        beginRevokedHistory: async (thread) => {
          const stage = await projection.beginRevokedHistory(identity.recordContext(thread));
          return {
            ...stage,
            install: async () => {
              const cursor = await stage.install();
              metadata.invalidate(thread);
              return cursor;
            },
          };
        },
        refreshRevocations: async () => {
          await projection.refreshRevocations();
          this.inbox.discardRevokedWriters(thread => !!identity.writerRevocation(thread, projection.committedWriter(thread)));
          this.emitInbox();
        },
      },
      onTransferReply: message => this.blobs.receive(message),
      ...(sync && { metaSync: {
        cursor: thread => sync.cursor(thread),
        reset: async (thread, checkpoint, epoch) => {
          const result = await verifyMetadataCheckpoint(checkpoint, identity.recordContext(thread), await sync.cursor(thread), epoch,
            (blob, bytes) => this.blobs.downloadCiphertext(thread, blob, bytes));
          await sync.reset(thread, result.base, result.proofs, epoch);
          this.noteCompactionBase(thread, result.base.seq);
          metadata.invalidate(thread);
        },
        apply: async (thread, page, epoch, live) => {
          await sync.apply(thread, page, epoch);
          if (live) {
            metadata.invalidate(thread);
            this.scheduleMetadataCompaction(thread, page.next.seq);
          }
        },
        receipt: (thread, receipt) => sync.receipt(thread, receipt),
        reject: async (threadId, rejection) => {
          if (await sync.reject(threadId, rejection)) {
            for (const listener of this.listeners) {
              try { listener({ type: "metadata-outcome-unknown", threadId, digest: rejection.digest }); }
              catch { /* The pending proof is already committed. */ }
            }
          }
        },
        ready: async thread => {
          metadata.invalidate(thread);
          await this.flushMetadata(thread);
          this.scheduleMetadataCompaction(thread, (await sync.cursor(thread)).seq);
        },
      } }),
      onMessage: (message) => this.receive(identity, message, transport.token !== undefined),
      onDirectChange: machine => {
        if (machine) {
          this.ports?.routeChanged(machine);
          this.terminals?.routeChanged(machine);
          return;
        }
        this.ports?.recheck();
        this.terminals?.recheck(true);
      },
      isDirectPeer: (device, presenceOnly) => identity.isLiveRelayPeer?.(device, presenceOnly) ?? false,
      hasPrivateInventory: machine => this.directory.privateNetwork(machine)?.enabled === true,
      onDeviceListChange: () => {
        metadata.revalidateList();
        void this.githubPreviews?.revalidate().catch(() => {});
        if (identity.status === "ready") this.directory.sync(identity.discoveryDirectory());
        this.relay.revalidatePrivateRoutes();
        this.ports?.recheck();
        this.terminals?.recheck();
        this.emitInbox();
        this.userS3.refresh();
      },
      onThreadLive: () => {
        void this.githubPreviews?.revalidate().catch(() => {});
        this.terminals?.recheck();
        this.emitInbox();
      },
      onIssue: issue => {
        if (issue.closeCode === 1009) this.commands?.noteMessageTransportIssue("too_large");
        else if (issue.code === "backpressure") this.commands?.noteMessageTransportIssue("backpressure");
        else if (issue.code === "unauthorized") {
          this.commands?.noteMessageTransportIssue(issue.closeCode === 4403 && issue.closeReason === "revoked" ? "revoked" : "closed");
        }
        if (issue.code === "meta_recovery" && issue.thread) {
          this.metadataRecovery.add(issue.thread);
          for (const listener of this.listeners) {
            try { listener({ type: "metadata-recovery", threadId: issue.thread }); } catch { /* Independent UI subscriber. */ }
          }
        }
        transport.onIssue?.(issue);
      },
    });
    const signPort = identity.signDevelopmentPort?.bind(identity);
    const openPort = identity.openDevelopmentPort?.bind(identity);
    if (transport.token === undefined && signPort && openPort) {
      this.ports = new LiveDevelopmentPorts({
        current: ({ threadId, machineId }) => {
          if (this.relay.connection() !== "connected" || !this.directory.isOnline(machineId) ||
              !this.relay.directAvailable(machineId)) return false;
          try {
            const { keyring, list } = identity.recordContext(threadId);
            if (keyring.writer !== machineId) return false;
            list.requireActive(machineId, "machine");
            return true;
          } catch { return false; }
        },
        send: (target, id, body) => this.relay.send({ ...signPort(target.machineId, id, body) }, "expiresAt" in body ? body.expiresAt : undefined),
        open: openPort,
        previews: target => this.directory.developmentPortPreviews(target.machineId),
      }, Date.now, previewPlatform);
    }
    const signTerminal = identity.signTerminal?.bind(identity);
    const openTerminal = identity.openTerminal?.bind(identity);
    if (transport.token === undefined && signTerminal && openTerminal) {
      this.terminals = new LiveTerminalTransport({
        resolve: ({ threadId, machineId, instance }) => {
          const issue = this.relay.directIssue();
          if (issue === "relay_upgrade_required") throw new ProtocolError(issue, "Upgrade Bosun to use live terminal access");
          if (issue === "relay_origin_mismatch") throw new ProtocolError(issue, "Live relay origin does not match this installation");
          const thread = projection.committedTerminalThread(threadId);
          if (thread?.machine !== machineId) return;
          const target = { ...thread, thread: threadId, instance };
          // Verified discovery can arrive before the writer's live socket. Give
          // the first tab a handle to retry with instead of closing it immediately.
          if (this.directory.terminalProject(machineId, thread.project) !== instance) return;
          return this.terminalCurrent(target) === "stale" ? undefined : target;
        },
        current: target => this.terminalCurrent(target),
        send: (to, id, body, admitted) => this.relay.send({ ...signTerminal(to, id, body) }, body.expiresAt, admitted),
        cancel: (to, ids) => this.relay.cancelDirect(to, ids),
        open: openTerminal,
        log: line => console.warn(line),
      });
    }
    let wasConnected = false;
    this.unsubscribeConnection = this.relay.subscribe(event => {
      if (event.type !== "connection") return;
      if (event.state !== "connected") this.pushRegistration?.settle("unavailable");
      if (event.state === "connected") {
        wasConnected = true;
        void this.commands.resumeFirstMessages().catch(() => {});
        return;
      }
      this.compaction?.abort();
      if (identity.status === "fork" || event.state === "needs_recovery") metadata.revalidateList();
      else if (wasConnected) metadata.invalidateAll();
      wasConnected = false;
      this.ports?.disconnect();
      this.terminals?.recheck();
      this.terminals?.disconnect();
      this.directory.disconnect();
      if (identity.status === "fork" || event.state === "needs_recovery") {
        this.directory.sync({ machines: [], key: undefined });
      }
    });
    if (sync && store.getSetting && store.setSetting && identity.signMetadataCheckpoint) {
      const read = store.getSetting.bind(store);
      const write = store.setSetting.bind(store);
      this.compact = async (thread, signal) => {
        const currentRecord = () => projection.metaWriteContext(thread);
        const key = `meta.checkpoint.provenance.v0:${thread}`;
        const prior = await read(identity.account, key);
        const last = prior == null ? undefined : parseMetaCheckpoint(object(prior).checkpoint);
        const known = [await sync.cursor(thread)];
        if (last) known.push(last.base);
        return compactThreadMetadata({
          url: transport.url,
          ...(transport.allowInsecureLoopback !== undefined && { allowInsecureLoopback: transport.allowInsecureLoopback }),
          ...(transport.openSocket && { openSocket: transport.openSocket }),
          ...(blobFetch && { blobFetch }),
          identity, thread, known, record: await currentRecord(), currentRecord, signal,
          async persist(checkpoint, proofs) {
            const current = await sync.cursor(thread);
            if (current.seq === checkpoint.base.seq && !equalMetaCursor(current, checkpoint.base)) {
              throw new ProtocolError("meta_recovery", "Metadata checkpoint contradicts a verified cursor");
            }
            // Record the exact replay row or installed checkpoint that supplied each signed part's proofs.
            await write(identity.account, key, { checkpoint, proofs });
          },
        });
      };
    }
    const settings = store.getSetting && store.setSetting
      ? { getSetting: store.getSetting.bind(store), setSetting: store.setSetting.bind(store) }
      : undefined;
    this.s3DeleteSettings = settings;
    const firstMessages = settings && new FirstMessageJournal(settings, identity);
    const composerDraftStorage = settings && new ComposerDraftJournal(settings, identity.account, identity.deviceId);
    this.commands = new CommandClient(identity, this.relay, undefined, firstMessages, composerDraftStorage, thread => projection.isDeleted(thread));
    const imports = settings && new ImportContinuation(
      settings, identity, thread => this.importScope(thread),
      (machine, project) => this.directory.isRegisteredProject(machine, project),
      (machine, intent) => this.commands.continueImport(machine, intent),
    );
    this.githubPreviews = new LiveGitHubPreviews(identity.account, settings, (thread, target) => this.githubPreviewAccess(thread, target), this.commands);
    this.unsubscribePreviews = this.directory.subscribe(() => { void this.githubPreviews.revalidate().catch(() => {}); });
    this.inbox = new LiveIncomingTasks(projection, identity, this.commands, ({ thread, target }) =>
      !this.initialGrants && this.relay.connection() === "connected" &&
      this.relay.threadLive(thread) && this.directory.isOnline(target), thread => this.relay.threadLive(thread));
    this.localOnly = transport.url === LOCAL_RELAY_URL;
    this.blobs = new ThreadBlobTransfers(transport.url, message => this.relay.send(message),
      () => this.relay.supportsThreadDeletion(), blobFetch,
      transport.allowInsecureLoopback ? { allowInsecureLoopback: true } : undefined);
    this.userS3 = new LiveUserS3Storage({
      readSnapshot: () => this.identity.status === "ready" && this.relay.connection() === "connected"
        ? this.settings?.snapshot()
        : undefined,
      ...(!transport.token && identity.accountSettingsContext && identity.stageStorageSetting && {
        publishSetting: async (value, hlc) => {
          if (!this.settings || !this.identity.stageStorageSetting || this.relay.connection() !== "connected") return unsupported();
          const session = this.settings;
          const envelope = await this.identity.stageStorageSetting({ value, hlc });
          if (session !== this.settings || !this.relay.send({ ...envelope })) {
            throw new ProtocolError("backpressure", "Could not publish S3 storage setting");
          }
          const prior = this.pendingSettingAcks.get(envelope.slot);
          if (prior) {
            clearTimeout(prior.timer);
            prior.reject(new ProtocolError("conflict", "Superseded by a newer storage update"));
            this.pendingSettingAcks.delete(envelope.slot);
          }
          this.pendingSettings.set(envelope.slot, envelope);
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              const cur = this.pendingSettingAcks.get(envelope.slot);
              if (cur && cur.rev === envelope.rev) {
                this.pendingSettingAcks.delete(envelope.slot);
                this.pendingSettings.delete(envelope.slot);
                reject(new ProtocolError("timeout", "Timed out waiting for storage setting acknowledgement"));
              }
            }, SETTING_ACK_TIMEOUT_MS);
            this.pendingSettingAcks.set(envelope.slot, { rev: envelope.rev, resolve, reject, timer });
          });
        },
        nextHlc: (previous) => {
          if (previous) settingsClock.observe(previous);
          return settingsClock.tick();
        },
      }),
      removedDevices: () => (identity.removedDeviceTimestamps?.() ?? []).map(entry => ({
        name: entry.device,
        at: entry.at,
      })),
      pendingDeletes: () => this.s3DeleteCounts(),
      retryPendingDeletes: () => this.drainS3Deletes(),
      ...(blobFetch && { blobFetch }),
    });
    void this.loadS3DeleteQueue();
    this.unsubscribeUserS3 = this.userS3.subscribe(() => {
      this.blobs.resetStorageAvailability();
    });
    this.unsubscribe = this.relay.subscribe(event => {
      if (event.type !== "connection") return;
      this.attachmentConnectionGeneration++;
      if (event.state === "connected") return;
      this.rejectPendingSettingAcks("Relay disconnected before storage setting acknowledgement");
      this.blobs.disconnect();
      for (const controller of this.activeUploadControllers.values()) controller.abort();
      if (this.compactionDisabled) {
        this.compactionDisabled = false;
        this.compactionRequests.clear();
      }
      this.userS3.refresh();
    });
    const availability = (): AttachmentStorageAvailability => {
      if (this.userS3.activeForUpload()) return { available: true, backend: "user_s3" };
      const s3Mode = this.userS3.status().mode;
      if (s3Mode === "unsupported") {
        return {
          available: false,
          reason: "unsupported",
          message: "存储配置版本较新，需要更新 Bosun 才能上传附件",
        };
      }
      if (this.relay.connection() !== "connected") {
        return {
          available: false,
          reason: "offline",
          message: "网络已断开，重新连接后可上传附件",
        };
      }
      if (this.localOnly) return { available: true, backend: "local" };
      if (this.blobs.storageAvailability() === "unavailable") {
        if (s3Mode === "user_s3_paused") {
          return {
            available: false,
            reason: "paused",
            message: "当前服务器未配置附件存储，且个人 S3 已停用。请在「设置 → 存储」中启用个人 S3。",
            settingsAction: true,
          };
        }
        return {
          available: false,
          reason: "not_configured",
          message: "当前服务器未配置附件存储。请在「设置 → 存储」中配置你自己的 S3 存储桶。",
          settingsAction: true,
        };
      }
      return { available: true, backend: "server" };
    };
    const checkStorage = async (): Promise<AttachmentStorageAvailability> => {
      const current = availability();
      if (!current.available || current.backend !== "server") return current;
      if (this.blobs.storageAvailability() === "unknown") {
        await this.blobs.probeStorageAvailable();
      }
      return availability();
    };
    const files = new LiveFilePreviews(identity, this.commands, () => this.relay.connection(), rasterizePdf,
      machine => this.directory.machines().find(entry => entry.id === machine)?.name);
    const chatSettings = settings && sqliteChatSettings(settings, identity.account);
    const checkArtifact = async (thread: string, artifact: Parameters<ArtifactSourcePort["loadBytes"]>[1]) => {
      const record = await projection.record(thread, artifact.artifact);
      if (!record || record.kind !== "artifact") throw new ProtocolError("not_found", "未找到对应产物");
      const parsed = parseArtifactRecord(record);
      if (parsed.data.state !== "active") throw new ProtocolError("artifact_deleted", "该产物已被删除");
      if (
        parsed.data.version !== artifact.version ||
        parsed.data.bytes !== artifact.bytes ||
        parsed.data.sha256 !== artifact.sha256 ||
        parsed.data.blob !== artifact.blob ||
        parsed.data.fileKey !== artifact.fileKey ||
        parsed.data.storageId !== artifact.storageId
      ) {
        throw new ProtocolError("stale", "产物版本已更新，请重新加载");
      }
      return parsed.data;
    };
    const loadArtifactBytes: ArtifactSourcePort["loadBytes"] = async (thread, artifact) => {
      try {
        const data = await checkArtifact(thread, artifact);
        let plaintext: Uint8Array;
        if (data.storageId !== undefined) {
          if (!isStorageId(data.storageId) || !this.userS3.knowsStorageId(data.storageId)) {
            throw new ProtocolError("unsupported_storage", "需要更新 Bosun 或检查外部 S3 存储配置");
          }
          plaintext = await this.userS3.downloadBlob({
            size: data.bytes,
            blob: data.blob,
            fileKey: data.fileKey,
            storageId: data.storageId,
          });
        } else {
          plaintext = await this.blobs.download(thread, {
            size: data.bytes,
            blob: data.blob,
            fileKey: data.fileKey,
          });
        }
        if (projection.isDeleted(thread)) throw new ProtocolError("not_found", "会话已删除");
        if (!verifyArtifactPlaintext(plaintext, data.sha256)) {
          throw new ProtocolError("unavailable", "产物内容校验失败");
        }
        return plaintext;
      } catch (error) {
        if (error instanceof ProtocolError) throw error;
        throw new ProtocolError("unavailable", "产物内容已过期或校验失败");
      }
    };
    const artifactPublisher = publishPlatform && createArtifactPublishPort({
      ...publishPlatform,
      publisher: hereNowPublisher({ ...publishPlatform, signal: this.publishLifetime.signal }),
      load: loadArtifactBytes,
      check: async (thread, artifact) => {
        const data = await checkArtifact(thread, artifact);
        if (projection.isDeleted(thread) || data.artifactKind !== artifact.artifactKind || data.entry !== artifact.entry)
          throw new ProtocolError("stale", "产物版本已更新，请重新加载");
      },
      signal: this.publishLifetime.signal,
    });
    this.source = new SignedCommandDataSource({
      accountId: identity.account,
      storage: this.userS3,
      attachmentStorageAvailability: availability,
      checkAttachmentStorage: checkStorage,
      githubPreviews: this.githubPreviews,
      incomingTasks: this.inbox,
      permissions: {
        caps: (machineId, runtime) => {
          const machine = this.directory.machines().find(machine => machine.id === machineId);
          return Object.entries(machine?.permissionCaps ?? {}).find(([id]) => id === runtime)?.[1] ?? null;
        },
        rules: async (machineId, cursor) => {
          const result = await this.commands.permission(machineId, { op: "permission_rule_list", ...(cursor && { cursor }) });
          if ("rules" in result) return result;
          throw new ProtocolError("invalid", "Missing permission rule list");
        },
        editRule: async (machineId, input, replace) => {
          const result = await this.commands.permission(machineId, replace
            ? { ...input, op: "permission_rule_edit", rule: replace.rule, ifRevision: replace.revision }
            : { ...input, op: "permission_rule_edit" });
          if ("rule" in result) return result.rule;
          throw new ProtocolError("invalid", "Missing permission rule");
        },
        revoke: async (machineId, rule, ifRevision) => {
          await this.commands.permission(machineId, { op: "permission_rule_revoke", rule, ifRevision });
        },
        setMode: async (machineId, thread, mode) => {
          const result = await this.commands.permission(machineId, { op: "permission_mode_set", thread, mode });
          if ("mode" in result) return result.mode;
          throw new ProtocolError("invalid", "Missing effective permission mode");
        },
        subscribe: listener => this.directory.subscribe(() => listener()),
      },
      chatSettings,
      composerDraftStorage,
      ...(!transport.token && identity.accountSettingsContext && identity.stageUsageLimitSetting && {
        permissionDefaults: {
          read: () => normalizePermissionMode(this.settings?.snapshot()?.get("settings.chat.defaultPermissionMode")?.value)
            ?? "approval_required",
          publish: (value) => {
            const last = this.settings?.snapshot()?.get("settings.chat.defaultPermissionMode")?.hlc;
            const wall = Math.max(Date.now(), last?.wall ?? 0);
            return this.publishUsageLimitSetting("settings.chat.defaultPermissionMode", {
              value, hlc: { wall, n: last?.wall === wall ? last.n + 1 : 0, dev: identity.deviceId },
            });
          },
        },
        usageLimitSettings: {
          read: () => this.usageLimitDefaults(),
          update: async patch => {
            const snapshot = this.settings?.snapshot();
            if (!snapshot) return unsupported();
            const edits = [
              ["settings.chat.usageLimit.onLimit", patch.onLimit],
              ["settings.chat.usageLimit.subtasks", patch.subtasks === undefined ? undefined : patch.subtasks ? "on" : "off"],
            ] as const;
            for (const [field, value] of edits) {
              if (value === undefined) continue;
              const previous = snapshot.get(field);
              if (previous) settingsClock.observe(previous.hlc);
              await this.publishUsageLimitSetting(field, { value, hlc: settingsClock.tick() });
            }
          },
          publish: (...args) => this.publishUsageLimitSetting(...args),
        },
      }),
      developmentPorts: this.ports,
      terminalTransport: this.terminals,
      terminalClientId: this.terminals ? identity.deviceId : undefined,
      localTerminalAccess,
      ...(nativeHistoryConsent && { nativeHistoryConsent }),
      ...(desktopProjectPicker && { localProjectRegistration: {
        identify: desktopProjectPicker.identify,
        pick: async machine => {
          const result = await desktopProjectPicker.pick(machine);
          if (!result || !result.ok) return result;
          const project = this.directory.addLocalProject(machine, result.project, result.name);
          return project ? { ok: true, project } : { ok: false, reason: "unavailable" };
        },
      } }),
      deviceLabel: (device) => device === identity.deviceId ? "这台 Mac" : undefined,
      connection: () => this.relay.connection(),
      accountThreadDeletion: () => this.relay.supportsThreadDeletion(),
      ...((sync || this.legacyMetadata) && {
        setThreadArchived: (thread: string, archived: boolean) => this.setArchived(thread, archived),
        setThreadPinned: (thread: string, pinned: boolean) => this.setPinned(thread, pinned),
        setThreadTitle: (thread: string, title: string) => this.setTitle(thread, title),
        setThreadTicket: (thread: string, ticket: string | null) => this.setTicket(thread, ticket),
        setThreadWorkStatus: (thread: string, status: WorkStatus | null) => this.setWorkStatus(thread, status),
        setThreadReadUpTo: (thread: string, position: ReadPosition) => this.setReadUpTo(thread, position),
      }),
      ...(sync && {
        publishDraft: (thread, draft) => this.publishDraft(thread, draft),
        metadataEdits: {
          uncertain: thread => sync.uncertain(thread),
          reapply: (thread, digest) => this.reapplyMetadata(thread, digest),
        },
      }),
      ...(options.recovery?.complete && { retryVerifiedHistory: () => this.relay.retryRecovery() }),
      subscribe: (listener) => {
        const relay = this.relay.subscribe(listener);
        const directory = this.directory.subscribe(listener);
        const threadMetadata = metadata.subscribe(listener);
        this.listeners.add(listener);
        for (const threadId of this.metadataRecovery) listener({ type: "metadata-recovery", threadId });
        return () => { relay(); directory(); threadMetadata(); this.listeners.delete(listener); };
      },
      machines: async () => this.directory.machines(),
      retryMachineDiscovery: () => {
        if (this.relay.connection() === "connected" && !this.initialGrants) this.refreshDiscovery(identity.account);
      },
      ...(options.removeMachine && { removeMachine: options.removeMachine }),
      confirmMachineContact: (machine, at) => this.directory.confirmContact(machine, at),
      projectSource: this.directory,
      ...(imports && {
        canContinueImportedThread: (summary: ThreadSummary | null | undefined) => {
          const origin = summary?.imported?.data;
          return !!origin && !summary.writerRevoked && origin.machine === summary.location.machineId &&
            isNativeImportSource(origin.importedFrom.source);
        },
        continueImportedThread: (thread, method) => imports.continue(thread, method),
      }),
      threads: async () => {
        const threads = await projection.threads();
        for (const { id } of threads) metadata.observe(id);
        return threads;
      },
      thread: async (thread) => {
        this.activeThreadId = thread;
        projection.setActiveThread(thread);
        this.ensureFollowed(thread);
        const snapshot = await projection.thread(thread);
        metadata.observe(thread);
        void projection.attachmentBlobs(thread).then(ids =>
          projection.isDeleted(thread) ? undefined : this.blobs.touch(thread, ids)).catch(() => {});
        return snapshot;
      },
      timeline: (id, ...rest) => {
        this.ensureFollowed(id);
        return projection.timeline(id, ...rest);
      },
      workLogActivity: (...args) => projection.workLogActivity(...args),
      around: (id, ...rest) => {
        this.ensureFollowed(id);
        return projection.around(id, ...rest);
      },
      searchMessages: (...args) => projection.searchMessages(...args),
      status: () => projection.status(),
      watchWorktreeAccess: (listener) => files.watchWorktreeAccess(listener),
      listFiles: (...args) => files.listFiles(...args),
      readFile: (...args) => files.readFile(...args),
      readProjectBlob: (...args) => files.readProjectBlob(...args),
      searchFiles: (...args) => files.searchFiles(...args),
      openFileInEditor: (...args) => files.openFileInEditor(...args),
      prepareNewThreadScope: (machineId) => {
        if (!isDeviceId(machineId)) return undefined;
        const { thread, nonce } = newThread(identity.account, machineId);
        return { thread, nonce };
      },
      cancelAttachmentUpload: (threadId, attachmentId) => {
        const key = JSON.stringify([threadId, attachmentId]);
        this.cancelledUploads.add(key);
        this.activeUploadControllers.get(key)?.abort();
      },
      uploadAttachment: (threadId, attachment) => {
        const key = JSON.stringify([threadId, attachment.id]);
        const pending = this.queuedUploads.get(key);
        if (pending) return pending;
        this.cancelledUploads.delete(key);
        const publish = (updated: PendingAttachment) => {
          if (projection.isDeleted(threadId) || this.cancelledUploads.has(key)) return;
          for (const listener of this.listeners) {
            try { listener({ type: "upload", threadId, attachment: updated }); } catch { /* UI listeners are independent. */ }
          }
        };
        const controller = new AbortController();
        this.activeUploadControllers.set(key, controller);
        const upload = this.uploads.then(async () => {
          if (projection.isDeleted(threadId) || this.cancelledUploads.has(key)) return;
          const { picked, ...rest } = attachment;
          try {
            const limit = attachment.kind === "image" ? ATTACHMENT_MAX_IMAGE_BYTES : ATTACHMENT_MAX_FILE_BYTES;
            if (!picked) throw new Error("unreadable");
            if (!Number.isSafeInteger(picked.size) || picked.size !== attachment.bytes || picked.size > limit) {
              throw new Error(attachment.kind === "image" ? "too_large_image" : "too_large_file");
            }
            const pre = availability();
            if (!pre.available) {
              if (pre.reason === "offline") throw new ProtocolError("offline", pre.message);
              if (pre.reason === "not_configured" || pre.reason === "paused") {
                throw new ProtocolError("storage_unavailable", "未配置附件存储");
              }
              throw new ProtocolError("unsupported_storage", pre.message);
            }
            if (controller.signal.aborted) throw new ProtocolError("offline", "网络已断开");
            publish({ ...rest, status: "uploading", progress: 0.02 });
            const bytes = await picked.arrayBuffer();
            if (projection.isDeleted(threadId) || this.cancelledUploads.has(key)) return;
            if (controller.signal.aborted) throw new ProtocolError("offline", "网络已断开");
            const raw = new Uint8Array(bytes);
            // Server `scopedAccess` requires the writer's epoch-0 `k1` grant before accepting a
            // thread-scoped `blob_put`. Pre-creation new-thread attachments therefore stay unscoped
            // until `projection.committedWriter(threadId)` is established, while still using the
            // deterministic thread descriptor when creating the thread.
            const committed = this.userS3.activeForUpload()
              ? await this.userS3.uploadBlob(raw, {
                signal: controller.signal,
                onProgress: progress => publish({ ...rest, status: "uploading", progress }),
              })
              : await this.blobs.upload(
                this.relay.supportsThreadDeletion() && projection.committedWriter(threadId) ? threadId : null,
                raw,
                {
                  signal: controller.signal,
                  onProgress: progress => publish({ ...rest, status: "uploading", progress }),
                },
              );
            if (this.cancelledUploads.has(key)) return;
            publish({ ...rest, status: "encrypted", progress: 1, committed });
          } catch (error) {
            if (this.cancelledUploads.has(key)) return;
            publish({ ...attachment, status: "failed", error: classifyUploadError(error) });
          }
        });
        this.queuedUploads.set(key, upload);
        const completed = () => {
          this.queuedUploads.delete(key);
          if (this.activeUploadControllers.get(key) === controller) {
            this.activeUploadControllers.delete(key);
          }
          this.cancelledUploads.delete(key);
        };
        void upload.then(completed, completed);
        this.uploads = upload.catch(() => {});
        return upload;
      },
      readAttachment: async (thread, item, attachmentId, signal) => {
        const generation = this.attachmentConnectionGeneration;
        let stage: AttachmentReadStage = "record";
        try {
          signal?.throwIfAborted();
          const record = await projection.attachmentRecord(thread, item, attachmentId);
          signal?.throwIfAborted();
          if (!record) throw new ProtocolError("attachment_not_synced", "还没同步到这台设备");
          if ((record.kind !== "user_message" && record.kind !== "tool_call" && record.kind !== "command" && record.kind !== "assistant_message") ||
              !Array.isArray(record.data.attachments)) {
            throw new ProtocolError("attachment_not_synced", "还没同步到这台设备");
          }
          const attachment = record.data.attachments.map(object).find(value => value.id === attachmentId);
          if (!attachment) throw new ProtocolError("attachment_not_synced", "还没同步到这台设备");
          const { name, mime, size, blob, fileKey, storageId, writerLocal } = attachment;
          if (typeof name !== "string" || typeof mime !== "string" || typeof size !== "number" ||
              typeof blob !== "string" || typeof fileKey !== "string") {
            throw new ProtocolError("attachment_corrupted", "校验失败（内容不一致）");
          }
          let bytes: Uint8Array;
          if (writerLocal === true) {
            stage = "writer_local";
            if (storageId !== undefined || (record.kind !== "tool_call" && record.kind !== "assistant_message")) {
              throw new ProtocolError("attachment_corrupted", "校验失败（内容不一致）");
            }
            const writer = projection.committedWriter(thread);
            const readSignal = signal ? AbortSignal.any([signal, this.publishLifetime.signal]) : this.publishLifetime.signal;
            const local = writer && writerLocalAttachment && await writerLocalAttachment({
              account: identity.account, relay: transport.url, writer, reference: { size, blob, fileKey },
            }, readSignal);
            if (!local) throw new ProtocolError("attachment_writer_local", "仅保存在生成它的设备上");
            bytes = local;
          } else if (storageId !== undefined) {
            stage = "external_s3";
            if (!isStorageId(storageId) || !this.userS3.knowsStorageId(storageId)) {
              throw new ProtocolError("unsupported_storage", "需要更新 Bosun");
            }
            bytes = await this.userS3.downloadBlob({ size, blob, fileKey, storageId }, signal ? { signal } : undefined);
          } else {
            stage = "session";
            if (this.relay.connection() !== "connected") {
              throw new ProtocolError("attachment_not_synced", "还没同步到这台设备");
            }
            stage = "blob_get";
            bytes = await this.blobs.download(thread, { size, blob, fileKey }, { signal, onStage: current => { stage = current; } });
          }
          signal?.throwIfAborted();
          if (projection.isDeleted(thread)) throw new ProtocolError("attachment_expired", "附件已过期");
          // A revocation or replacement can commit while the bytes are in flight.
          if (record.kind === "tool_call" && record.status === "completed" && projection.isThreadHot(thread)) {
            const current = projection.committedRecord(thread, item);
            const refs = current?.data.attachments;
            if (current !== record && !(current?.kind === "tool_call" && current.status === "completed" &&
                Array.isArray(refs) && refs.map(object).some(ref => ref.id === attachmentId && ref.blob === blob &&
                  ref.fileKey === fileKey && ref.storageId === storageId && ref.writerLocal === writerLocal))) {
              throw new ProtocolError("attachment_not_synced", "附件已更新，请重新读取");
            }
          }
          return { bytes, name, mime };
        } catch (error) {
          if (signal?.aborted) throw new ProtocolError("cancelled", "已取消读取");
          throw new AttachmentReadFailure(classifyReadAttachmentError(error), stage, generation !== this.attachmentConnectionGeneration);
        }
      },
      artifactAccount: identity.account,
      ...(artifactPlatform && { artifactPlatform }),
      loadArtifactBytes,
      ...(artifactPublisher && { artifactPublisher }),
      // No `fetchFile`: a live message carries its files as relay blobs (`readAttachment`), and §5 has no operation that
      // pulls a file kept on a machine. The thread snapshot offers no preview sources, and `capture_ref` captures only
      // timeline selections (the command source handles those), so a file range or image reaches here only by mistake.
      previewSource: referenceCaptureUnavailable,
      createReference: referenceCaptureUnavailable,
      limits: {
        now: Date.now,
        snapshot: () => projection.limits(),
        subscribe: listener => projection.subscribe(event => {
          if (event.type === "thread" || event.type === "thread-deleted") listener(projection.limits());
        }),
        limitResume: unsupported,
        retryNow: unsupported,
        reassign: unsupported,
        cancelAttempt: unsupported,
      },
    }, {
      canDeleteThread: (thread, writer) => identity.canDeleteThread?.(thread, writer) === true,
      committedRecord: (thread, item) => projection.committedRecord(thread, item),
      threadLive: (thread) => this.relay.threadLive(thread),
      initialMessage: (thread) => projection.initialMessage(thread),
      activeMachine: (thread, machine) => {
        try {
          identity.cachedMetaContext(thread).list.requireActive(machine, "machine");
          return true;
        } catch {
          return false;
        }
      },
      activeRun: (thread) => projection.activeRun(thread),
      record: (thread, item) => projection.record(thread, item),
      waitForChildHeader: async (thread, expectedWriter) => {
        if (projection.isDeleted(thread) || identity.writerRevocation(thread) || this.relay.connection() === "offline") return;
        // Only a verified key grant can release a deferred subscription. Fresh
        // grants arrive through the normal account stream and follow there.
        try {
          const writer = identity.cachedMetaContext(thread).keyring.writer;
          if (writer && writer !== expectedWriter) return;
          if (writer) this.ensureFollowed(thread);
        } catch (error) {
          if (!(error instanceof ProtocolError) || error.code !== "missing_key") throw error;
        }
        return projection.waitForThreadHeader(thread).catch(error => {
          if (!(error instanceof ProtocolError) || error.code !== "unavailable") throw error;
          return undefined;
        });
      },
      threadRecords: (thread) => projection.threadRecords(thread),
      timelineVersion: async (thread, item) => {
        const version = await projection.timelineVersion(thread, item);
        const { keyring, list } = identity.recordContext(thread);
        const machine = keyring.writer;
        if (!version || !machine || version.epoch !== keyring.current?.fromEpoch) return;
        list.requireOpen();
        list.requireActive(machine, "machine");
        return { ...version, machine };
      },
      waitForReference: (thread, ref) => projection.waitForReference(thread, ref),
      reference: async (ref, scope) => {
        const threads = scope ? [scope] : (await projection.threads()).map(({ id }) => id);
        for (const thread of threads) {
          let writer: string | undefined;
          try {
            writer = identity.recordContext(thread).keyring.writer;
          } catch (error) {
            if (!(error instanceof ProtocolError) || error.code !== "missing_key") throw error;
          }
          if (!writer) continue;
          const record = await projection.record(thread, ref);
          if (record?.kind === "ref") return { thread, machine: writer, record };
        }
      },
    }, this.commands);
  }

  threadMeta(thread: string, now?: number): Promise<ThreadMetaView> {
    return this.projection.threadMeta(this.identity.recordContext(thread), now);
  }

  /** Explicit maintenance entry point for the active, negotiated metadata stream. */
  async compactMetadata(thread: string): Promise<MetaStreamCursor | undefined> {
    if (!this.compact || !this.relay.metadataCompactionSubscription(thread)) {
      throw new ProtocolError("unsupported_op", "Metadata compaction requires a live compatible metadata subscription");
    }
    if (this.compaction) throw new ProtocolError("backpressure", "Metadata compaction is already in progress");
    const attempt = this.compaction = new AbortController();
    try {
      const { base, installed } = await this.compact(thread, attempt.signal);
      const atQuota = this.compactionRequests.get(thread)?.atQuota;
      this.noteCompactionBase(thread, base.seq);
      if (!attempt.signal.aborted && atQuota) this.resumeQuotaMetadata(thread, base.seq);
      return installed ? base : undefined;
    } finally {
      delete this.compaction;
      this.pumpMetadataCompaction();
    }
  }

  private scheduleMetadataCompaction(thread: string, seq: number, atQuota = false): void {
    if (!this.compact || this.compactionDisabled) return;
    const base = this.compactionBases.get(thread) ?? 0;
    if (atQuota && seq <= base) this.resumeQuotaMetadata(thread, base);
    const prior = this.compactionRequests.get(thread);
    atQuota ||= prior?.atQuota === true;
    if (seq > base && (atQuota || seq - base >= this.compactionRows)) {
      if (!prior || seq > prior.seq) {
        this.compactionRequests.set(thread, { seq, atQuota, attempts: 0, retryAt: prior?.retryAt ?? 0 });
      } else if (atQuota && !prior.atQuota) {
        prior.atQuota = true;
        prior.attempts = 0;
      }
    }
    this.pumpMetadataCompaction();
  }

  private noteCompactionBase(thread: string, seq: number): void {
    if (seq <= (this.compactionBases.get(thread) ?? 0)) return;
    this.compactionBases.set(thread, seq);
    const next = this.compactionRequests.get(thread);
    if (next && (next.seq <= seq || (!next.atQuota && next.seq - seq < this.compactionRows))) {
      this.compactionRequests.delete(thread);
    }
  }

  private resumeQuotaMetadata(thread: string, base: number): void {
    // A quota reply may arrive on the publication socket after the checkpoint receipt.
    if (base <= (this.compactionResends.get(thread) ?? 0) || !this.relay.metadataCompactionSubscription(thread)) return;
    this.compactionResends.set(thread, base);
    this.relay.refreshMetadataSubscription(thread);
  }

  private pumpMetadataCompaction(): void {
    clearTimeout(this.compactionTimer);
    if (this.compaction || this.compactionDisabled) return;
    let next: [string, CompactionRequest] | undefined;
    for (const [thread, request] of this.compactionRequests) {
      if (request.attempts >= META_COMPACTION_TRIES || !this.relay.metadataCompactionSubscription(thread)) continue;
      if (!next || request.retryAt < next[1].retryAt) next = [thread, request];
    }
    if (!next) return;
    const [thread, request] = next;
    this.compactionTimer = setTimeout(() => {
      const subscription = this.relay.metadataCompactionSubscription(thread);
      if (!subscription) return this.pumpMetadataCompaction();
      const attempt = ++request.attempts;
      void this.compactMetadata(thread).catch(error => {
        if (error instanceof ProtocolError && error.code === "meta_prune_disabled" &&
            this.relay.metadataCompactionSubscription(thread) === subscription) {
          this.compactionDisabled = true;
        }
        request.retryAt = Date.now() + META_COMPACTION_RETRY_MS * 2 ** (attempt - 1);
        this.pumpMetadataCompaction();
      });
    }, Math.max(0, request.retryAt - Date.now()));
  }

  /** Number of idle background threads deferred for on-demand relay subscription until selected. */
  deferredFollowCount(): number {
    return this.deferredFollowThreads.size;
  }

  /** Whether `thread` is currently deferred for on-demand relay subscription. */
  isDeferredFollow(thread: string): boolean {
    return this.deferredFollowThreads.has(thread);
  }

  private ensureFollowed(thread: string): void {
    if (!this.deferredFollowThreads.delete(thread)) return;
    if (this.projection.isDeleted(thread)) return;
    if (this.identity.writerRevocation(thread)) return;
    this.relay.follow(thread);
    this.relay.retryRevokedHistory(thread);
    void this.flushMetadata(thread).catch(() => {});
  }

  private async prepareStartupFollowPlan(): Promise<void> {
    // Reverify every saved anchor before consulting metadata or limiting idle subscriptions.
    if (this.relay.recoveryPending()) {
      this.startupHeaders = null;
      this.startupEagerThreads = null;
      return;
    }
    const raw = await this.store.listThreads().catch(() => []) as CachedThreadHeader[];
    const headers = new Map<string, CachedThreadHeader>();
    const eager = new Set<string>();
    const idleCandidates: CachedThreadHeader[] = [];
    for (const row of raw) {
      if (!row || typeof row.id !== "string" || this.projection.isDeleted(row.id)) continue;
      headers.set(row.id, row);
      const urgent = row.id === this.activeThreadId || isInboxHeader(row) || cachedHeaderUrgent(row);
      const hasPendingMeta = !urgent && this.metaSync ? (await this.metaSync.pending(row.id).catch(() => [])).length > 0 : false;
      if (urgent || hasPendingMeta) eager.add(row.id);
      else idleCandidates.push(row);
    }
    // Follow the most recent non-archived threads first, up to the eager follow cap.
    idleCandidates.sort((a, b) => Number(a.archived === true) - Number(b.archived === true)
      || cachedHeaderUpdatedAt(b) - cachedHeaderUpdatedAt(a));
    for (const row of idleCandidates) {
      if (eager.size >= this.maxEagerFollowThreads) break;
      eager.add(row.id);
    }
    this.startupHeaders = headers;
    this.startupEagerThreads = eager;
  }

  private shouldFollowDuringStartup(thread: string): { eager: boolean; checkInbox: boolean } {
    const headers = this.startupHeaders;
    const eagerSet = this.startupEagerThreads;
    if (!headers || !eagerSet) return { eager: true, checkInbox: true };
    const cached = headers.get(thread);
    if (!cached) return { eager: true, checkInbox: true };
    const inbox = isInboxHeader(cached);
    const eager = thread === this.activeThreadId || inbox || eagerSet.has(thread);
    return { eager, checkInbox: inbox };
  }

  /** Accept local ownership of a signed edit until the relay returns a matching outcome. */
  async writeMeta(thread: string, update: MetaUpdate): Promise<void> {
    this.ensureFollowed(thread);
    const cursor = await this.projection.metaWriteContext(thread);
    if (!cursor.seq) throw new ProtocolError("unknown_thread", "Metadata requires an applied thread head");
    const envelope = this.identity.signMeta(thread, cursor.epoch, update, cursor.parentThread);
    if (this.metaSync) {
      await this.metaSync.queue(thread, envelope);
      await this.flushMetadata(thread);
      return;
    }
    if (!this.legacyMetadata) throw new ProtocolError("unsupported_op", "Verified metadata publication needs the durable store");
    if (!this.relay.send({ ...envelope })) throw new ProtocolError("backpressure", "Could not publish thread metadata");
    if (await this.projection.applyMeta(envelope, this.identity.recordContext(thread))) this.metadata.invalidate(thread);
  }

  /** Archive or unarchive: a signed `archived` edit (§6) whose clock is newer than the value this device sees, so it wins
   * over it. The projection shows it once the relay returns the edit; offline the proof waits in the durable outbox. */
  private async setArchived(thread: string, archived: boolean): Promise<void> {
    const { fields } = await this.projection.threadMeta(this.identity.recordContext(thread));
    const clock = new HlcClock(this.identity.deviceId);
    if (fields.archived) clock.observe(fields.archived.hlc);
    await this.writeMeta(thread, { field: "archived", value: archived, hlc: clock.tick() });
  }

  /** Pin or unpin: a signed `pinned` edit, clocked past the visible value exactly as `setArchived`. */
  private async setPinned(thread: string, pinned: boolean): Promise<void> {
    const { fields } = await this.projection.threadMeta(this.identity.recordContext(thread));
    const clock = new HlcClock(this.identity.deviceId);
    if (fields.pinned) clock.observe(fields.pinned.hlc);
    await this.writeMeta(thread, { field: "pinned", value: pinned, hlc: clock.tick() });
  }

  /** Rename: a signed `title` edit. The caller trims; the 200 code point bound of §6 is checked again here. */
  private async setTitle(thread: string, title: string): Promise<void> {
    if (!title || [...title].length > 200) throw new ProtocolError("too_large", "Title exceeds the metadata limit");
    const { fields } = await this.projection.threadMeta(this.identity.recordContext(thread));
    const clock = new HlcClock(this.identity.deviceId);
    if (fields.title) clock.observe(fields.title.hlc);
    await this.writeMeta(thread, { field: "title", value: title, hlc: clock.tick() });
  }

  /** Ticket key: a signed `ticket` edit (§6), trimmed and bounded to 64 code points, or null to clear. */
  private async setTicket(thread: string, ticket: string | null): Promise<void> {
    const clean = ticket === null ? null : ticket.trim();
    if (clean !== null) {
      if (!clean) throw new ProtocolError("invalid", "Ticket cannot be empty");
      if ([...clean].length > TICKET_MAX) throw new ProtocolError("too_large", "Ticket exceeds the metadata limit");
    }
    const { fields } = await this.projection.threadMeta(this.identity.recordContext(thread));
    const clock = new HlcClock(this.identity.deviceId);
    if (fields.ticket) clock.observe(fields.ticket.hlc);
    await this.writeMeta(thread, { field: "ticket", value: clean, hlc: clock.tick() });
  }

  /** Work status: a signed `workStatus` edit (§6), or null to clear back to automatic state. */
  private async setWorkStatus(thread: string, status: WorkStatus | null): Promise<void> {
    const { fields } = await this.projection.threadMeta(this.identity.recordContext(thread));
    const clock = new HlcClock(this.identity.deviceId);
    if (fields.workStatus) clock.observe(fields.workStatus.hlc);
    await this.writeMeta(thread, { field: "workStatus", value: status, hlc: clock.tick() });
  }

  /** The read position: a signed `readUpTo` edit. Nothing is signed for a position at or behind the verified one, since
   * the field merges by max (§6) and such an edit could never show. */
  private async setReadUpTo(thread: string, position: ReadPosition): Promise<void> {
    const { fields } = await this.projection.threadMeta(this.identity.recordContext(thread));
    const visible = fields.readUpTo;
    if (visible && compareReadPosition(position, visible.value as ReadPosition) <= 0) return;
    const clock = new HlcClock(this.identity.deviceId);
    if (visible) clock.observe(visible.hlc);
    await this.writeMeta(thread, { field: "readUpTo", value: { epoch: position.epoch, seq: position.seq }, hlc: clock.tick() });
  }

  private async publishDraft(thread: string, value: MetaDraft | null): Promise<void> {
    if (!this.metaSync) throw new ProtocolError("unsupported_op", "Draft publication needs the durable metadata store");
    if (value && new TextEncoder().encode(value.text).length > 65_536) {
      throw new ProtocolError("too_large", "Draft text exceeds the metadata byte limit");
    }
    const cursor = await this.projection.metaWriteContext(thread);
    if (!cursor.seq) throw new ProtocolError("unknown_thread", "Draft publication requires an applied thread head");
    const device = this.identity.deviceId;
    await this.metaSync.queueDraft(thread, device, hlc =>
      this.identity.signMeta(thread, cursor.epoch, { field: `draft:${device}`, value, hlc }, cursor.parentThread));
    await this.flushMetadata(thread);
  }

  private async reapplyMetadata(thread: string, digest: string): Promise<void> {
    if (!this.metaSync) return unsupported();
    const cursor = await this.projection.metaWriteContext(thread);
    if (!cursor.seq) throw new ProtocolError("unknown_thread", "Metadata requires an applied thread head");
    const context = this.identity.recordContext(thread);
    const { fields } = await this.projection.threadMeta(context);
    const device = this.identity.deviceId;
    await this.metaSync.reapply(thread, digest, async (original, draftClock) => {
      if (original.author !== device) throw new ProtocolError("wrong_author", "This device did not sign the original edit");
      const update = authenticateThreadMeta(original, context).open(cursor.epoch);
      if (!update) throw new ProtocolError("missing_key", "The original edit cannot be opened at this thread head");
      const clock = new HlcClock(device);
      clock.observe(update.hlc);
      const visible = fields[update.field];
      if (visible) clock.observe(visible.hlc);
      const draft = update.field === `draft:${device}`;
      if (draft && !(await this.source.chatSettings?.readAccount())?.syncDrafts) {
        throw new ProtocolError("unsupported_op", "Draft sync is disabled on this device");
      }
      if (draft && draftClock?.dev === device) clock.observe(draftClock);
      const hlc = clock.tick();
      return {
        envelope: this.identity.signMeta(thread, cursor.epoch, { ...update, hlc }, cursor.parentThread),
        ...(draft && { draftClock: hlc }),
      };
    });
    await this.flushMetadata(thread);
  }

  private async flushMetadata(thread: string): Promise<void> {
    const subscription = this.relay.metadataSubscription(thread);
    if (!subscription) return;
    const pending = await this.metaSync?.pending(thread);
    if (!pending?.length) return;
    const cursor = await this.projection.metaWriteContext(thread);
    if (!cursor.seq) return;
    try { this.identity.requireMetaPublication(thread, cursor.epoch, cursor.parentThread); }
    catch (error) {
      if (error instanceof ProtocolError) return; // Keep the original proof through a disconnect or rotation.
      throw error;
    }
    for (const proof of pending) {
      if (parseMetaEnvelope(JSON.parse(proof.text)).author !== this.identity.deviceId) continue;
      if (!this.relay.sendMetadata(thread, subscription, proof)) return;
    }
  }

  supportsPush(): boolean { return this.relay.supportsPush(); }
  supportsFcm(): boolean { return this.relay.supportsFcm(); }

  registerPush(message: PushRegistration | FcmPushRegistration): Promise<PushRegistrationResult> {
    const supported = message.t === "push_register_fcm" ? this.relay.supportsFcm() : this.relay.supportsPush();
    if (!supported || this.pushRegistration) return Promise.resolve("unavailable");
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        // The v0 acknowledgement has no request id. Retire this socket before retrying.
        this.relay.retryTransport();
        this.pushRegistration?.settle("unavailable");
      }, 3_000);
      this.pushRegistration = {
        settle: value => { clearTimeout(timer); this.pushRegistration = undefined; resolve(value); },
      };
      if (!this.relay.send(message)) this.pushRegistration?.settle("unavailable");
    });
  }

  start(): void { this.relay.start(); }

  setRelayForeground(foreground: boolean): void { this.relay.setForeground(foreground); }

  stop(): void {
    this.deferredFollowThreads.clear();
    this.startupHeaders = null;
    this.startupEagerThreads = null;
    this.activeThreadId = null;
    this.publishLifetime.abort();
    this.rejectPendingSettingAcks("Session stopped before storage setting acknowledgement");
    this.compactionRequests.clear();
    clearTimeout(this.compactionTimer);
    this.compaction?.abort();
    this.metadata.stop();
    this.ports?.disconnect();
    this.terminals?.stop();
    this.pushRegistration?.settle("unavailable");
    this.relay.stop();
    this.unsubscribe();
    this.unsubscribeUserS3();
    this.blobs.disconnect();
    this.githubPreviews.close();
    this.unsubscribePreviews();
    this.unsubscribeArtifacts?.();
    this.commands.close();
    this.unsubscribeConnection();
  }

  private rejectPendingSettingAcks(message: string): void {
    for (const [slot, pending] of this.pendingSettingAcks) {
      clearTimeout(pending.timer);
      pending.reject(new ProtocolError("closed", message));
      this.pendingSettingAcks.delete(slot);
    }
  }

  private s3DeleteKey(ref: Pick<S3AttachmentRef, "storageId" | "fileKey" | "blob">): string {
    return `${ref.storageId}:${ref.fileKey}:${ref.blob}`;
  }

  private s3DeleteCounts(): { pending: number; failed: number } {
    let failed = 0;
    for (const item of this.s3DeleteQueue.values()) {
      if (item.failed) failed++;
    }
    return { pending: this.s3DeleteQueue.size, failed };
  }

  private async loadS3DeleteQueue(): Promise<void> {
    if (!this.s3DeleteSettings) return;
    try {
      const saved = await this.s3DeleteSettings.getSetting(this.identity.account, S3_DELETE_OUTBOX_KEY);
      if (!Array.isArray(saved)) return;
      for (const raw of saved) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Partial<PendingS3DeleteItem>;
        if (typeof item.storageId === "string" && typeof item.fileKey === "string" && typeof item.blob === "string") {
          const entry: PendingS3DeleteItem = {
            thread: typeof item.thread === "string" ? item.thread : "",
            storageId: item.storageId,
            fileKey: item.fileKey,
            blob: item.blob,
            attempts: typeof item.attempts === "number" ? item.attempts : 0,
            failed: item.failed === true,
          };
          const key = this.s3DeleteKey(entry);
          if (!this.s3DeleteQueue.has(key)) this.s3DeleteQueue.set(key, entry);
        }
      }
      if (this.s3DeleteQueue.size > 0) {
        this.userS3.refresh();
        void this.drainS3Deletes();
      }
    } catch { /* ignore unreadable queue */ }
  }

  private async persistS3DeleteQueue(): Promise<void> {
    if (!this.s3DeleteSettings) return;
    try {
      await this.s3DeleteSettings.setSetting(
        this.identity.account,
        S3_DELETE_OUTBOX_KEY,
        [...this.s3DeleteQueue.values()],
      );
    } catch { /* persistence errors will retry on next mutation */ }
  }

  private async enqueueS3Deletes(refs: readonly S3AttachmentRef[]): Promise<void> {
    if (!refs.length) return;
    let added = false;
    for (const ref of refs) {
      const key = this.s3DeleteKey(ref);
      if (!this.s3DeleteQueue.has(key)) {
        this.s3DeleteQueue.set(key, { ...ref, attempts: 0, failed: false });
        added = true;
      }
    }
    if (!added) return;
    await this.persistS3DeleteQueue();
    this.userS3.refresh();
    void this.drainS3Deletes();
  }

  private drainS3Deletes(): Promise<{ remaining: number; failed: number }> {
    if (this.s3DeleteDraining) return this.s3DeleteDraining;
    const run = (async () => {
      if (this.s3DeleteQueue.size === 0) return { remaining: 0, failed: 0 };
      let changed = false;
      for (const [key, item] of [...this.s3DeleteQueue.entries()]) {
        if (!this.userS3.knowsStorageId(item.storageId)) continue;
        try {
          const deleted = await this.userS3.deleteObject(item.storageId, item.fileKey, item.blob);
          if (deleted) {
            this.s3DeleteQueue.delete(key);
            changed = true;
          }
        } catch {
          item.attempts += 1;
          item.failed = true;
          changed = true;
        }
      }
      if (changed) {
        await this.persistS3DeleteQueue();
        this.userS3.refresh();
      }
      const counts = this.s3DeleteCounts();
      return { remaining: counts.pending, failed: counts.failed };
    })().finally(() => {
      if (this.s3DeleteDraining === run) this.s3DeleteDraining = null;
    });
    this.s3DeleteDraining = run;
    return run;
  }

  private async githubPreviewAccess(thread: string, target: GitHubTarget) {
    try {
      if (!this.projection.committedTerminalThread(thread)) await this.projection.thread(thread);
      const scope = this.projection.committedTerminalThread(thread);
      if (!scope || this.identity.writerRevocation(thread, scope.machine)) return null;
      const { list, keyring } = this.identity.cachedMetaContext(thread);
      list.requireActive(this.identity.deviceId, "client");
      list.requireActive(scope.machine, "machine");
      if (keyring.writer !== scope.machine || (keyring.current?.fromEpoch ?? -1) > scope.epoch) return null;
      const repo = this.directory.registeredRemote(scope.machine, scope.project);
      if (repo !== undefined && repo?.toLowerCase() !== `github.com/${target.repo}`) return null;
      return { ...scope, online: this.identity.status === "ready" && this.relay.connection() === "connected" &&
        this.directory.isOnline(scope.machine) };
    } catch (error) {
      if (error instanceof ProtocolError && (error.code === "revoked_device" || error.code === "not_client")) return null;
      return undefined;
    }
  }

  private importScope(thread: string) {
    const { identity, relay } = this;
    if (identity.status !== "ready" || relay.connection() !== "connected" || !relay.threadLive(thread)) return;
    const scope = this.projection.committedImportThread(thread);
    if (!scope || !this.directory.isOnline(scope.machine) || identity.writerRevocation(thread, scope.machine)) return;
    try {
      const { list, keyring } = identity.recordContext(thread);
      list.requireOpen();
      list.requireActive(identity.deviceId, "client");
      list.requireActive(scope.machine, "machine");
      if (keyring.writer === scope.machine && keyring.current && keyring.current.fromEpoch <= scope.epoch) return scope;
    } catch {
      // Cached or revoked authority cannot authorize a new continuation.
    }
  }

  private terminalCurrent({ thread, machine, project, epoch, instance }: TerminalTarget): TerminalAvailability {
    const { identity } = this;
    if (identity.status === "fork" || identity.writerRevocation(thread, machine)) return "stale";
    const current = this.projection.committedTerminalThread(thread);
    if (current?.machine !== machine || current.project !== project || current.epoch !== epoch) return "stale";
    const advertised = this.directory.terminalProject(machine, project);
    if (advertised !== undefined && advertised !== instance) return "stale";
    const ready = identity.status === "ready";
    let context: ReturnType<ClientIdentityPort["recordContext"]> | undefined;
    try {
      context = ready ? identity.recordContext(thread) : identity.terminalContext?.(thread);
      if (context) {
        const { list, keyring } = context;
        list.requireActive(identity.deviceId, "client");
        list.requireActive(machine, "machine");
        if (keyring.writer !== machine || (keyring.current?.fromEpoch ?? -1) > epoch) return "stale";
      }
    } catch {
      return "stale";
    }
    if (this.relay.connection() !== "connected") return { offline: "relay" };
    if (!this.directory.isOnline(machine)) return { offline: "presence" };
    if (!advertised) return { offline: "inventory" };
    if (!context) return { offline: "identity" };
    // A verified roster can be busy with a local save. Native private routing
    // also reports unavailable then. Recheck it once the identity is ready.
    if (!ready) return "identity_busy";
    if (!this.relay.directAvailable(machine)) return { offline: "direct_route" };
    return this.relay.threadLive(thread) ? "current" : "syncing";
  }

  private retireThreads(threads: readonly string[]): void {
    for (const thread of threads) {
      this.deferredFollowThreads.delete(thread);
      if (this.activeThreadId === thread) this.activeThreadId = null;
      this.blobs.retire(thread);
      this.identity.retireThreadKeys?.(thread);
      this.metadata.retire(thread);
      this.metadataEpochs.delete(thread);
      this.metadataRecovery.delete(thread);
      this.compactionRequests.delete(thread);
      this.compactionBases.delete(thread);
      this.compactionResends.delete(thread);
      this.commands.retireThread(thread);
      this.githubPreviews.retireThread(thread);
    }
    if (threads.length > 0) {
      try { this.artifactPlatform?.host?.clearCache(this.identity.account); } catch { /* Best-effort cache cleanup. */ }
    }
    this.compaction?.abort();
    this.inbox.discardRevokedWriters(thread => this.projection.isDeleted(thread));
    this.emitInbox();
    this.terminals?.recheck();
    this.ports?.recheck();
  }

  private async refreshInbox(thread: string): Promise<void> {
    if (await this.inbox.refresh(thread)) this.emitInbox();
  }

  private emitInbox(): void {
    for (const listener of this.listeners) {
      try { listener({ type: "incoming-tasks" }); } catch { /* The projection is already committed. */ }
    }
  }

  private usageLimitDefaults(): { onLimit: "ask" | "auto"; subtasks: boolean } | undefined {
    const snapshot = this.identity.status === "ready" && this.relay.connection() === "connected"
      ? this.settings?.snapshot() : undefined;
    if (!snapshot) return undefined;
    return {
      onLimit: snapshot.get("settings.chat.usageLimit.onLimit")?.value === "auto" ? "auto" : "ask",
      subtasks: snapshot.get("settings.chat.usageLimit.subtasks")?.value !== "off",
    };
  }

  private async publishUsageLimitSetting(...args: Parameters<NonNullable<ClientIdentityPort["stageUsageLimitSetting"]>>): Promise<void> {
    if (!this.settings || !this.identity.stageUsageLimitSetting || this.relay.connection() !== "connected") return unsupported();
    const session = this.settings;
    const envelope = await this.identity.stageUsageLimitSetting(...args);
    if (session !== this.settings || !this.relay.send({ ...envelope })) {
      throw new ProtocolError("backpressure", "Could not publish usage limit setting");
    }
    this.pendingSettings.set(envelope.slot, envelope);
  }

  private requestGrants(after: number): void {
    if (!this.relay.send({ v: 0, t: "grants", after })) {
      throw new ProtocolError("backpressure", "Could not request the next key-grant page");
    }
    this.grantAfter = after;
  }

  private requestDiscovery(account: string, after = ""): void {
    if (!this.relay.send({ v: 0, t: "discs", account, ...(after && { after }) })) {
      throw new ProtocolError("backpressure", "Could not request the discovery page");
    }
    this.discAfter = after;
  }

  private refreshDiscovery(account: string): void {
    if (this.discAfter === null) this.requestDiscovery(account);
    else this.discRefresh = true;
  }

  private async receive(identity: ClientIdentityPort, message: RelayMessage, allowLegacyMailbox: boolean): Promise<void> {
    switch (message.t) {
      case "recovery_rotation_support_request": {
        const support = !allowLegacyMailbox && identity.recoveryRotationSupport?.(message);
        if (support) this.relay.send({ v: 0, t: "recovery_rotation_support_response", support });
        break;
      }
      case "push_registered":
        this.pushRegistration?.settle("registered");
        break;
      case "acct":
      case "accts_end":
        this.settings?.receive(message);
        this.userS3.refresh();
        if (this.s3DeleteQueue.size > 0) void this.drainS3Deletes();
        break;
      case "acct_stored": {
        const pending = typeof message.slot === "string" ? this.pendingSettings.get(message.slot) : undefined;
        if (pending && message.account === pending.account && message.author === pending.author &&
            message.key === pending.key && message.rev === pending.rev) {
          this.pendingSettings.delete(pending.slot);
          this.settings?.receive({ ...pending });
          const ack = this.pendingSettingAcks.get(pending.slot);
          if (ack && ack.rev === pending.rev) {
            clearTimeout(ack.timer);
            this.pendingSettingAcks.delete(pending.slot);
            ack.resolve();
          }
          this.userS3.refresh();
          if (this.s3DeleteQueue.size > 0) void this.drainS3Deletes();
        }
        break;
      }
      case "rejected": {
        if (typeof message.slot === "string") {
          const pending = this.pendingSettings.get(message.slot);
          const ack = this.pendingSettingAcks.get(message.slot);
          if (pending && (message.rev === undefined || message.rev === pending.rev)) {
            this.pendingSettings.delete(message.slot);
          }
          if (ack && (message.rev === undefined || message.rev === ack.rev)) {
            clearTimeout(ack.timer);
            this.pendingSettingAcks.delete(message.slot);
            ack.reject(new ProtocolError(
              typeof message.code === "string" ? message.code : "rejected",
              "Storage setting rejected by relay",
            ));
          }
        }
        break;
      }
      case "welcome": {
        this.rejectPendingSettingAcks("Relay reconnected before storage setting acknowledgement");
        this.pendingSettings.clear();
        const ctx = !allowLegacyMailbox ? identity.accountSettingsContext?.() : undefined;
        this.settings = ctx && new AccountSettingsSubscription(ctx, after =>
          this.relay.send({ v: 0, t: "accts", account: identity.account, ...(after && { after }) }));
        this.userS3.refresh();
        this.initialGrants = true;
        this.discAfter = null;
        this.discRefresh = false;
        this.directory.sync(identity.discoveryDirectory());
        this.directory.welcome(message.online);
        await this.prepareStartupFollowPlan();
        const startCursor = !this.usedEnrollmentGrantCursor ? (identity.grantCursor?.() ?? 0) : 0;
        this.usedEnrollmentGrantCursor = true;
        if (startCursor > 0) {
          const hydrated = [...(identity.hydratedThreads?.() ?? [])];
          const active = this.activeThreadId;
          const selected = active ? hydrated.indexOf(active) : -1;
          if (selected > 0) hydrated.unshift(...hydrated.splice(selected, 1));
          for (const thread of hydrated) {
            if (this.projection.isDeleted(thread)) continue;
            this.metadata.invalidate(thread);
            if (identity.writerRevocation(thread)) {
              this.revokedGrantThreads.add(thread);
              await this.refreshInbox(thread);
              await this.flushMetadata(thread);
              continue;
            }
            const plan = this.shouldFollowDuringStartup(thread);
            if (plan.eager) {
              this.deferredFollowThreads.delete(thread);
              this.relay.follow(thread);
              this.relay.retryRevokedHistory(thread);
              if (plan.checkInbox) await this.refreshInbox(thread);
              await this.flushMetadata(thread);
            } else {
              this.deferredFollowThreads.add(thread);
            }
          }
        }
        this.requestGrants(startCursor);
        break;
      }
      case "join_announce":
        this.onJoinAnnouncement?.(message);
        break;
      case "presence":
        this.directory.presence(message.device, message.online);
        this.ports?.recheck();
        this.terminals?.recheck(true);
        break;
      case "disc":
        try {
          const discovery = await identity.openMachineDiscovery(message);
          this.directory.apply(discovery);
          this.ports?.recheck();
          const machine = discovery.envelope.author;
          const offer = this.directory.privateNetwork(machine);
          if (offer) this.relay.privateInventory(machine, offer.seq, offer.endpoints);
          this.relay.revalidatePrivateRoutes();
          this.terminals?.recheck();
        } catch (error) {
          if (!(error instanceof ProtocolError) || error.code === "fork" || error.code === "list_behind") throw error;
        }
        break;
      case "discs_end": {
        const { account, count, next, more } = message;
        const after = this.discAfter;
        if (after === null || account !== identity.account || typeof count !== "number" || !Number.isSafeInteger(count) ||
            count < 0 || typeof more !== "boolean" || (count === 0 ? next !== after || more :
              !isDeviceId(next) || next <= after)) {
          throw new ProtocolError("invalid", "Invalid discovery page");
        }
        this.discAfter = null;
        if (more && typeof next === "string") this.requestDiscovery(identity.account, next);
        else if (this.discRefresh) {
          this.discRefresh = false;
          this.requestDiscovery(identity.account);
        } else this.directory.finishDiscovery();
        break;
      }
      case "grant":
        if (typeof message.scope === "string" && this.projection.isDeleted(message.scope)) return;
        try {
          await identity.acceptGrant(message);
          this.terminals?.recheck();
          const thread = message.scope;
          this.ports?.recheck();
          if (typeof thread === "string" && thread.startsWith("thr_") && identity.recordContext(thread).keyring.writer) {
            this.metadata.invalidate(thread);
            if (this.initialGrants && identity.writerRevocation(thread)) {
              this.revokedGrantThreads.add(thread);
              await this.refreshInbox(thread);
              await this.flushMetadata(thread);
            } else {
              const plan = this.initialGrants ? this.shouldFollowDuringStartup(thread) : { eager: true, checkInbox: true };
              if (plan.eager) {
                this.deferredFollowThreads.delete(thread);
                this.relay.follow(thread);
                this.relay.retryRevokedHistory(thread);
                if (plan.checkInbox) await this.refreshInbox(thread);
                await this.flushMetadata(thread);
              } else {
                this.deferredFollowThreads.add(thread);
              }
            }
          }
        } catch (error) {
          // Unverifiable grants carry no usable key. Only a verified fork or a
          // checkpoint ahead of our list requires the transport to recover.
          if (!(error instanceof ProtocolError) || error.code === "fork" || error.code === "list_behind") throw error;
          break;
        }
        if (message.scope === identity.account) {
          this.userS3.refresh();
          if (this.s3DeleteQueue.size > 0) void this.drainS3Deletes();
          if (!this.initialGrants) this.refreshDiscovery(identity.account);
        }
        break;
      case "grants_end": {
        const { to, next, more } = message;
        const after = this.grantAfter;
        if (after === null || to !== identity.deviceId || typeof next !== "number" || !Number.isSafeInteger(next)
            || next < after || typeof more !== "boolean" || (more && next === after)) {
          throw new ProtocolError("invalid", "Invalid key-grant page");
        }
        this.grantAfter = null;
        if (more) this.requestGrants(next);
        else {
          this.initialGrants = false;
          this.startupHeaders = null;
          this.startupEagerThreads = null;
          for (const thread of this.revokedGrantThreads) {
            this.relay.follow(thread);
            this.relay.retryRevokedHistory(thread);
          }
          this.revokedGrantThreads.clear();
          this.emitInbox();
          this.requestDiscovery(identity.account);
        }
        break;
      }
      case "cmd": {
        const receipt = await this.commands.receiveResult(message);
        if (receipt !== "not_a_result" && !this.relay.send({ v: 0, t: "ack", from: message.from, id: message.id })) {
          throw new ProtocolError("backpressure", "Could not acknowledge the command result");
        }
        break;
      }
      case "device_direct":
        if (isTerminalEnvelopeId(object(message.cmd).id)) await this.terminals?.receive(message);
        else await this.ports?.receive(message);
        break;
      case "expired":
        await this.commands.recordFirstMessageExpiry(message);
        if (typeof message.id === "string") this.commands.expireFileRead(message.id);
        this.commands.receiveMailbox(message, allowLegacyMailbox);
        break;
      case "queued":
      case "error":
        if (message.t === "error" && message.code === "stale_push_key") {
          this.pushRegistration?.settle("stale_push_key");
        } else if (message.t === "error" && (message.code === "push_limit" || message.code === "push_token_in_use")) {
          this.pushRegistration?.settle("unavailable");
        }
        if (message.t === "error" && message.code === "quota" && typeof message.thread === "string" &&
            this.metaSync && this.relay.metadataCompactionSubscription(message.thread) &&
            (await this.metaSync.pending(message.thread)).length) {
          this.scheduleMetadataCompaction(message.thread, (await this.metaSync.cursor(message.thread)).seq, true);
        }
        await this.commands.recordFirstMessageExpiry(message);
        if (message.t === "error" && message.code === "direct_unavailable" && typeof message.id === "string") {
          if (isTerminalEnvelopeId(message.id)) this.terminals?.unavailable(message.id);
          else this.ports?.unavailable(message.id);
        }
        this.commands.receiveMailbox(message, allowLegacyMailbox);
        break;
    }
  }
}
