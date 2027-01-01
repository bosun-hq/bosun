// Discovery (BOS-203, protocol §11.5): each device publishes one encrypted, signed inventory record under the account
// key; the relay keeps the latest per device without reading it. Plus the per-direction reachability shown in the UI.
import { canonicalBytes, xchacha20poly1305Open, xchacha20poly1305Seal } from "@bosun/crypto";
import { b64u, fromB64u, ProtocolError, readDevelopmentPorts, readMachineSettings, type DevelopmentPortsState, readDirectLanInventory, readTaskProfilePolicy, type TaskProfilePolicy, readRuntimeBilling, readRuntimeQuota, readRuntimeUpdateChecks, readTerminalPolicy, type DirectLanInventory, type MachineSettings, type RuntimeBillingSnapshot, type RuntimeQuotaSnapshot, type RuntimeUpdateChecksSnapshot, type TerminalPolicySnapshot } from "@bosun/protocol";
import type { DeviceIdentity } from "./account.ts";
import type { DeviceList } from "./device-list.ts";
import { readInventoryRuntimeBilling, readInventoryRuntimeQuota } from "./discovery-extensions.ts";
import type { Keyring, KeyMaterial } from "./keys.ts";
import { isAccountId, isDeviceId, isKeyId } from "./ids.ts";
import { bin, closed, int, isObj, parseJson, randomBytes, sign, str, verify, without } from "./wire.ts";

export interface DiscoveryEnvelope { v: 0; t: "disc"; account: string; author: string; seq: number; key: string; nonce: string; ct: string; sig: string }
export type DiscoveryHeader = Omit<DiscoveryEnvelope, "ct" | "sig">;
const DISC_FIELDS = ["v", "t", "account", "author", "seq", "key", "nonce", "ct", "sig"] as const;

/**
 * Inventory body. Only `name` and `at` are fixed here; BOS-303 (runtimes) and BOS-210 (projects) define their arrays.
 * Readers ignore unknown fields (§2).
 */
export interface Inventory {
  machineSettings?: MachineSettings;
  runtimePreferences?: MachineSettings["runtimePreferences"];
  usageSources?: MachineSettings["usageSources"];
  /** Sent outside the closed settings object so older clients can still read their settings. */
  usageSourceActions?: true;
  terminalInstance?: string;
  terminalPolicy?: TerminalPolicySnapshot;
  runtimeBilling?: RuntimeBillingSnapshot;
  /** §5.16: this machine's update-check setting. */
  runtimeUpdateChecks?: RuntimeUpdateChecksSnapshot;
  runtimeQuotaV1?: true;
  runtimeQuota?: RuntimeQuotaSnapshot;
  scratchThreads?: true;
  /** What the machine runs on. Machines before this field was added leave it out. */
  os?: "macOS" | "Linux";
  /** The machine can run the main chat of a project (`role: "project"` in `thread_create`). */
  projectChat?: true;
  projectContext?: true;
  /** The machine takes edits of a project's context that waited for it, and a newer context with a message (§5.18). */
  projectContextEdits?: true;
  /** A Thread can have a brief (`thread_brief_set`, and `brief` and `ticket` in `thread_create`). */
  threadBrief?: true;
  /** A main chat keeps tickets for later (`project_ticket_set`, `project_ticket_close`). */
  projectTickets?: true;
  /** The machine keeps the links of its Threads (`thread_link`). */
  threadLinks?: true;
  /** §5.6.4: the machine lists the uncommitted changes of a thread's folder (`git.status`, `git.diff`). */
  workspaceChanges?: true;
  scratchDirectoryManagement?: true;
  /** §11.5 (with `worktreeWorkspace: true`): `project_workspaces` and attaching a thread to an existing worktree. */
  workspaceAttach?: true;
  projectRemoval?: true;
  projectFolders?: true;
  /** The machine can clone a repository into a folder it listed (`project_clone`). */
  projectClone?: true;
  /** The machine can hand a thread over to another machine and take one over (`thread_move`, §5.17). */
  threadMove?: true;
  prCheckoutRefusalDetails?: true;
  sendNotAfter?: true;
  threadDeletion?: true;
  developmentPortPreviews?: true;
  /** §5.8: the machine's switch for development ports. Older machines leave it out. */
  developmentPorts?: DevelopmentPortsState;
  /** §5.13: this machine takes `decision: "default"` for a peer, which removes its rule. */
  taskPolicyPeerReset?: true;
  /** §5.13: what this machine does with tasks that its own threads start in their project. */
  ownTaskDecision?: "accept" | "ask" | "reject";
  taskOrchestrationV1?: true;
  /** §8.8: this machine, as a parent writer, applies `task_retry` and publishes `retry` on ended task cards. */
  taskUserRetry?: true;
  /**
   * §11.5: this machine implements the actions on paused work: ending a pause or switching at it as a thread's writer,
   * reassign and the handoff preview as a parent writer, and carried context as a target.
   */
  pauseActions?: true;
  /** §11.5: this writer applies `thread_fork` and `thread_fork_seed_settle`. */
  threadFork?: true;
  /** §5.19: this writer signs Codex and Claude Code in. */
  runtimeSignIn?: true;
  /** §5.19: this writer asks a gateway for its models. */
  gatewayModels?: true;
  /** §§8.4, 8.6: this machine admits subtasks under the subtask profiles its runtime rows advertise. */
  taskProfileChildren?: true;
  /** §11.5: the subtask profiles this machine's task policy accepts, per source. */
  taskProfilePolicy?: TaskProfilePolicy;
  directLan?: DirectLanInventory;
  name: string;
  at: number;
  /** A machine's first scan can publish available CLIs before the installed list is complete. */
  runtimeScanPending?: true;
  /** Optional one-shot, machine-local usage import. Absence means unavailable. */
  usageImport?: "idle" | "running" | "complete" | "failed";
  runtimes?: { id: string; version?: string; loggedIn?: boolean; [k: string]: unknown }[];
  projects?: { id: string; [k: string]: unknown }[];
  [k: string]: unknown;
}

export interface ProjectSummary { id: string; name: string; remote?: string; dirty?: boolean }

export interface DiscoveredProject {
  candidate: string;
  name: string;
  path: string;
  remote?: string;
  branch?: string;
  lastUsedAt: number;
  runtimes: ("claude" | "codex")[];
}

export function readDiscoveredProjects(raw: unknown): DiscoveredProject[] | undefined {
  if (!Array.isArray(raw) || raw.length > 50) return undefined;
  const result: DiscoveredProject[] = [];
  const ids = new Set<string>();
  let previous = Infinity;
  for (const value of raw) {
    if (!isObj(value)) return undefined;
    const { candidate, name, path, remote, branch, lastUsedAt, runtimes } = value;
    if (typeof candidate !== "string" || !/^cand_[a-z2-7]{26}$/.test(candidate) || ids.has(candidate) ||
        typeof name !== "string" || !name || typeof path !== "string" || !path ||
        (remote !== undefined && typeof remote !== "string") || (branch !== undefined && typeof branch !== "string") ||
        typeof lastUsedAt !== "number" || !Number.isSafeInteger(lastUsedAt) || lastUsedAt < 0 || lastUsedAt > previous ||
        !Array.isArray(runtimes) || !runtimes.length || new Set(runtimes).size !== runtimes.length ||
        !runtimes.every(runtime => runtime === "claude" || runtime === "codex")) return undefined;
    ids.add(candidate);
    previous = lastUsedAt;
    result.push({ candidate, name, path, lastUsedAt, runtimes,
      ...(remote !== undefined && { remote }), ...(branch !== undefined && { branch }) });
  }
  return result;
}

export function isProjectId(value: unknown): value is string {
  return typeof value === "string" && /^prj_[a-z0-9_-]{1,60}$/.test(value);
}

/** The project summary shared by the client picker and the machine target directory. */
export function readProjectSummaries(raw: unknown): ProjectSummary[] {
  if (!Array.isArray(raw)) return [];
  const projects = new Map<string, ProjectSummary>();
  for (const entry of raw) {
    if (!isObj(entry) || !isProjectId(entry.id)) continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const remote = typeof entry.remote === "string" ? entry.remote : "";
    // A repository key is a normalized network remote, with no credentials, local path or URL.
    const networkRemote = /^[a-z0-9][a-z0-9.-]*(?:\/[\p{L}\p{N}_. -]+)+$/u.test(remote)
      && !remote.split("/").some(part => !part.trim() || part === "." || part === "..");
    projects.set(entry.id, {
      id: entry.id,
      name: name && name.length <= 120 && !/[\/\\\u0000-\u001f\u007f]/.test(name) ? name : entry.id,
      ...(networkRemote && { remote }),
      ...(typeof entry.dirty === "boolean" && { dirty: entry.dirty }),
    });
  }
  return [...projects.values()];
}

export function parseDiscovery(value: unknown): DiscoveryEnvelope {
  const o = closed(value, "disc", DISC_FIELDS);
  return {
    v: 0, t: "disc", account: str(o, "account", isAccountId), author: str(o, "author", isDeviceId), seq: int(o, "seq", 1),
    key: str(o, "key", isKeyId), nonce: bin(o, "nonce", { exact: 24 }), ct: bin(o, "ct", { min: 16 }), sig: bin(o, "sig", { exact: 64 }),
  };
}

/** Encrypts `inventory` under the account key and signs it. `seq` must grow with every publish (the relay keeps the latest). */
export function buildDiscovery(input: { account: string; author: DeviceIdentity; seq: number; accountKey: KeyMaterial; inventory: Inventory; nonce?: Uint8Array }): DiscoveryEnvelope {
  if (input.accountKey.scope !== input.account) throw new ProtocolError("wrong_scope", "discovery needs the account key");
  const nonce = input.nonce ?? randomBytes(24);
  const header: DiscoveryHeader = { v: 0, t: "disc", account: input.account, author: input.author.device, seq: input.seq, key: input.accountKey.key, nonce: b64u(nonce) };
  const ct = xchacha20poly1305Seal(input.accountKey.secret, nonce, canonicalBytes(input.inventory), canonicalBytes(header));
  return { ...header, ct: b64u(ct), sig: b64u(sign(input.author.sign.seed, header, ct)) };
}

/** Everything that needs no secret (the relay runs it before storing): author active, key committed, signature. */
export function verifyDiscovery(list: DeviceList, raw: unknown): DiscoveryEnvelope {
  const env = parseDiscovery(raw);
  if (env.account !== list.account) throw new ProtocolError("wrong_account", `discovery record of ${env.account}`);
  const author = list.requireActive(env.author);
  if (!list.accountKeyCommit(env.key)) throw new ProtocolError("unknown_key", `account key ${env.key} is not committed in the device list`);
  if (!verify(author.sign, without(env, "ct", "sig"), env.sig, fromB64u(env.ct))) throw new ProtocolError("bad_signature", "discovery signature does not verify");
  return env;
}

/**
 * Verifies a discovery record: author active in the list, signature, decryption under the account keyring, and
 * `seq` above the last one accepted from that device (`lastSeq`, so the relay cannot replay an older inventory).
 */
export function openDiscovery(raw: unknown, ctx: { list: DeviceList; accountKeys: Keyring; lastSeq?: number }): { envelope: DiscoveryEnvelope; inventory: Inventory } {
  const env = parseDiscovery(raw);
  if (env.account !== ctx.list.account) throw new ProtocolError("wrong_account", `discovery record of ${env.account}`);
  const author = ctx.list.requireActive(env.author);
  const header = without(env, "ct", "sig");
  const ct = fromB64u(env.ct);
  if (!verify(author.sign, header, env.sig, ct)) throw new ProtocolError("bad_signature", "discovery signature does not verify");
  if (ctx.lastSeq !== undefined && env.seq <= ctx.lastSeq) throw new ProtocolError("rollback", `discovery seq ${env.seq} is not after ${ctx.lastSeq}`);
  const committed = ctx.list.accountKeyCommit(env.key);
  if (!committed) throw new ProtocolError("unknown_key", `account key ${env.key} is not committed in the device list`);
  const held = ctx.accountKeys.get(env.key);
  if (!held) throw new ProtocolError("missing_key", `no account key ${env.key}`);
  if (held.commit !== committed) throw new ProtocolError("key_conflict", `account key ${env.key} differs from its commitment`);
  const key = held.secret;
  let plain: Uint8Array;
  try { plain = xchacha20poly1305Open(key, fromB64u(env.nonce), ct, canonicalBytes(header)); } catch { throw new ProtocolError("decrypt_failed", "discovery record does not decrypt"); }
  const inventory = parseJson(plain, "inventory");
  if (!isObj(inventory) || typeof inventory.name !== "string" || typeof inventory.at !== "number") throw new ProtocolError("invalid", "inventory needs name and at");
  if (author.role !== "machine" || !(inventory.usageImport === "idle" || inventory.usageImport === "running" ||
      inventory.usageImport === "complete" || inventory.usageImport === "failed")) delete inventory.usageImport;
  if (author.role !== "machine" || inventory.runtimeScanPending !== true) delete inventory.runtimeScanPending;
  if (author.role !== "machine" || inventory.taskOrchestrationV1 !== true) delete inventory.taskOrchestrationV1;
  if (author.role !== "machine" || inventory.taskUserRetry !== true) delete inventory.taskUserRetry;
  if (author.role !== "machine" || inventory.pauseActions !== true) delete inventory.pauseActions;
  if (author.role !== "machine" || inventory.threadFork !== true) delete inventory.threadFork;
  if (author.role !== "machine" || inventory.runtimeSignIn !== true) delete inventory.runtimeSignIn;
  if (author.role !== "machine" || inventory.gatewayModels !== true) delete inventory.gatewayModels;
  if (author.role !== "machine" || inventory.taskProfileChildren !== true) delete inventory.taskProfileChildren;
  if (inventory.taskProfilePolicy !== undefined) {
    const policy = author.role === "machine" ? readTaskProfilePolicy(inventory.taskProfilePolicy) : undefined;
    if (policy) inventory.taskProfilePolicy = policy;
    else delete inventory.taskProfilePolicy;
  }
  if (author.role !== "machine" || inventory.projectFolders !== true) delete inventory.projectFolders;
  if (author.role !== "machine" || inventory.projectClone !== true) delete inventory.projectClone;
  if (author.role !== "machine" || inventory.threadMove !== true) delete inventory.threadMove;
  if (author.role !== "machine" || inventory.projectRemoval !== true) delete inventory.projectRemoval;
  if (author.role !== "machine" || inventory.prCheckoutRefusalDetails !== true) delete inventory.prCheckoutRefusalDetails;
  if (author.role !== "machine" || inventory.sendNotAfter !== true) delete inventory.sendNotAfter;
  if (author.role !== "machine" || inventory.threadDeletion !== true) delete inventory.threadDeletion;
  if (author.role !== "machine" || inventory.projectChat !== true) delete inventory.projectChat;
  if (author.role !== "machine" || inventory.projectContext !== true) delete inventory.projectContext;
  if (author.role !== "machine" || inventory.taskPolicyPeerReset !== true) delete inventory.taskPolicyPeerReset;
  if (author.role !== "machine" || !["accept", "ask", "reject"].includes(inventory.ownTaskDecision as string)) delete inventory.ownTaskDecision;
  if (inventory.developmentPorts !== undefined) {
    const ports = author.role === "machine" ? readDevelopmentPorts(inventory.developmentPorts) : undefined;
    if (ports) inventory.developmentPorts = ports;
    else delete inventory.developmentPorts;
  }
  if (author.role !== "machine" || inventory.projectContextEdits !== true) delete inventory.projectContextEdits;
  if (author.role !== "machine" || inventory.threadBrief !== true) delete inventory.threadBrief;
  if (author.role !== "machine" || inventory.projectTickets !== true) delete inventory.projectTickets;
  if (author.role !== "machine" || inventory.threadLinks !== true) delete inventory.threadLinks;
  if (author.role !== "machine" || inventory.workspaceChanges !== true) delete inventory.workspaceChanges;
  if (inventory.scratchThreads !== true) delete inventory.scratchThreads;
  if (inventory.os !== "macOS" && inventory.os !== "Linux") delete inventory.os;
  if (inventory.scratchThreads !== true || inventory.scratchDirectoryManagement !== true) delete inventory.scratchDirectoryManagement;
  if (inventory.worktreeWorkspace !== true || inventory.workspaceAttach !== true) delete inventory.workspaceAttach;
  if (inventory.discovered !== undefined) {
    const discovered = readDiscoveredProjects(inventory.discovered);
    if (discovered) inventory.discovered = discovered;
    else delete inventory.discovered;
  }
  if (inventory.directLan !== undefined) {
    const directLan = author.role === "machine" ? readDirectLanInventory(inventory.directLan) : undefined;
    if (directLan) inventory.directLan = directLan;
    else delete inventory.directLan;
  }
  if (inventory.terminalPolicy !== undefined) {
    const policy = author.role === "machine" ? readTerminalPolicy(inventory.terminalPolicy) : undefined;
    if (policy) inventory.terminalPolicy = policy;
    else delete inventory.terminalPolicy;
  }
  if (inventory.runtimeBilling !== undefined) {
    const billing = author.role === "machine" ? readRuntimeBilling(inventory.runtimeBilling) : undefined;
    const verified = billing && readInventoryRuntimeBilling(new TextDecoder().decode(plain), billing);
    if (verified) inventory.runtimeBilling = verified;
    else delete inventory.runtimeBilling;
  }
  if (inventory.runtimeUpdateChecks !== undefined) {
    const checks = author.role === "machine" ? readRuntimeUpdateChecks(inventory.runtimeUpdateChecks) : undefined;
    if (checks) inventory.runtimeUpdateChecks = checks;
    else delete inventory.runtimeUpdateChecks;
  }
  if (inventory.runtimeQuotaV1 !== undefined || inventory.runtimeQuota !== undefined) {
    const verified = author.role === "machine" && env.key === ctx.list.accountKeyForPublication(true)
      ? readInventoryRuntimeQuota(new TextDecoder().decode(plain), readRuntimeQuota(inventory.runtimeQuota, inventory.at))
      : undefined;
    if (!verified?.unambiguousCapability || inventory.runtimeQuotaV1 !== true) delete inventory.runtimeQuotaV1;
    if (verified?.quota) inventory.runtimeQuota = verified.quota;
    else delete inventory.runtimeQuota;
  }
  if (author.role === "machine" && isObj(inventory.machineSettings) &&
      (inventory.runtimePreferences !== undefined || inventory.usageSources !== undefined || inventory.usageSourceActions === true)) {
    const settings = readMachineSettings({ ...inventory.machineSettings,
      runtimePreferences: inventory.runtimePreferences, usageSources: inventory.usageSources,
      usageSourceActions: inventory.usageSourceActions });
    if (settings) inventory.machineSettings = settings;
  }
  return { envelope: env, inventory: inventory as Inventory };
}

/**
 * Per-direction reachability (plan 3.5, protocol §9). Reachability can be asymmetric, so the UI shows relay presence
 * plus, per peer, the last time something verified arrived from it (inbound) and the last time it confirmed something
 * we sent (outbound: a `task_ack`, a reply to a command, an appended record after our `send`).
 */
export interface PeerStatus { online: boolean | null; lastSeen: number | null; lastInbound: number | null; lastOutbound: number | null }

export class Reachability {
  private readonly peers = new Map<string, PeerStatus>();

  private peer(device: string): PeerStatus {
    let p = this.peers.get(device);
    if (!p) this.peers.set(device, (p = { online: null, lastSeen: null, lastInbound: null, lastOutbound: null }));
    return p;
  }

  /** From the relay's `presence` message. */
  presence(device: string, online: boolean, lastSeen?: number): void {
    const p = this.peer(device);
    p.online = online;
    if (lastSeen !== undefined) p.lastSeen = lastSeen;
  }

  /** A verified message from `device` arrived (signature checked by the caller). */
  inbound(device: string, at: number): void { const p = this.peer(device); p.lastInbound = Math.max(p.lastInbound ?? 0, at); }

  /** `device` confirmed something we sent. */
  outbound(device: string, at: number): void { const p = this.peer(device); p.lastOutbound = Math.max(p.lastOutbound ?? 0, at); }

  status(device: string): PeerStatus { return { ...this.peer(device) }; }
}
