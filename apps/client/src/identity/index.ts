import { signActivityKey } from "@bosun/identity";
import { ed25519Sign, sha256 } from "@bosun/crypto";
import {
  stageAccountSetting, USER_S3_SETTING_FIELD, type AccountSettingsContext, type AccountSettingsJournal,
} from "@bosun/identity/account-settings";
import {
  buildCommand, buildPortMessage, buildTerminalMessage, buildThreadMeta, DeviceList, isAccountId, isDeviceId, joinRequest, Keyring, ListBehindError, openCommand, openPortMessage, openTerminalMessage,
  localProjectAddProof, localTerminalProof, openDiscovery, openGrant, openThreadFrame, openThreadHistory, openThreadRecord, parseCheckpoint, parseDiscovery, requireThreadMetaKey,
  restoreAccount, verifyLocalProjectAddChallenge, verifyThreadDeleted, type LocalProjectSelection, type Checkpoint, type CommittedKey, type CutoffItem, type DeviceIdentity, type JoinRequest, type Role, type ThreadDeleted, type ThreadDeletionHead,
  buildRecoveryRotationSupport, verifyRecoveryKeys, verifyRecoveryRotationSupportRequest, type RecoveryRotationSupport,
} from "@bosun/identity";
import { b64u, equalMetaCursor, MCP_CLIENT_OPS, ProtocolError, relayAuthResponse, signMetaCheckpoint, type CommandEnvelope, type DeviceDirect, type Hlc, type MetaCheckpoint, type MetaEnvelope, type MetaUpdate, type PortBody, type TerminalRequest, type UserS3StorageConfig } from "@bosun/protocol";
import { loadDeviceKeys, saveDeviceKeys, type DeviceKeyStore } from "./device-keys";

const SETTING = "device-identity-v0";

export interface IdentitySettings {
  getSetting(account: null, key: string): Promise<unknown>;
  setSetting(account: null, key: string, value: string | null): Promise<void>;
  acceptFrame(thread: string, author: string, boot: string, n: number, at: number, now: number): Promise<string>;
}

/** Transport fetches every devs page starting after this cursor and returns the final devs_end head. */
export type FetchDeviceList = (account: string, after: number) => Promise<{
  entries: readonly unknown[];
  head: { seq: number; hash: string } | null;
}>;

/** One device of the verified account list. Public metadata only: ids, roles and signed times. */
export interface DeviceRosterEntry {
  device: string;
  role: Role;
  /** The signed entry's time (ms) when it was added, and when it was revoked. */
  addedAt: number;
  revokedAt?: number;
  current: boolean;
}

export type IdentityStatus = "ready" | "list_behind" | "fork";
export type CommandBody = { op: string; [field: string]: unknown };
export type CommandCheck = {
  beforeCheckpoint(command: ReturnType<typeof openCommand>): void;
  invalidCheckpoint(command: ReturnType<typeof openCommand>, error: unknown): void;
};

export interface ClientIdentityPort {
  rememberRelayRevocation?(): Promise<void>;
  readonly account: string;
  readonly deviceId: string;
  readonly status: IdentityStatus;
  checkpoint(): Checkpoint | null;
  writerRevocation(thread: string, cachedWriter?: string): { cutoff: CutoffItem | undefined } | undefined;
  pause(): void;
  syncDeviceList(fetch: FetchDeviceList): Promise<void>;
  applyDeviceEntry(raw: unknown): Promise<void>;
  acceptGrant(raw: unknown): Promise<void>;
  grantCursor?(): number;
  advanceGrantCursor?(next: number): void;
  hydratedThreads?(): readonly string[];
  verifyThreadDeletion?(marker: ThreadDeleted, journal: boolean, cursor?: ThreadDeletionHead, cachedWriter?: string): Promise<{ marker: ThreadDeleted; digest: string }>;
  retireThreadKeys?(thread: string): void;
  canDeleteThread?(thread: string, writer: string): boolean;
  accountSettingsContext?(): AccountSettingsContext;
  stageUsageLimitSetting?(...args: Parameters<ClientIdentity["stageUsageLimitSetting"]>): ReturnType<ClientIdentity["stageUsageLimitSetting"]>;
  stageStorageSetting?(edit?: { value: UserS3StorageConfig | null; hlc: Hlc }): ReturnType<ClientIdentity["stageStorageSetting"]>;
  removedDeviceTimestamps?(): readonly { device: string; at: number }[];
  signRelayChallenge(message: Record<string, unknown>, endpoint: string): ReturnType<typeof relayAuthResponse>;
  recoveryRotationSupport?(request: unknown): RecoveryRotationSupport | undefined;
  signLiveRelayChallenge?(digest: Uint8Array): string;
  isLiveRelayPeer?(device: string, presenceOnly?: boolean | "inbound"): boolean;
  canApplyLocalProjectResult?(machine: string): boolean;
  discoveryDirectory(): { machines: string[]; key: string | undefined };
  openMachineDiscovery(raw: unknown): Promise<ReturnType<typeof openDiscovery>>;
  signCommand(to: string, id: string, body: CommandBody): CommandEnvelope;
  requireCommandRecipient?(to: string): void;
  verifiedCommandRevocation?(to: string): "sender_revoked" | "recipient_revoked" | undefined;
  signTerminal?(to: string, id: string, body: TerminalRequest): DeviceDirect;
  openTerminal?(raw: unknown): Promise<ReturnType<typeof openTerminalMessage>>;
  terminalContext?(threadId: string): ReturnType<ClientIdentity["terminalContext"]>;
  signDevelopmentPort?(to: string, id: string, body: PortBody): DeviceDirect;
  openDevelopmentPort?(raw: unknown, invalidFrame: Parameters<typeof openPortMessage>[3], invalidPreview?: Parameters<typeof openPortMessage>[4]): Promise<ReturnType<typeof openPortMessage>>;
  signMeta(thread: string, headEpoch: number, update: MetaUpdate, parentThread?: string | null): MetaEnvelope;
  signMetadataCheckpoint?(header: Omit<MetaCheckpoint, "sig">, headEpoch: number, parentThread?: string | null): MetaCheckpoint;
  requireMetaPublication(thread: string, headEpoch: number, parentThread?: string | null): void;
  openCommand(raw: unknown, check?: CommandCheck): Promise<ReturnType<typeof openCommand>>;
  recordContext(threadId: string): Parameters<typeof openThreadRecord>[1];
  cachedMetaContext(threadId: string): Parameters<typeof openThreadRecord>[1];
  openRecord(threadId: string, raw: unknown): ReturnType<typeof openThreadRecord>;
  openHistory(threadId: string, raws: readonly unknown[]): ReturnType<typeof openThreadHistory>;
  openFrame(threadId: string, raw: unknown, appliedEpoch: number, appliedKey: string): ReturnType<typeof openThreadFrame>;
}

interface Options {
  secureStore: DeviceKeyStore;
  localStore: IdentitySettings;
  /** Until #26, a developer can explicitly opt in and supply an account from its owner. */
  devJoin?: { enabled: boolean; account: string };
}

type DiscoveryCursor = { author: string; seq: number; sig: string };

type Snapshot = {
  v: 0;
  account: string;
  device: string;
  entries: readonly unknown[];
  checkpoint: Checkpoint | null;
  fork: Checkpoint | null;
  relay?: string;
  joined?: true;
  discovery?: DiscoveryCursor[];
};

const invalidState = () => new ProtocolError("invalid_identity_state", "Invalid stored client identity");

function readSnapshot(raw: unknown): Snapshot | null {
  if (raw === null) return null;
  if (typeof raw !== "string") throw invalidState();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw invalidState(); }
  if (typeof parsed !== "object" || !parsed) throw invalidState();
  const s = parsed as Record<string, unknown>;
  if (s.v !== 0 || !isAccountId(s.account) || !isDeviceId(s.device) || !Array.isArray(s.entries)) throw invalidState();
  const checkpoint = s.checkpoint === null ? null : parseCheckpoint(s.checkpoint);
  const fork = s.fork === null ? null : parseCheckpoint(s.fork);
  // Older snapshots may contain an unverified peer's required checkpoint. Ignore it.
  for (const anchor of [checkpoint, fork]) {
    if (anchor && anchor.account !== s.account) throw invalidState();
  }
  const discovery = s.discovery;
  if (s.relay !== undefined && (typeof s.relay !== "string" || !s.relay)) throw invalidState();
  if (discovery !== undefined && (!Array.isArray(discovery) || !discovery.every(cursor =>
    cursor && isDeviceId(cursor.author) && Number.isSafeInteger(cursor.seq) && cursor.seq > 0 &&
    typeof cursor.sig === "string" && /^[A-Za-z0-9_-]{86}$/.test(cursor.sig)))) throw invalidState();
  if (s.joined !== undefined && s.joined !== true) throw invalidState();
  return { v: 0, account: s.account, device: s.device, entries: s.entries, checkpoint, fork,
    ...(discovery !== undefined && { discovery }), ...(s.relay !== undefined && { relay: s.relay }), ...(s.joined && { joined: true }) };
}

function requireDevJoin(enabled: boolean): void {
  if (enabled !== true || process.env.NODE_ENV === "production") {
    throw new ProtocolError("dev_join_disabled", "Development account join is disabled");
  }
}

function checkAccount(account: string | undefined, pinned: string): void {
  if (account !== undefined && account !== pinned) {
    throw new ProtocolError("wrong_account", "This client is already pinned to another account");
  }
}

const loading = new WeakMap<IdentitySettings, Promise<ClientIdentity>>();

/** One instance owns an account's live identity and is shared by the relay, projection and commands. */
export const relayRevocationSlot = (device: string) => `revoked-cache-v0:${device}`;

export class ClientIdentity implements ClientIdentityPort {
  private readonly deletedThreads = new Set<string>();
  private readonly keyrings = new Map<string, Keyring>();
  private readonly discovery = new Map<string, DiscoveryCursor>();
  private tail = Promise.resolve();
  private pending = 0;
  private session = 0;
  private synchronized = false;
  private savedCheckpoint: Checkpoint | null = null;
  private stored: string | null = null;
  private peerCheckpointHint: Checkpoint | null = null;
  private unreachablePeerCheckpoint: Checkpoint | null = null;
  private readonly listeners = new Set<() => void>();
  private retired = false;
  private relayRevoked = false;

  private constructor(
    private readonly keys: DeviceIdentity,
    private readonly list: DeviceList,
    private readonly storage: IdentitySettings,
    private readonly devJoinEnabled: boolean,
    private readonly relay?: string,
    readonly joined = false,
  ) {}

  static async load(options: Options): Promise<ClientIdentity> {
    if (options.devJoin) requireDevJoin(options.devJoin.enabled);
    let load = loading.get(options.localStore);
    if (!load) {
      load = ClientIdentity.restore(options).finally(() => loading.delete(options.localStore));
      loading.set(options.localStore, load);
    }
    const identity = await load;
    checkAccount(options.devJoin?.account, identity.account);
    return identity;
  }

  /** Forget a stored identity this build cannot read, so the device can enroll again. It only removes
   * local state: the account, its keys and its other devices on the relay are untouched. */
  static async discard({ secureStore, localStore }: Options & { secureStore: { delete(slot: string): Promise<void> } }): Promise<void> {
    await localStore.setSetting(null, SETTING, null);
    for (const slot of ["device-signing-key", "device-encryption-key"]) await secureStore.delete(slot);
  }

  /** Makes sure no identity other than `device` is left on this device, safe to repeat after an
   * interruption: a snapshot or keys of another device (or an unreadable snapshot) are removed, the
   * snapshot of `device` itself is kept. Local state only. Returns whether anything was removed. */
  static async discardUnlessDevice(
    options: Options & { secureStore: { delete(slot: string): Promise<void> } }, device: string,
  ): Promise<boolean> {
    let snapshot: Snapshot | null = null;
    let unreadable = false;
    try { snapshot = readSnapshot(await options.localStore.getSetting(null, SETTING)); }
    catch { unreadable = true; }
    if (snapshot?.device === device) return false;
    const leftover = unreadable || snapshot !== null || await options.secureStore.get("device-signing-key") !== null;
    if (!leftover) return false;
    await ClientIdentity.discard(options);
    return true;
  }

  static async hasIdentity(storage: IdentitySettings): Promise<boolean> {
    return (await ClientIdentity.storedAccount(storage)) !== null;
  }

  static async storedAccount(storage: IdentitySettings): Promise<string | null> {
    return readSnapshot(await storage.getSetting(null, SETTING))?.account ?? null;
  }

  static async loadProvisioned(
    options: Options, relay: string, expected?: { device: string; checkpoint: Checkpoint },
  ): Promise<ClientIdentity | null> {
    const snapshot = readSnapshot(await options.localStore.getSetting(null, SETTING));
    if (!snapshot) return null;
    if (snapshot.relay !== relay) throw invalidState();
    const identity = await ClientIdentity.load(options);
    if (expected) {
      if (identity.account !== expected.checkpoint.account || identity.deviceId !== expected.device) throw invalidState();
      identity.list.checkTrusted(expected.checkpoint);
    }
    return identity;
  }

  static async installFirstDevice(
    options: Options, keys: DeviceIdentity, list: DeviceList, relay: string,
  ): Promise<ClientIdentity> {
    if (list.activeAccountKey !== "k1" || list.accountKeyPublicationSuspended) throw invalidState();
    return ClientIdentity.install(options, keys, list, relay);
  }

  static async installJoined(
    options: Options, keys: DeviceIdentity, list: DeviceList, relay: string, materials: readonly CommittedKey[],
  ): Promise<ClientIdentity> {
    const active = list.activeAccountKey;
    if (!active || !materials.some(key => key.scope === list.account && key.key === active)) throw invalidState();
    return ClientIdentity.install(options, keys, list, relay, materials);
  }

  private static async install(
    { secureStore, localStore }: Options, keys: DeviceIdentity, list: DeviceList, relay: string,
    materials?: readonly CommittedKey[],
  ): Promise<ClientIdentity> {
    list.requireOpen();
    const member = list.requireActive(keys.device, "client");
    if (keys.role !== "client" || b64u(keys.sign.publicKey) !== b64u(member.sign) ||
        b64u(keys.box.publicKey) !== b64u(member.box)) throw invalidState();
    const saved = readSnapshot(await localStore.getSetting(null, SETTING));
    if (saved) {
      if (saved.device !== keys.device || saved.account !== list.account || saved.relay !== relay) throw invalidState();
      if (materials) throw invalidState();
      return ClientIdentity.load({ secureStore, localStore });
    }
    await saveDeviceKeys(secureStore, keys);
    // The caller clears the staged key bytes after promotion. This identity owns its own copy.
    const identity = new ClientIdentity(await loadDeviceKeys(secureStore, true), list, localStore, false, relay, materials !== undefined);
    for (const material of materials ?? []) identity.retainKey(material);
    await identity.persist();
    return identity;
  }

  private static async restore({ secureStore, localStore, devJoin }: Options): Promise<ClientIdentity> {
    const stored = await localStore.getSetting(null, SETTING);
    const snapshot = readSnapshot(stored);
    const pinned = snapshot?.account ?? devJoin?.account;
    if (!isAccountId(pinned)) throw new ProtocolError("invalid_account", "No account is pinned to this client");
    checkAccount(devJoin?.account, pinned);
    const list = DeviceList.verify(snapshot?.entries ?? [], { account: pinned, trusted: snapshot?.checkpoint ?? null });
    if (snapshot && (list.head?.seq ?? null) !== (snapshot.checkpoint?.seq ?? null)) throw invalidState();
    if (snapshot?.fork) list.restoreFreeze(snapshot.fork);

    const keys = await loadDeviceKeys(secureStore, snapshot !== null);
    if (snapshot && snapshot.device !== keys.device) {
      throw new ProtocolError("wrong_device_key", "The stored keys belong to another device");
    }
    const identity = new ClientIdentity(keys, list, localStore, devJoin?.enabled === true, snapshot?.relay, snapshot?.joined);
    identity.relayRevoked = await localStore.getSetting(null, relayRevocationSlot(identity.deviceId)) === "revoked";
    for (const cursor of snapshot?.discovery ?? []) identity.discovery.set(cursor.author, cursor);
    identity.savedCheckpoint = snapshot?.checkpoint ?? null;
    identity.stored = typeof stored === "string" ? stored : null;
    if (!snapshot) await identity.persist();
    return identity;
  }

  /** Every device the verified list has ever added, in list order, with revocations applied. */
  roster(): DeviceRosterEntry[] {
    const devices = new Map<string, DeviceRosterEntry>();
    for (const entry of this.list.entries) {
      if (entry.op === "add") devices.set(entry.device, { device: entry.device, role: entry.role, addedAt: entry.at, current: entry.device === this.deviceId });
      else if (entry.op === "revoke") {
        const known = devices.get(entry.device);
        if (known) known.revokedAt = entry.at;
      }
    }
    return [...devices.values()];
  }

  /** After sign-out: nothing may write this identity's snapshot again. */
  async retire(): Promise<void> {
    this.retired = true;
    this.listeners.clear();
    await this.tail;
    for (const ring of this.keyrings.values()) {
      for (const key of ring.list()) key.secret.fill(0);
    }
    this.keyrings.clear();
    this.keys.sign.seed.fill(0);
    this.keys.box.secretKey.fill(0);
    this.stored = null;
  }

  /** Called after the verified list changed (relay sync or a live entry). Returns the unsubscribe. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** A short code both clients can derive from a device's signed public keys, to compare by eye. */
  securityCode(device: string): string[] | undefined {
    const info = this.list.get(device);
    if (!info) return undefined;
    const digest = sha256(new Uint8Array([...info.sign, ...info.box])).slice(0, 16);
    const hex = [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
    return Array.from({ length: 8 }, (_, index) => hex.slice(index * 4, index * 4 + 4));
  }

  /** Whether `code` is this account's recovery code, checked against the signed list. Never stores or logs the code. */
  checkRecoveryCode(code: string): boolean {
    let keys: ReturnType<typeof restoreAccount>;
    try { keys = restoreAccount(code, this.account); } catch { return false; }
    try {
      verifyRecoveryKeys(this.list, keys);
      return true;
    } catch { return false; }
    finally { keys.root.seed.fill(0); keys.rbox.secretKey.fill(0); }
  }

  recoveryRotationSupport(request: unknown): RecoveryRotationSupport | undefined {
    try {
      this.requirePairing();
      const verified = verifyRecoveryRotationSupportRequest(this.list, request, Date.now());
      return buildRecoveryRotationSupport(this.list, this.keys, verified);
    } catch { return undefined; }
  }

  get account(): string { return this.list.account; }
  get deviceId(): string { return this.keys.device; }

  get status(): IdentityStatus {
    if (this.list.frozen) return "fork";
    return this.synchronized && this.pending === 0 ? "ready" : "list_behind";
  }

  activityWriters(): Readonly<Record<string, string>> {
    this.list.requireOpen();
    this.list.requireActive(this.deviceId, "client");
    return Object.fromEntries(this.list.active("machine").map(writer => [writer.device, b64u(writer.sign)]));
  }

  signActivityRegistrationKey(key: string, issued: number) {
    this.requireReady();
    this.list.requireActive(this.deviceId, "client");
    return signActivityKey(this.account, this.keys, key, issued);
  }

  /** Dev-only handoff until #26. An active client signs and uploads the add entry. */
  devJoinRequest(): JoinRequest {
    requireDevJoin(this.devJoinEnabled);
    return joinRequest(this.keys, this.account);
  }

  signRelayChallenge(message: Record<string, unknown>, endpoint: string): ReturnType<typeof relayAuthResponse> {
    return relayAuthResponse(message, endpoint, this.account, this.deviceId, this.keys.sign.seed);
  }

  signLiveRelayChallenge(digest: Uint8Array): string {
    this.requireReady();
    return b64u(ed25519Sign(this.keys.sign.seed, digest));
  }

  isLiveRelayPeer(device: string, mode: boolean | "inbound" = false): boolean {
    if (this.retired || !this.list.isActive(device) || this.list.get(device)?.role !== "machine") return false;
    if (mode === true) return true;
    // Inbound direct frames (terminal/port) may arrive while local serialized identity work
    // (`pending > 0`) is in flight; allow them into openPeerMessage's FIFO queue and LiveTerminal's
    // bounded identity_busy pause instead of dropping frames on the wire and triggering replay_gap.
    if (mode === "inbound") return !this.list.frozen && this.synchronized && this.list.isActive(this.deviceId);
    return this.status === "ready";
  }

  /** Local registration uses the latest verified membership even when the relay is disconnected. */
  canApplyLocalProjectResult(machine: string): boolean {
    const writer = this.list.get(machine);
    return !this.retired && !this.relayRevoked && !this.list.frozen && this.list.isActive(this.deviceId) &&
      writer?.role === "machine" && writer.revokedSeq === undefined;
  }

  verifyLocalProjectMachine(challenge: unknown, machine?: string): string {
    this.requireCachedAccess();
    return verifyLocalProjectAddChallenge(this.list, challenge, machine, Date.now()).machine;
  }

  /** Used by the paired native picker bridge after an explicit folder selection. */
  signPickedProject(challenge: unknown, selection: LocalProjectSelection, machine: string) {
    this.requireCachedAccess();
    return localProjectAddProof(this.list, this.keys, challenge, selection, machine, Date.now());
  }

  signLocalTerminal(challenge: unknown, selection: Parameters<typeof localTerminalProof>[3], machine?: string) {
    if (this.retired) throw new ProtocolError("revoked_device", "The local identity has been retired");
    // A verified local client can release its binding while the relay is disconnected.
    if (selection.action !== "forget") this.requireReady();
    return localTerminalProof(this.list, this.keys, challenge, selection, machine, Date.now());
  }

  checkpoint(): Checkpoint | null {
    return this.savedCheckpoint && { ...this.savedCheckpoint };
  }

  /** Call when the relay disconnects or a session is superseded. */
  pause(): void {
    this.session++;
    this.synchronized = false;
  }

  syncDeviceList(fetch: FetchDeviceList): Promise<void> {
    this.pause();
    const session = this.session;
    return this.serialize(async () => {
      this.assertSession(session);
      try {
        this.list.requireOpen();
        // Request one overlapping entry so a signed fork at the current head can be detected.
        const after = Math.max(0, (this.list.head?.seq ?? 0) - 1);
        const result = await fetch(this.account, after);
        this.assertSession(session);
        const head = result.head === null ? null : parseCheckpoint({ ...result.head, account: this.account });
        for (const entry of result.entries) this.list.appendFromRelay(entry);
        if (this.list.checkRemoteHead(head)) this.listBehind();
        this.checkPeerCheckpointHint();
        this.requireMembership();
      } finally {
        await this.persist();
      }
      this.assertSession(session);
      this.synchronized = true;
    });
  }

  applyDeviceEntry(raw: unknown): Promise<void> {
    const session = this.session;
    return this.serialize(async () => {
      this.assertSession(session);
      try {
        try {
          this.list.appendFromRelay(raw);
          if (this.synchronized) this.requireMembership();
        } finally {
          await this.persist();
        }
      } catch (error) {
        this.synchronized = false;
        throw error;
      }
    });
  }

  acceptGrant(raw: unknown): Promise<void> {
    return this.openPeerMessage(() => {
      const material = openGrant(raw, { list: this.list, reader: this.keys });
      try { this.retainKey(material); }
      finally { material.secret.fill(0); }
    });
  }

  verifyThreadDeletion(marker: ThreadDeleted, journal: boolean, cursor?: ThreadDeletionHead, cachedWriter?: string) {
    return this.openPeerMessage(() => {
      this.requireMembership();
      const pin = this.keyrings.get(marker.thread)?.list()[0]?.authority;
      if (cachedWriter && cachedWriter !== marker.writer) {
        throw new ProtocolError("not_writer", "Thread deletion contradicts cached writer");
      }
      return verifyThreadDeleted(marker, {
        list: this.list, ...(journal && { source: "authenticated_journal" }), ...(pin && { pin }), ...(cursor && { cursor }),
      });
    });
  }

  retireThreadKeys(thread: string): void {
    this.deletedThreads.add(thread);
    const ring = this.keyrings.get(thread);
    if (!ring) return;
    for (const key of ring.list()) key.secret.fill(0);
    this.keyrings.delete(thread);
  }

  canDeleteThread(thread: string, writer: string): boolean {
    return this.status === "ready" && this.list.isActive(this.deviceId) &&
      this.keyrings.get(thread)?.writer === writer && this.list.get(writer)?.role === "machine" && this.list.isActive(writer);
  }

  accountSettingsContext(): AccountSettingsContext {
    this.requireReady();
    this.list.requireActive(this.deviceId, "client");
    let accountKeys = this.keyrings.get(this.account);
    if (!accountKeys) {
      accountKeys = new Keyring(this.account);
      this.keyrings.set(this.account, accountKeys);
    }
    return { list: this.list, accountKeys };
  }

  stageUsageLimitSetting(
    field: "settings.chat.usageLimit.onLimit" | "settings.chat.usageLimit.subtasks" | "settings.chat.defaultPermissionMode",
    edit?: Parameters<typeof stageAccountSetting>[4],
  ) {
    return this.openPeerMessage(() => {
      const journal: AccountSettingsJournal = {
        update: async ({ account, author, field }, stage) => {
          const key = `acct/v0/${account}/${author}/${field}`;
          const previous = await this.storage.getSetting(null, key);
          const envelope = stage(previous ?? undefined);
          await this.storage.setSetting(null, key, JSON.stringify(envelope));
          return envelope;
        },
      };
      return stageAccountSetting(this.accountSettingsContext(), journal, this.keys, field, edit);
    });
  }

  stageStorageSetting(edit?: { value: UserS3StorageConfig | null; hlc: Hlc }) {
    return this.openPeerMessage(() => {
      const journal: AccountSettingsJournal = {
        update: async ({ account, author, field }, stage) => {
          const key = `acct/v0/${account}/${author}/${field}`;
          const previous = await this.storage.getSetting(null, key);
          const envelope = stage(previous ?? undefined);
          await this.storage.setSetting(null, key, JSON.stringify(envelope));
          return envelope;
        },
      };
      return stageAccountSetting(this.accountSettingsContext(), journal, this.keys, USER_S3_SETTING_FIELD, edit);
    });
  }

  removedDeviceTimestamps(): readonly { device: string; at: number }[] {
    if (this.status !== "ready") return [];
    const removed: { device: string; at: number }[] = [];
    for (const entry of this.list.entries) {
      if (entry.op === "revoke") removed.push({ device: entry.device, at: entry.at });
    }
    return removed;
  }

  enrollmentDevice(): DeviceIdentity { return this.keys; }

  requireCachedAccess(): void {
    if (this.retired) throw new ProtocolError("revoked_device", "The local identity has been retired");
    this.list.requireOpen();
    this.requireMembership();
  }

  /** The relay cannot send a fresh signed list to a device after rejecting its authentication. */
  rememberRelayRevocation(): Promise<void> {
    this.relayRevoked = true;
    this.pause();
    return this.storage.setSetting(null, relayRevocationSlot(this.deviceId), "revoked");
  }

  private grantCursorValue = 0;

  grantCursor(): number {
    return this.grantCursorValue;
  }

  advanceGrantCursor(next: number): void {
    if (Number.isSafeInteger(next) && next > this.grantCursorValue) this.grantCursorValue = next;
  }

  hydratedThreads(): readonly string[] {
    const threads: string[] = [];
    for (const [scope, ring] of this.keyrings) {
      if (scope.startsWith("thr_") && ring.writer && !this.deletedThreads.has(scope)) threads.push(scope);
    }
    return threads;
  }

  hydrateEnrollmentKeys(materials: readonly CommittedKey[], grantCursor = 0): void {
    this.requirePairing();
    for (const material of materials) this.retainKey(material);
    this.advanceGrantCursor(grantCursor);
  }

  private retainKey(material: CommittedKey) {
    if (this.deletedThreads.has(material.scope)) return;
    const ring = this.keyrings.get(material.scope) ?? new Keyring(material.scope);
    ring.add(material);
    this.keyrings.set(material.scope, ring);
  }

  /** Current verified recovery generation from this client's signed device list. */
  recoveryGeneration(): number {
    return this.list.recoveryGeneration;
  }

  /** Pairing owns an isolated list while the signed live session continues consuming updates. */
  pairingState() {
    this.requirePairing();
    return {
      device: this.keys,
      list: DeviceList.verify(this.list.entries, { account: this.account, trusted: this.list.checkpoint() }),
      keys: () => {
        this.requirePairing();
        return [...this.keyrings.values()].flatMap(ring => ring.list().map(key => ({ ...key, account: this.account })));
      },
    };
  }

  requirePairing(): void {
    this.requireReady();
    this.requireMembership();
  }

  accountDevices() {
    this.requirePairing();
    return this.list.entries.flatMap(entry => {
      if (entry.op !== "add") return [];
      const member = this.list.get(entry.device);
      if (!member) return [];
      const { device, role, revokedSeq } = member;
      return [{ device, role, ...(revokedSeq !== undefined && { revokedSeq }) }];
    });
  }

  discoveryDirectory(): { machines: string[]; key: string | undefined } {
    this.requireReady();
    return { machines: this.list.active("machine").map(device => device.device), key: this.discoveryKey };
  }

  private get discoveryKey(): string | undefined {
    return this.list.activeAccountKey ?? this.list.accountKeyForPublication(this.devJoinEnabled);
  }

  openMachineDiscovery(raw: unknown): Promise<ReturnType<typeof openDiscovery>> {
    return this.openPeerMessage(async () => {
      const envelope = parseDiscovery(raw);
      this.list.requireActive(envelope.author, "machine");
      if (envelope.key !== this.discoveryKey) throw new ProtocolError("unknown_key", "Discovery requires the active account key");
      const accountKeys = this.keyrings.get(this.account);
      if (!accountKeys) throw new ProtocolError("missing_key", "Fetch the account discovery key grant");
      const cursor = this.discovery.get(envelope.author);
      // Exact re-delivery can rebuild the view after a client restart. A different envelope
      // at the same sequence is a rollback, even when it has a valid signature.
      const exact = cursor?.seq === envelope.seq && cursor.sig === envelope.sig;
      const opened = openDiscovery(envelope, { list: this.list, accountKeys,
        ...(cursor && !exact && { lastSeq: cursor.seq }) });
      if (!exact) {
        this.discovery.set(envelope.author, { author: envelope.author, seq: envelope.seq, sig: envelope.sig });
        try {
          await this.persist();
        } catch (error) {
          if (cursor) this.discovery.set(envelope.author, cursor);
          else this.discovery.delete(envelope.author);
          throw error;
        }
      }
      return opened;
    });
  }

  signCommand(to: string, id: string, body: CommandBody): CommandEnvelope {
    if (this.retired) throw new ProtocolError("revoked_device", "The local identity has been retired");
    this.list.requireOpen();
    if (this.list.get(this.deviceId)?.revokedSeq !== undefined) this.requireMembership();
    this.requireReady();
    if (this.pending) this.listBehind();
    if (MCP_CLIENT_OPS.has(body.op) && this.list.requireActive(to).role !== "machine") {
      throw new ProtocolError("not_target", "MCP target is not a machine");
    }
    // §5.2.2: scratch removal is a client decision for a machine. `requireReady` above already refuses a frozen list.
    if ((body.op === "scratch_list" || body.op === "scratch_remove") && this.list.requireActive(to).role !== "machine") {
      throw new ProtocolError("not_target", "Scratch target is not a machine");
    }
    // §5.2.3, §5.2.4: removing a registration or a thread is a client decision for a machine that owns it.
    if ((body.op === "project_remove" || body.op === "thread_delete") && this.list.requireActive(to).role !== "machine") {
      throw new ProtocolError("not_target", "Removal target is not a machine");
    }
    return buildCommand({ list: this.list, from: this.keys, to, id, body });
  }

  verifiedCommandRevocation(to: string): "sender_revoked" | "recipient_revoked" | undefined {
    if (this.retired) return "sender_revoked";
    if (this.list.frozen) return undefined;
    if (this.list.get(this.deviceId)?.revokedSeq !== undefined) return "sender_revoked";
    if (this.list.get(to)?.revokedSeq !== undefined) return "recipient_revoked";
    return undefined;
  }

  requireCommandRecipient(to: string): void {
    if (this.retired) throw new ProtocolError("sender_revoked", "The local identity has been retired");
    this.list.requireOpen();
    const revoked = this.verifiedCommandRevocation(to);
    if (revoked) {
      throw new ProtocolError(revoked, revoked === "sender_revoked"
        ? "This client device was revoked" : "The recipient machine was revoked");
    }
    this.requireReady();
    if (this.pending) this.listBehind();
    this.list.requireActive(this.deviceId, "client");
    this.list.requireActive(to);
  }

  signTerminal(to: string, id: string, body: TerminalRequest): DeviceDirect {
    this.requireReady();
    if (this.pending) this.listBehind();
    return JSON.parse(buildTerminalMessage(this.list, this.keys, to, body, id)) as DeviceDirect;
  }

  openTerminal(raw: unknown) {
    return this.openPeerMessage(() => openTerminalMessage(raw, this.list, this.keys));
  }

  signDevelopmentPort(to: string, id: string, body: PortBody): DeviceDirect {
    this.requireReady();
    if (this.pending) this.listBehind();
    return JSON.parse(buildPortMessage(this.list, this.keys, to, body, id)) as DeviceDirect;
  }

  openDevelopmentPort(raw: unknown, invalidFrame: Parameters<typeof openPortMessage>[3], invalidPreview?: Parameters<typeof openPortMessage>[4]) {
    return this.openPeerMessage(() => openPortMessage(raw, this.list, this.keys, invalidFrame, invalidPreview));
  }

  signMeta(thread: string, headEpoch: number, update: MetaUpdate, parentThread?: string | null): MetaEnvelope {
    const parentWriter = typeof parentThread === "string" ? this.keyrings.get(parentThread)?.writer : parentThread;
    return buildThreadMeta(update, { ...this.recordContext(thread), author: this.keys, headEpoch, parentWriter });
  }

  signMetadataCheckpoint(header: Omit<MetaCheckpoint, "sig">, headEpoch: number, parentThread?: string | null): MetaCheckpoint {
    const { thread } = header;
    const context = this.recordContext(thread);
    const parentWriter = typeof parentThread === "string" ? this.keyrings.get(parentThread)?.writer : parentThread;
    const key = requireThreadMetaKey({ ...context, author: this.keys, headEpoch, parentWriter });
    if (header.key !== key.key || header.account !== this.account || header.author !== this.deviceId ||
        header.ckpt.account !== this.account || !equalMetaCursor(header.ckpt, context.list.checkpoint())) {
      throw new ProtocolError("stale_key", "Metadata checkpoint signing context changed");
    }
    return signMetaCheckpoint(header, this.keys.sign.seed);
  }

  /** The queued bytes can be retried only after verified rotation, regardless of the proof's old key. */
  requireMetaPublication(thread: string, headEpoch: number, parentThread?: string | null): void {
    const parentWriter = typeof parentThread === "string" ? this.keyrings.get(parentThread)?.writer : parentThread;
    requireThreadMetaKey({ ...this.recordContext(thread), author: this.keys, headEpoch, parentWriter });
  }

  openCommand(raw: unknown, check?: CommandCheck): Promise<ReturnType<typeof openCommand>> {
    return this.openPeerMessage(() => {
      const command = openCommand(raw, { list: this.list, me: this.keys });
      check?.beforeCheckpoint(command);
      try {
        this.list.acceptCheckpoint(command.body.ckpt);
      } catch (error) {
        if (!(error instanceof ListBehindError)) check?.invalidCheckpoint(command, error);
        throw error;
      }
      return command;
    });
  }

  recordContext(threadId: string): Parameters<typeof openThreadRecord>[1] {
    this.requireReady();
    if (this.pending) this.listBehind();
    return this.threadContext(threadId);
  }

  /** Check an already-authenticated terminal while other identity work is queued. */
  terminalContext(threadId: string): Parameters<typeof openThreadRecord>[1] | undefined {
    if (this.list.get(this.deviceId)?.revokedSeq !== undefined) this.requireMembership();
    if (!this.synchronized || this.retired) return;
    this.list.requireOpen();
    this.requireMembership();
    return this.threadContext(threadId);
  }

  /** Only for projecting locally retained proofs against the last verified list while offline. */
  cachedMetaContext(threadId: string): Parameters<typeof openThreadRecord>[1] {
    this.list.requireOpen();
    this.requireMembership();
    return this.threadContext(threadId);
  }

  private threadContext(threadId: string): Parameters<typeof openThreadRecord>[1] {
    const keyring = this.keyrings.get(threadId);
    if (!keyring) throw new ProtocolError("missing_key", "Fetch a key grant before opening this thread");
    return { list: this.list, keyring };
  }

  writerRevocation(thread: string, cachedWriter?: string): { cutoff: CutoffItem | undefined } | undefined {
    const writer = this.keyrings.get(thread)?.writer ?? cachedWriter;
    if (writer && this.list.get(writer)?.revokedSeq !== undefined) {
      return { cutoff: this.list.cutoff(writer, thread) };
    }
  }

  openRecord(threadId: string, raw: unknown): ReturnType<typeof openThreadRecord> {
    return openThreadRecord(raw, this.recordContext(threadId));
  }

  openHistory(threadId: string, raws: readonly unknown[]): ReturnType<typeof openThreadHistory> {
    return openThreadHistory(raws, this.recordContext(threadId));
  }

  async openFrame(threadId: string, raw: unknown, appliedEpoch: number, appliedKey: string): ReturnType<typeof openThreadFrame> {
    const session = this.session;
    const context = this.recordContext(threadId);
    const opened = await openThreadFrame(raw, {
      ...context, appliedEpoch, appliedKey,
      acceptFrame: ({ thread, author, boot, n, at, now }) => this.storage.acceptFrame(thread, author, boot, n, at, now),
    });
    // A disconnect or list update may have raced the durable write.
    this.assertSession(session);
    this.recordContext(threadId).list.requireActive(opened.envelope.author);
    return opened;
  }

  private openPeerMessage<T>(open: () => T | Promise<T>): Promise<T> {
    const session = this.session;
    return this.serialize(async () => {
      this.assertSession(session);
      this.requireReady();
      try {
        const result = await open();
        this.assertSession(session);
        return result;
      } catch (error) {
        if (error instanceof ListBehindError) {
          const { checkpoint } = error;
          const unreachable = this.unreachablePeerCheckpoint;
          if (unreachable?.seq !== checkpoint.seq || unreachable.hash !== checkpoint.hash) {
            this.peerCheckpointHint = { ...checkpoint };
            this.synchronized = false;
          }
        }
        if (this.list.frozen) await this.persist();
        throw error;
      }
    });
  }

  private checkPeerCheckpointHint(): void {
    const hint = this.peerCheckpointHint;
    this.peerCheckpointHint = null;
    if (!hint) return;
    try {
      this.list.acceptCheckpoint(hint);
    } catch (error) {
      if (!(error instanceof ListBehindError)) throw error;
      // The original message is still rejected. Its replay must not pause the whole client again.
      this.unreachablePeerCheckpoint = hint;
      console.warn("Bosun device list sync did not reach a peer checkpoint");
    }
  }

  private requireReady(): void {
    this.list.requireOpen();
    if (!this.synchronized) this.listBehind();
  }

  private requireMembership(): void {
    if (this.relayRevoked) throw new ProtocolError("revoked_device", "The relay removed this device");
    const member = this.list.requireActive(this.deviceId, "client");
    if (b64u(member.box) !== b64u(this.keys.box.publicKey)) {
      throw new ProtocolError("wrong_device_key", "The client encryption key differs from its signed join entry");
    }
  }

  private assertSession(session: number): void {
    if (session !== this.session) this.listBehind();
  }

  private listBehind(): never {
    throw new ProtocolError("list_behind", "The device list needs a successful relay sync");
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    if (this.retired) return Promise.reject(new ProtocolError("invalid", "Enrollment is closed"));
    this.pending++;
    const task = this.tail.then(work).finally(() => { this.pending--; });
    this.tail = task.then(() => {}, () => {});
    return task;
  }

  private async persist(): Promise<void> {
    if (this.retired) return;
    const checkpoint = this.list.head ? this.list.checkpoint() : null;
    const snapshot: Snapshot = {
      v: 0,
      account: this.account,
      device: this.deviceId,
      entries: this.list.entries,
      checkpoint,
      fork: this.list.forkEvidence,
      ...(this.relay && { relay: this.relay }),
      ...(this.joined && { joined: true }),
      ...(this.discovery.size && { discovery: [...this.discovery.values()] }),
    };
    const encoded = JSON.stringify(snapshot);
    if (encoded !== this.stored) await this.storage.setSetting(null, SETTING, encoded);
    this.stored = encoded;
    this.savedCheckpoint = checkpoint;
    for (const listener of this.listeners) {
      try { listener(); } catch { /* A view listener must not interrupt sync. */ }
    }
  }
}
