import { buildTerminalMessage, NonClientTerminalFrame, openTerminalMessage } from "@bosun/identity";
import {
  b64u, fromB64u, ProtocolError, terminalEnvelopeId, terminalHandle, TERMINAL_FRAME_BYTES, TERMINAL_FRAME_MS,
  type TerminalBinding, type TerminalError, type TerminalOpen, type TerminalReply, type TerminalRequest,
} from "@bosun/protocol";
import type { IdentityProvider } from "../identity.ts";
import type { DirectIngress } from "../direct-lan.ts";
import { bosunPaths } from "../config.ts";
import { slotLock } from "../enrollment.ts";
import type { TerminalAccount } from "./account.ts";
import { probeTerminalDirectory, sameTerminalDirectory, verifyDirectoryName, type TerminalDirectory } from "./cwd.ts";
import { TerminalSupervisor } from "./supervisor.ts";

const DETACH_MS = 5 * 60_000;
const IDLE_MS = 30 * 60_000;
const LIFETIME_MS = 8 * 60 * 60_000;
const RETAIN_MS = 60_000;
const CLOSE_RETAIN_MS = 2_000;
const CLOSE_REOPEN_WAIT_MS = 1_500;
export const TERMINAL_SUPERVISOR_IDLE_MS = 5 * 60_000;
const MAX_ENTRIES = 8;
const MAX_CLIENT_ENTRIES = 2;
const MAX_RECENT_OPENS = 8192;

export interface TerminalPolicySnapshot {
  effective: "account" | "disabled";
  localOverride: "account" | "disabled" | null;
  machineFence: number;
  vetoes: ReadonlyMap<string, ReadonlySet<string>>;
  vetoFences: ReadonlyMap<string, ReadonlyMap<string, number>>;
}

class Rate {
  private available: number;
  constructor(private readonly perSecond: number, private at: number) {
    this.available = perSecond;
  }
  budget(now: number): number {
    if (now > this.at) {
      this.available = Math.min(this.perSecond, this.available + (now - this.at) * this.perSecond / 1000);
      this.at = now;
    }
    return Math.floor(this.available);
  }
  take(amount: number, now: number): boolean {
    if (this.budget(now) < amount) return false;
    this.available -= amount;
    return true;
  }
}

interface Attachment {
  id: string;
  seq: number;
  cursor: number;
  sent: Map<string, number>;
  frames: Rate;
  bytes: Rate;
  ready: boolean;
  dirty: boolean;
  reading: boolean;
  exitSent: boolean;
}

interface Session {
  binding: TerminalBinding;
  owner: string;
  directory: TerminalDirectory;
  machineFence: number;
  vetoFence: number;
  created: number;
  lastInput: number;
  retainUntil?: number;
  detachedAt?: number;
  attachment?: Attachment;
  opening: boolean;
  attaching?: string;
  closing: boolean;
  routeGeneration: number;
}

function sameBinding(left: TerminalBinding, right: TerminalBinding): boolean {
  return left.thread === right.thread && left.machine === right.machine && left.project === right.project &&
    left.epoch === right.epoch && left.terminal === right.terminal && left.instance === right.instance;
}

export class ThreadTerminals {
  private readonly instance = terminalHandle();
  private readonly entries = new Map<string, Session>();
  private readonly reaping = new Map<string, Session>();
  private readonly openIds = new Map<string, number>();
  private saturatedUntil = 0;
  private readonly reservations = new Map<string, number>();
  private readonly ingress = new Map<string, { frames: Rate; bytes: Rate; at: number }>();
  private readonly slotWaiters = new Set<() => void>();
  private supervisor: TerminalSupervisor | undefined;
  private supervisorReady = false;
  private supervisorStarting: Promise<boolean> | undefined;
  private supervisorStopping: Promise<void> | undefined;
  private supervisorDrainingCrash = false;
  private idleStopping = false;
  private pendingSupervisorOpens = 0;
  private supervisorIdleSince: number | undefined;
  private idleShutdownTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly idleShutdownMs: number;
  private stopping = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private policyTimer?: ReturnType<typeof setInterval>;
  private advertised: string | undefined;
  private lastOverride: TerminalPolicySnapshot["localOverride"] | undefined;

  constructor(private readonly opts: {
    home: string;
    identity: IdentityProvider;
    now: () => number;
    access: () => TerminalPolicySnapshot | undefined;
    fixtureAccount?: TerminalAccount;
    hasRegisteredProjects: () => boolean;
    scratchThread?: (binding: TerminalBinding) => boolean;
    resolve: (binding: TerminalBinding, verifyHeader: boolean) => TerminalDirectory | null | undefined;
    probeDirectory?: typeof probeTerminalDirectory;
    pinLegacy?: (project: string) => Promise<void | "busy"> | undefined;
    send: (text: string, device: string, expiresAt: number) => boolean;
    cancel: (ids: ReadonlySet<string>, device: string) => void;
    inventoryChanged: () => void;
    audit: (at: number, device: string, project: string | undefined, outcome: TerminalError | "created" | "attached",
      open?: { kind: "create" | "attach"; request: string }) => void;
    /** Shut down the lazily-started supervisor subprocess after this long with zero active terminals. Default 5 min. */
    idleShutdownMs?: number;
  }) {
    this.idleShutdownMs = opts.idleShutdownMs ?? TERMINAL_SUPERVISOR_IDLE_MS;
  }

  get terminalInstance(): string | undefined { return this.advertised; }
  get supervisorRunning(): boolean { return this.supervisor !== undefined; }

  hasThread(thread: string): boolean {
    return [...this.entries.values(), ...this.reaping.values()].some(session => session.binding.thread === thread);
  }

  start(): void {
    this.refreshPolicy();
    this.policyTimer = setInterval(() => this.refreshPolicy(), 250);
    this.policyTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.policyTimer);
    clearInterval(this.timer);
    this.clearIdleShutdown();
    this.advertised = undefined;
    this.recheckSessions(undefined);
    this.reaping.clear();
    this.openIds.clear();
    this.reservations.clear();
    this.ingress.clear();
    this.notifySlotChange();
    await this.supervisor?.stop();
    await this.supervisorStopping;
  }

  private notifySlotChange(): void {
    for (const wake of [...this.slotWaiters]) wake();
  }

  detachAll(): void {
    for (const session of this.entries.values()) this.detach(session);
  }

  closeForRouteLoss(device?: string): number {
    let closed = 0;
    for (const session of this.entries.values()) {
      if (device === undefined || session.owner === device) {
        this.drop(session);
        closed++;
      }
    }
    return closed;
  }

  peerOffline(device: string): void {
    for (const session of this.entries.values()) if (session.owner === device) this.detach(session);
  }

  directUnavailable(id: string): void {
    for (const session of this.entries.values()) {
      if (session.attachment?.sent.has(id)) this.detach(session);
    }
  }

  projectBusy(project: string): boolean {
    if ([...this.entries.values()].some(session => session.binding.project === project && session.retainUntil === undefined) ||
        [...this.reaping.values()].some(session => session.binding.project === project)) return true;
    if (this.supervisorReady) return false;
    // During a daemon restart, the previous supervisor may still own terminal jobs.
    try {
      const release = slotLock(bosunPaths(this.opts.home), "terminal");
      release?.();
      return !release;
    } catch {
      return true;
    }
  }

  recheck(forceWithdrawal = false): void {
    this.refreshPolicy(forceWithdrawal);
  }

  private recheckSessions(policy: TerminalPolicySnapshot | undefined, invalidated?: Session): void {
    const cancelled = new Map<string, Set<string>>();
    for (const session of this.entries.values()) {
      if (session === invalidated || this.sessionError(session, policy)) this.drop(session, cancelled);
    }
    for (const [device, ids] of cancelled) this.opts.cancel(ids, device);
  }

  async receive(raw: unknown, route?: DirectIngress): Promise<void> {
    if (this.stopping) return;
    let message: ReturnType<typeof openTerminalMessage>;
    const { identity } = this.opts;
    const now = this.opts.now();
    try {
      message = openTerminalMessage(raw, identity.list, identity.machine, now);
    } catch (error) {
      if (error instanceof NonClientTerminalFrame) {
        if (this.admit(error.device, now)) this.opts.audit(now, error.device, undefined, "terminal_denied");
      } else if (identity.list.frozen) {
        this.recheck();
        identity.persist();
      }
      return;
    }
    const { id, sender, body } = message;
    if (body.op === "terminal_output" || body.op === "terminal_exit" || body.machine !== identity.machine.device) return;

    if (body.op === "terminal_open") {
      const key = sender + "/" + id;
      if (this.openIds.has(key)) return;
      if (now < this.saturatedUntil || this.openIds.size >= MAX_RECENT_OPENS) {
        // Refuse any unrecorded frame until its signed lifetime has passed.
        this.saturatedUntil = Math.max(this.saturatedUntil, body.expiresAt);
        if (this.admit(sender, now)) this.reject(sender, id, body, "busy", route);
        return;
      }
      this.openIds.set(key, body.expiresAt);
      if (!this.admit(sender, now)) {
        this.peerOffline(sender);
        this.reject(sender, id, body, "busy", route);
        return;
      }
      await this.open(sender, id, body, now, route);
      return;
    }
    if (route && !route.isSelected(sender)) return;
    const data = body.op === "terminal_input" ? fromB64u(body.data) : undefined;
    if (!this.admit(sender, now, data?.length)) {
      this.peerOffline(sender);
      return;
    }
    const session = this.entries.get(body.terminal);
    if (!session || session.owner !== sender || !sameBinding(session.binding, body)) return;
    if (!this.stillAuthorized(session) || this.opts.now() >= body.expiresAt) return;
    this.expire(session, now);
    this.action(session, body, data);
  }

  private admit(sender: string, now: number, bytes = 0): boolean {
    let rate = this.ingress.get(sender);
    if (!rate) {
      rate = { frames: new Rate(64, now), bytes: new Rate(64 * 1024, now), at: now };
      this.ingress.set(sender, rate);
    }
    rate.at = now;
    return rate.frames.take(1, now) && rate.bytes.take(bytes, now);
  }

  private policy(): TerminalPolicySnapshot | undefined {
    try { return this.opts.access(); }
    catch { return undefined; }
  }

  private activeClient(device: string): boolean {
    const { list, machine } = this.opts.identity;
    return !list.frozen && list.isActive(machine.device) && list.isActive(device) && list.get(device)?.role === "client";
  }

  private refreshPolicy(forceWithdrawal = false): void {
    if (this.stopping) return;
    const policy = this.policy();
    this.recheckSessions(forceWithdrawal ? undefined : policy);
    this.prune(this.opts.now());
    const { list } = this.opts.identity;
    const enabled = policy?.effective === "account" && this.opts.hasRegisteredProjects() &&
      list.active("client").some(client => this.activeClient(client.device));
    // Supervisor starts lazily on first authorized terminal open/attach and shuts down when idle.
    this.maybeShutdownIdleSupervisor(!enabled);
    this.advertise(enabled && !this.supervisorDrainingCrash, policy?.localOverride);
  }

  private isSupervisorIdle(): boolean {
    return !!this.supervisor && !this.supervisorStarting && !this.supervisorStopping && !this.stopping &&
      this.entries.size === 0 && this.reaping.size === 0 && this.pendingSupervisorOpens === 0;
  }

  private clearIdleShutdown(): void {
    clearTimeout(this.idleShutdownTimer);
    this.idleShutdownTimer = undefined;
    this.supervisorIdleSince = undefined;
  }

  private scheduleIdleShutdown(): void {
    if (!this.isSupervisorIdle()) {
      this.clearIdleShutdown();
      return;
    }
    const now = this.opts.now();
    if (this.supervisorIdleSince === undefined) this.supervisorIdleSince = now;
    const remaining = Math.max(0, this.idleShutdownMs - (now - this.supervisorIdleSince));
    if (remaining === 0) {
      void this.shutdownIdleSupervisor();
      return;
    }
    if (!this.idleShutdownTimer) {
      this.idleShutdownTimer = setTimeout(() => {
        this.idleShutdownTimer = undefined;
        void this.shutdownIdleSupervisor();
      }, remaining);
      this.idleShutdownTimer.unref?.();
    }
  }

  private maybeShutdownIdleSupervisor(immediate: boolean): void {
    if (!this.isSupervisorIdle()) {
      this.clearIdleShutdown();
      return;
    }
    if (immediate) {
      void this.shutdownIdleSupervisor();
      return;
    }
    if (this.supervisorIdleSince !== undefined && this.opts.now() - this.supervisorIdleSince >= this.idleShutdownMs) {
      void this.shutdownIdleSupervisor();
      return;
    }
    this.scheduleIdleShutdown();
  }

  private async shutdownIdleSupervisor(): Promise<void> {
    if (!this.isSupervisorIdle()) return;
    const supervisor = this.supervisor;
    if (!supervisor) return;
    this.clearIdleShutdown();
    this.idleStopping = true;
    this.supervisorReady = false;
    const stopping = supervisor.stop().catch(() => {}).finally(() => {
      if (this.supervisor === supervisor) this.supervisor = undefined;
      if (this.supervisorStopping === stopping) this.supervisorStopping = undefined;
      this.idleStopping = false;
    });
    this.supervisorStopping = stopping;
    await stopping;
  }

  private ensureSupervisor(): Promise<boolean> {
    if (this.stopping) return Promise.resolve(false);
    if (this.supervisorReady && this.supervisor) return Promise.resolve(true);
    if (this.supervisorStarting) return this.supervisorStarting;
    const starting = (async () => {
      if (this.supervisorStopping) await this.supervisorStopping.catch(() => {});
      if (this.stopping) return false;
      if (this.supervisorReady && this.supervisor) return true;
      if (this.supervisor) {
        await this.supervisor.exited.catch(() => {});
        if (this.stopping) return false;
      }
      try {
        const supervisor = new TerminalSupervisor(this.opts.home, event => {
          if (event.kind === "discarded") {
            this.reaping.delete(event.terminal);
            this.notifySlotChange();
            this.scheduleIdleShutdown();
            return;
          }
          const session = this.entries.get(event.terminal);
          if (!session) return;
          if (event.kind === "detached") {
            if (session.attachment?.id === event.attachment) this.detach(session);
            return;
          }
          if (event.kind === "exited") {
            session.retainUntil = this.opts.now() + (session.closing && session.attachment?.exitSent ? CLOSE_RETAIN_MS : RETAIN_MS);
            this.notifySlotChange();
          }
          if (session.attachment) session.attachment.dirty = true;
        }, () => {
          this.supervisorReady = false;
          const planned = this.idleStopping || this.stopping;
          // The disconnected supervisor owns teardown. Fence all queued sends
          // before its replacement can advertise readiness.
          const cancelled = new Map<string, Set<string>>();
          for (const session of this.entries.values()) {
            this.cancelFrames(session, cancelled);
            if (session.retainUntil === undefined) this.reaping.set(session.binding.terminal, session);
          }
          this.entries.clear();
          for (const [device, ids] of cancelled) this.opts.cancel(ids, device);
          if (!planned) {
            this.supervisorDrainingCrash = true;
            this.advertise(false, this.policy()?.localOverride);
          }
          this.notifySlotChange();
          void supervisor.exited.then(() => {
            if (this.supervisor === supervisor) {
              this.supervisor = undefined;
              this.supervisorDrainingCrash = false;
              this.reaping.clear();
              this.notifySlotChange();
              if (!this.stopping) this.refreshPolicy();
            }
          });
        });
        this.supervisor = supervisor;
        const ready = await supervisor.ready();
        if (this.stopping || this.supervisor !== supervisor) return false;
        this.supervisorReady = ready;
        return ready;
      } catch {
        // Spawn errors may include local paths. The feature remains unavailable.
        return false;
      }
    })().finally(() => {
      if (this.supervisorStarting === starting) this.supervisorStarting = undefined;
    });
    this.supervisorStarting = starting;
    return starting;
  }

  private advertise(enabled: boolean, localOverride: TerminalPolicySnapshot["localOverride"] | undefined): void {
    const value = enabled ? this.instance : undefined;
    if (value === this.advertised && localOverride === this.lastOverride) return;
    this.advertised = value;
    this.lastOverride = localOverride;
    if (!this.stopping) this.opts.inventoryChanged();
  }

  private directory(binding: TerminalBinding, verifyHeader: boolean): TerminalDirectory | null | TerminalError | undefined {
    try { return this.opts.resolve(binding, verifyHeader); }
    catch (error) {
      if (error instanceof ProtocolError && (error.code === "busy" || error.code === "project_removed")) return error.code;
      return undefined;
    }
  }

  private sessionError(session: Session, policy: TerminalPolicySnapshot | undefined): TerminalError | undefined {
    if (this.stopping || !this.activeClient(session.owner)) return "denied";
    if (!policy) return "unavailable";
    if (policy.effective === "disabled") return "terminal_disabled";
    const project = session.binding.project;
    if (policy.vetoes.get(project)?.has(session.owner)) return "terminal_denied";
    if (policy.machineFence !== session.machineFence ||
        (policy.vetoFences.get(project)?.get(session.owner) ?? 0) !== session.vetoFence) return "denied";
    const current = this.directory(session.binding, false);
    if (typeof current === "string") return current;
    if (current === undefined) return "denied";
    if (!current || !sameTerminalDirectory(current, session.directory)) return "terminal_unpinned";
  }

  private stillAuthorized(session: Session): boolean {
    const policy = this.policy();
    if (this.current(session) && !this.sessionError(session, policy)) return true;
    this.recheckSessions(policy, session);
    return false;
  }

  private async open(client: string, replyTo: string, body: TerminalOpen, now: number, route?: DirectIngress): Promise<void> {
    let authorized = false;
    const create = "cols" in body;
    const audit = (outcome: TerminalError | "created" | "attached") =>
      this.opts.audit(this.opts.now(), client, authorized ? body.project : undefined, outcome,
        { kind: create ? "create" : "attach", request: replyTo });
    const reject = (error: TerminalError) => {
      audit(error);
      this.reject(client, replyTo, body, error, route);
    };
    if (!this.activeClient(client)) { reject("denied"); return; }
    if (body.instance !== this.instance) { reject("stale"); return; }
    if (this.opts.scratchThread?.(body)) {
      reject("unknown_project");
      return;
    }
    let directory = this.directory(body, true);
    if (typeof directory === "string") { reject(directory); return; }
    if (directory === undefined) { reject("denied"); return; }
    const policy = this.policy();
    if (!policy) { reject("unavailable"); return; }
    if (policy.effective === "disabled") { reject("terminal_disabled"); return; }
    if (policy.vetoes.get(body.project)?.has(client)) { reject("terminal_denied"); return; }
    if (!directory) {
      try {
        if (await this.opts.pinLegacy?.(body.project) === "busy") { reject("busy"); return; }
      } catch { /* No verified pin. */ }
      directory = this.directory(body, true);
    }
    if (!directory || typeof directory === "string") { reject("terminal_unpinned"); return; }
    const probe = await (this.opts.probeDirectory ?? probeTerminalDirectory)(directory.path);
    if (probe.status === "busy") { reject("busy"); return; }
    const current = this.directory(body, true);
    if (probe.status !== "ready" || !sameTerminalDirectory(probe.directory, directory) ||
        !current || typeof current === "string" || !sameTerminalDirectory(current, directory) || !verifyDirectoryName(directory)) {
      reject("terminal_unpinned");
      return;
    }
    const latest = this.policy();
    if (!this.activeClient(client) || this.opts.now() >= body.expiresAt ||
        !latest || latest.effective === "disabled" || latest.vetoes.get(body.project)?.has(client) ||
        latest.machineFence !== policy.machineFence ||
        (latest.vetoFences.get(body.project)?.get(client) ?? 0) !== (policy.vetoFences.get(body.project)?.get(client) ?? 0)) {
      reject("denied");
      return;
    }
    authorized = true;
    const binding: TerminalBinding = {
      thread: body.thread, machine: body.machine, project: body.project, epoch: body.epoch,
      terminal: body.terminal, instance: body.instance,
    };
    const { terminal } = binding;
    let session = this.entries.get(terminal);
    if (create) {
      if (session || this.reaping.has(terminal) || this.reservations.has(terminal)) { reject("stale"); return; }
    } else if (!session || session.owner !== client || !sameBinding(session.binding, binding)) {
      reject("stale");
      return;
    }
    this.pendingSupervisorOpens++;
    this.clearIdleShutdown();
    try {
      if (!this.supervisorReady || !this.supervisor) {
        const ready = await this.ensureSupervisor();
        const afterStart = this.policy();
        if (this.stopping || !this.activeClient(client) || this.opts.now() >= body.expiresAt ||
            !afterStart || afterStart.effective === "disabled" || afterStart.vetoes.get(body.project)?.has(client) ||
            afterStart.machineFence !== policy.machineFence ||
            (afterStart.vetoFences.get(body.project)?.get(client) ?? 0) !== (policy.vetoFences.get(body.project)?.get(client) ?? 0)) {
          reject("denied");
          return;
        }
        if (!ready || !this.supervisorReady || !this.supervisor) { reject("unavailable"); return; }
      }
      route?.select(client);
      session = this.entries.get(terminal);
      if (create) {
        if (session || this.reaping.has(terminal) || this.reservations.has(terminal)) { reject("stale"); return; }
        const freed = await this.ensureCreateCapacity(client, body, policy);
        if (freed !== "ok") {
          if (freed !== "drop") reject(freed);
          return;
        }
        if (this.entries.has(terminal) || this.reaping.has(terminal) || this.reservations.has(terminal)) {
          reject("stale");
          return;
        }
        this.reservations.set(terminal, body.expiresAt);
        session = { owner: client, binding, directory, created: now, lastInput: now,
          machineFence: policy.machineFence, vetoFence: policy.vetoFences.get(body.project)?.get(client) ?? 0,
          opening: true, closing: false, routeGeneration: 0 };
        this.entries.set(terminal, session);
        this.startTimer();
        const result = await this.supervisor.request({
          kind: "open", terminal, directory, cols: body.cols, rows: body.rows,
          ...(this.opts.fixtureAccount && { fixtureAccount: this.opts.fixtureAccount }),
        });
        session.opening = false;
        if (!this.current(session)) return;
        if (session.routeGeneration !== 0) {
          this.drop(session);
          return;
        }
        if (!this.stillAuthorized(session)) return;
        if (result.kind !== "ok") {
          this.drop(session);
          reject("unavailable");
          return;
        }
      } else if (!session || session.owner !== client || !sameBinding(session.binding, binding)) {
        reject("stale");
        return;
      }
      if (!this.current(session)) return;
      if (!create && !this.stillAuthorized(session)) { reject("stale"); return; }
      const at = this.opts.now();
      this.expire(session, at);
      if (!this.current(session) || at >= body.expiresAt) {
        if (create) this.drop(session);
        reject("stale");
        return;
      }
      if (session.opening || session.attaching) { reject("busy"); return; }
      const routeGeneration = session.routeGeneration;
      const attachment = session.attaching = terminalHandle();
      const after = create ? 0 : body.after;
      const result = await this.supervisor.request({ kind: "attach", terminal, attachment, after });
      delete session.attaching;
      if (!this.current(session)) return;
      if (session.routeGeneration !== routeGeneration || (route && !route.isSelected(client))) {
        this.supervisor.send({ kind: "detach", terminal, attachment });
        if (create) this.drop(session);
        return;
      }
      if (!this.stillAuthorized(session)) return;
      if (result.kind !== "range") {
        if (create) this.drop(session);
        else if (session.attachment) session.attachment.dirty = true;
        reject(result.kind === "invalid_cursor" || result.kind === "unavailable" ? result.kind : "stale");
        return;
      }
      const attachedAt = this.opts.now();
      const next: Attachment = {
        id: attachment, seq: 0, cursor: after, sent: new Map(),
        frames: new Rate(64, attachedAt), bytes: new Rate(256 * 1024, attachedAt), ready: false, dirty: true, reading: false, exitSent: false,
      };
      this.cancelFrames(session);
      session.attachment = next;
      delete session.detachedAt;
      if (attachedAt >= body.expiresAt) {
        this.detach(session);
        if (create) this.drop(session);
        reject("stale");
        return;
      }
      const sent = this.send(client, {
        ...binding, op: "terminal_output", replyTo, attachment, start: result.start, end: result.end,
        expiresAt: attachedAt + TERMINAL_FRAME_MS,
      }, route);
      if (!sent) {
        this.detach(session);
        audit("unavailable");
        return;
      }
      next.sent.set(sent, attachedAt + TERMINAL_FRAME_MS);
      next.frames.take(1, attachedAt);
      next.ready = true;
      audit(create ? "created" : "attached");
    } finally {
      this.pendingSupervisorOpens--;
      this.scheduleIdleShutdown();
    }
  }

  private action(session: Session, body: Exclude<TerminalRequest, TerminalOpen>, data?: Uint8Array): void {
    const attachment = session.attachment;
    if (!this.current(session) || session.closing || session.retainUntil !== undefined ||
        session.attaching || !attachment?.ready || attachment.id !== body.attachment || body.seq < attachment.seq) return;
    if (body.seq > attachment.seq) { this.detach(session); return; }
    attachment.seq++;
    const action = body.op === "terminal_input" ? { data: data! } : body.op === "terminal_resize"
      ? { cols: body.cols, rows: body.rows } : { close: true as const };
    if (body.op === "terminal_close") session.closing = true;
    void this.supervisor?.request({ kind: "action", terminal: body.terminal, attachment: attachment.id, action }).then(result => {
      if (!this.current(session)) return;
      if (result.kind === "ok") {
        if (body.op === "terminal_input") session.lastInput = this.opts.now();
      } else {
        if (body.op === "terminal_close") session.closing = false;
        if (session.attachment === attachment) this.detach(session);
      }
    });
  }

  private detach(session: Session): void {
    session.routeGeneration++;
    const terminal = session.binding.terminal;
    // The supervisor may have replaced the current attachment before the reply arrives.
    if (session.attaching) this.supervisor?.send({ kind: "detach", terminal, attachment: session.attaching });
    const attachment = session.attachment;
    if (!attachment) return;
    delete session.attachment;
    session.detachedAt = this.opts.now();
    this.opts.cancel(new Set(attachment.sent.keys()), session.owner);
    this.supervisor?.send({ kind: "detach", terminal, attachment: attachment.id });
  }

  private current(session: Session): boolean {
    return this.entries.get(session.binding.terminal) === session;
  }

  private cancelFrames(session: Session, batch?: Map<string, Set<string>>): void {
    const sent = session.attachment?.sent;
    if (!sent?.size) return;
    if (!batch) {
      this.opts.cancel(new Set(sent.keys()), session.owner);
      return;
    }
    const ids = batch.get(session.owner) ?? new Set<string>();
    for (const id of sent.keys()) ids.add(id);
    batch.set(session.owner, ids);
  }

  private pickRetainedVictim(client: string, clientFull: boolean): Session | undefined {
    const candidates = [...this.entries.values()]
      .filter(entry => entry.retainUntil !== undefined && (!clientFull || entry.owner === client));
    candidates.sort((a, b) => {
      if (a.closing !== b.closing) return a.closing ? -1 : 1;
      if ((a.owner === client) !== (b.owner === client)) return a.owner === client ? -1 : 1;
      return (a.retainUntil ?? 0) - (b.retainUntil ?? 0);
    });
    return candidates[0];
  }

  private waitForSlotChange(maxWaitMs: number): Promise<void> {
    if (maxWaitMs <= 0) return Promise.resolve();
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.slotWaiters.delete(finish);
        resolve();
      };
      this.slotWaiters.add(finish);
      const timer = setTimeout(finish, Math.min(250, maxWaitMs));
      timer.unref?.();
    });
  }

  private async evictRetained(session: Session, wallDeadline: number, expiresAt: number): Promise<void> {
    const { terminal } = session.binding;
    const preserveFrames = Boolean(session.closing && session.attachment?.exitSent);
    this.drop(session, undefined, preserveFrames);
    while (this.reaping.get(terminal) === session && !this.stopping) {
      const remaining = wallDeadline - Date.now();
      if (remaining <= 0 || this.opts.now() >= expiresAt) break;
      await this.waitForSlotChange(remaining);
    }
  }

  /** Reclaim already-exited retained sessions (and briefly await actively closing/reaping ones) before rejecting a fresh create with `busy`. */
  private async ensureCreateCapacity(
    client: string,
    body: TerminalOpen,
    policy: TerminalPolicySnapshot,
  ): Promise<"ok" | "drop" | TerminalError> {
    const wallDeadline = Date.now() + CLOSE_REOPEN_WAIT_MS;
    let evicted = false;
    for (;;) {
      const at = this.opts.now();
      for (const existing of [...this.entries.values()]) this.expire(existing, at);
      if (this.reservations.size >= MAX_RECENT_OPENS) return "busy";
      const entries = [...this.entries.values(), ...this.reaping.values()];
      const clientCount = entries.filter(entry => entry.owner === client).length;
      if (entries.length < MAX_ENTRIES && clientCount < MAX_CLIENT_ENTRIES) return "ok";
      const remaining = wallDeadline - Date.now();
      if (remaining <= 0 || at >= body.expiresAt) return "busy";
      const clientFull = clientCount >= MAX_CLIENT_ENTRIES;
      const inScope = (entry: Session) => !clientFull || entry.owner === client;
      const victim = evicted ? undefined : this.pickRetainedVictim(client, clientFull);
      if (victim) {
        evicted = true;
        await this.evictRetained(victim, wallDeadline, body.expiresAt);
      } else {
        const closingNow = [...this.entries.values()].some(entry => inScope(entry) && entry.closing && entry.retainUntil === undefined) ||
          [...this.reaping.values()].some(entry => inScope(entry));
        if (!closingNow) return "busy";
        await this.waitForSlotChange(remaining);
      }
      if (this.stopping) return "drop";
      if (!this.supervisorReady || !this.supervisor) return "unavailable";
      const latest = this.policy();
      if (!this.activeClient(client) || this.opts.now() >= body.expiresAt ||
          !latest || latest.effective === "disabled" || latest.vetoes.get(body.project)?.has(client) ||
          latest.machineFence !== policy.machineFence ||
          (latest.vetoFences.get(body.project)?.get(client) ?? 0) !== (policy.vetoFences.get(body.project)?.get(client) ?? 0)) {
        return "denied";
      }
    }
  }

  private drop(session: Session, batch?: Map<string, Set<string>>, preserveFrames = false): void {
    const { terminal } = session.binding;
    if (!this.current(session)) return;
    this.entries.delete(terminal);
    if (!preserveFrames) this.cancelFrames(session, batch);
    delete session.attachment;
    const supervisor = this.supervisor;
    if (!supervisor) {
      this.notifySlotChange();
      this.scheduleIdleShutdown();
      return;
    }
    this.reaping.set(terminal, session);
    void supervisor.discard(terminal).then(result => {
      if (result.kind === "stale" && this.reaping.get(terminal) === session) {
        this.reaping.delete(terminal);
        this.notifySlotChange();
        this.scheduleIdleShutdown();
      }
    });
  }

  private expire(session: Session, now: number): void {
    if (session.retainUntil !== undefined) {
      if (now >= session.retainUntil) this.drop(session);
      return;
    }
    if (session.closing || session.opening) return;
    const expired = now >= session.created + LIFETIME_MS ||
      (session.detachedAt !== undefined && now >= session.detachedAt + DETACH_MS);
    const idle = now >= session.lastInput + IDLE_MS;
    if (expired || idle) {
      session.closing = true;
      this.supervisor?.send({ kind: "close", terminal: session.binding.terminal, reason: expired ? "expired" : "idle" });
    }
  }

  private prune(now: number): void {
    for (const [id, expires] of this.openIds) if (now >= expires) this.openIds.delete(id);
    for (const [id, expires] of this.reservations) if (now >= expires) this.reservations.delete(id);
    for (const [client, rate] of this.ingress) if (now >= rate.at + TERMINAL_FRAME_MS) this.ingress.delete(client);
  }

  private startTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 16);
    this.timer.unref();
  }

  private tick(): void {
    if (!this.entries.size) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.scheduleIdleShutdown();
      return;
    }
    const now = this.opts.now();
    for (const session of this.entries.values()) {
      this.expire(session, now);
      const attachment = session.attachment;
      if (!this.current(session) || !attachment?.ready) continue;
      for (const [id, expiry] of attachment.sent) if (now >= expiry) attachment.sent.delete(id);
      if (session.attaching || !attachment.dirty || attachment.reading || attachment.exitSent || attachment.frames.budget(now) < 1) continue;
      if (this.sessionError(session, this.policy())) {
        this.drop(session);
        continue;
      }
      void this.deliver(session, attachment, now);
    }
  }

  private async deliver(session: Session, attachment: Attachment, now: number): Promise<void> {
    attachment.reading = true;
    attachment.dirty = false;
    const binding = session.binding;
    const result = await this.supervisor!.request({
      kind: "read", terminal: binding.terminal, attachment: attachment.id, after: attachment.cursor,
      bytes: attachment.bytes.budget(now),
    });
    const authorized = this.stillAuthorized(session);
    attachment.reading = false;
    if (!authorized || !this.current(session) || session.attachment !== attachment || session.attaching) return;
    if (result.kind !== "range") { this.detach(session); return; }
    const at = this.opts.now();
    const header = { ...binding, attachment: attachment.id, expiresAt: at + TERMINAL_FRAME_MS };
    let frame: TerminalReply;
    if (attachment.cursor < result.start) {
      frame = { ...header, op: "terminal_output", gapFrom: attachment.cursor, gapTo: result.start };
      attachment.cursor = result.start;
    } else if (result.data?.length) {
      frame = { ...header, op: "terminal_output", offset: attachment.cursor, data: b64u(result.data) };
      attachment.cursor += result.data.length;
      attachment.bytes.take(result.data.length, at);
    } else if (result.exit && attachment.cursor === result.end) {
      frame = { ...header, op: "terminal_exit", end: result.end, ...result.exit };
    } else {
      attachment.dirty ||= attachment.cursor < result.end;
      return;
    }
    const id = this.send(session.owner, frame);
    if (!id) { this.detach(session); return; }
    attachment.frames.take(1, at);
    attachment.sent.set(id, frame.expiresAt);
    attachment.exitSent = frame.op === "terminal_exit";
    if (frame.op === "terminal_exit" && session.closing) {
      session.retainUntil = Math.min(session.retainUntil ?? (at + CLOSE_RETAIN_MS), at + CLOSE_RETAIN_MS);
    }
    attachment.dirty ||= attachment.cursor < result.end || (result.exit !== undefined && frame.op !== "terminal_exit");
  }

  private reject(client: string, replyTo: string, body: TerminalOpen, error: TerminalError, route?: DirectIngress): void {
    const { thread, machine, project, epoch, terminal, instance } = body;
    this.send(client, {
      op: "terminal_output", thread, machine, project, epoch, terminal, instance, replyTo, error,
      expiresAt: this.opts.now() + TERMINAL_FRAME_MS,
    }, route);
  }

  private send(client: string, body: TerminalReply, route?: DirectIngress): string | undefined {
    const { identity } = this.opts;
    try {
      const id = terminalEnvelopeId();
      const text = buildTerminalMessage(identity.list, identity.machine, client, body, id);
      if (route ? route.send(text, body.expiresAt) : this.opts.send(text, client, body.expiresAt)) return id;
    } catch {
      // Delivery failure only affects the live attachment.
    }
  }
}
