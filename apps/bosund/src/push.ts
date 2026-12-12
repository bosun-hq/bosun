// Machine-side publisher. Only fixed selectors and signed ciphertext reach the relay.
import {
  canonicalBytes, chacha20poly1305Seal, ed25519Sign, hkdfSha256, sha256, x25519PublicKey, x25519SharedSecret,
} from "@bosun/crypto";
import {
  activityRowContext, activityRowSigningBytes, activityTarget, MAX_ACTIVITY_ROW_BYTES, MAX_PUSH_TARGETS,
  PUSH_ROW_LEASE_MS, verifyActivityKey, type ActivityTarget, type PushKind,
} from "@bosun/identity";
import { b64u, openRecord, parseLimitRecord, parseRunProgress, type RecordEnvelope } from "@bosun/protocol";
import type { IdentityProvider } from "./identity.ts";
import type { RelayMessage } from "./relay-client.ts";
import type { DaemonStore } from "./store.ts";
import { limitPushGroup } from "./thread-limit.ts";
import { cutUtf8 } from "./writer.ts";

const REFRESH_MS = 120_000;
const QUIET_MS = 300;
const HEADER_BYTES = 32 + 12 + 16 + 64;
type ActivityStatus = "running" | "waiting" | "approval";
type ActivityRow = [status: ActivityStatus, thread: string, title: string];
type PushWriter = Pick<IdentityProvider, "account" | "machine" | "list" | "canWriteThread" | "keyForRecord">;
type Projection = { running: number; waiting: number; approvals: number; rows: ActivityRow[] };
const importance = { approval: 0, waiting: 1, running: 2 };

export function sealActivityProjection(identity: Pick<PushWriter, "account" | "machine">, target: ActivityTarget, at: number, state: Projection): string {
  const { account, machine } = identity;
  const context = activityRowContext(account, target.device, target.key);
  let rows = state.rows.slice(0, 8);
  const body = () => canonicalBytes([machine.device, at, at + PUSH_ROW_LEASE_MS, state.running, state.waiting, state.approvals, rows]);
  let plaintext = body();
  while (plaintext.length + HEADER_BYTES > MAX_ACTIVITY_ROW_BYTES && rows.length) {
    plaintext.fill(0);
    rows = rows.slice(0, -1);
    plaintext = body();
  }
  const ephemeral = crypto.getRandomValues(new Uint8Array(32));
  let shared: Uint8Array | undefined;
  let key: Uint8Array | undefined;
  try {
    shared = x25519SharedSecret(ephemeral, Buffer.from(target.key, "base64url"));
    key = hkdfSha256(shared, new Uint8Array(), context, 32);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const bytes = Buffer.concat([x25519PublicKey(ephemeral), nonce, chacha20poly1305Seal(key, nonce, plaintext, context)]);
    const signature = ed25519Sign(machine.sign.seed, activityRowSigningBytes(context, bytes));
    return b64u(Buffer.concat([bytes, signature]));
  } finally {
    plaintext.fill(0);
    ephemeral.fill(0);
    shared?.fill(0);
    key?.fill(0);
  }
}

export class MachinePush {
  private targets: ActivityTarget[] = [];
  private readonly confirmedThreads = new Map<string, ActivityRow>();
  private readonly sent = new Map<string, { key: string; at: number; projection: string; session: number }>();
  private readonly resumeNotices = new Map<string, number>();
  private ready = false;
  private session = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private refresh: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly identity: PushWriter,
    private readonly store: DaemonStore,
    private readonly now: () => number,
    private readonly send: (message: RelayMessage) => boolean,
    private readonly enabled: (thread: string) => boolean = () => true,
  ) {}

  connect() {
    this.ready = true;
    this.session++;
    this.requestTargets();
    this.refresh = setInterval(() => {
      this.requestTargets();
      this.publish();
      this.flushResumeNotices();
    }, REFRESH_MS);
    this.refresh.unref();
  }

  disconnect() {
    this.ready = false;
    this.targets = [];
    clearTimeout(this.timer);
    clearInterval(this.refresh);
    this.timer = undefined;
    this.refresh = undefined;
  }

  receive(message: RelayMessage): boolean {
    if (message.t === "push_targets_changed") {
      if (this.ready) this.requestTargets();
      return true;
    }
    if (message.t !== "push_targets_result") return false;
    if (!this.ready || !Array.isArray(message.targets) || message.targets.length > MAX_PUSH_TARGETS) return true;
    const unique = new Map<string, ActivityTarget>();
    for (const value of message.targets) {
      const target = activityTarget(value);
      if (target && verifyActivityKey(this.identity.list, target.device, target, this.now())) unique.set(target.device, target);
    }
    this.targets = [...unique.values()];
    for (const device of this.sent.keys()) if (!unique.has(device)) this.sent.delete(device);
    this.publish();
    return true;
  }

  threadRemoved(thread: string): void {
    this.confirmedThreads.delete(thread);
    this.publish();
  }

  appended(envelope: RecordEnvelope) {
    if (!this.ready || this.identity.list.frozen) return;
    const { thread, author } = envelope;
    if (!this.enabled(thread)) return;
    if (this.confirmedThreads.has(thread) && this.caughtUp(thread)) this.schedule();
    try {
      const opened = openRecord(envelope, {
        thread, writer: this.identity.list.writer(author),
        threadKeys: (key, epoch) => this.identity.keyForRecord(thread, key, epoch),
      });
      if (!opened.supported) return;
      const { body } = opened;
      if (body.kind === "run_progress") {
        const progress = parseRunProgress(body);
        if (progress?.type !== "turn") return;
        const approval = body.status === "waiting" && progress.waitingFor === "approval";
        if (approval || body.status === "waiting") this.notify(approval ? "approval" : "task",
          [thread, body.item, body.status, progress.waitingFor ?? null, envelope.epoch, envelope.seq]);
        this.schedule();
      } else if (body.kind === "run" || body.kind === "limit") {
        this.schedule();
        this.flushResumeNotices();
      } else if (body.kind === "notice" || body.kind === "error") {
        const kind = body.data.code === "usage_limited" ? "usage_limited"
          : body.data.code === "limit_resumed" ? "usage_resumed"
          : body.data.code === "limit_resume_stopped" ? "usage_stopped" : undefined;
        const group = typeof body.data.pushGroup === "string" ? body.data.pushGroup : undefined;
        if (kind === "usage_resumed" && group) {
          if (this.resumeNotices.size < 128) this.resumeNotices.set(group, this.now());
          this.flushResumeNotices();
        } else if (kind) this.notify(kind, group ?? [thread, body.item]);
      }
    } catch {
      // A missing or retired writer key cannot produce a notification.
    }
  }

  private requestTargets() {
    this.send({ v: 0, t: "push_targets" });
  }

  private notify(kind: PushKind, event: unknown) {
    const { account, machine } = this.identity;
    const id = b64u(sha256(canonicalBytes(["bosun.push.notify.v0", account, machine.device, kind, event])));
    return this.send({ v: 0, t: "push_notify", kind, id });
  }

  private flushResumeNotices() {
    if (!this.ready || !this.resumeNotices.size) return;
    const waiting = new Set<string>();
    const limited = this.store.log.db.query<{ body: string }, []>(
      "SELECT body FROM items WHERE kind = 'limit' AND status = 'waiting'").all();
    for (const { body } of limited) {
      const { data } = parseLimitRecord(JSON.parse(body));
      if (data.autoResume) waiting.add(limitPushGroup(data));
    }
    const now = this.now();
    for (const [group, queued] of this.resumeNotices) {
      if (queued + 86_400_000 <= now ||
          (!waiting.has(group) && this.notify("usage_resumed", group))) this.resumeNotices.delete(group);
    }
  }

  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.publish();
    }, QUIET_MS);
    this.timer.unref();
  }

  private caughtUp(thread: string): boolean {
    const latest = this.store.lastEnvelope(thread);
    if (!latest) return true;
    const uplink = this.store.uplink(thread);
    return uplink.epoch === latest.epoch && uplink.seq === latest.seq;
  }

  private projection(): Projection & { withheld: boolean } {
    const records = this.store.log.db.query<{ thread: string; body: string }, []>(`SELECT thread, body FROM items
      WHERE kind = 'run_progress' AND status IN ('running', 'waiting')`).all();
    const byThread = new Map<string, ActivityRow>();
    for (const { thread, body: raw } of records) {
      if (!this.enabled(thread)) continue;
      const uplink = this.store.uplink(thread);
      if (!this.identity.canWriteThread(thread) || uplink.blocked || uplink.diverged || !this.caughtUp(thread)) continue;
      const body = JSON.parse(raw);
      const progress = parseRunProgress(body);
      if (progress?.type !== "turn") continue;
      const run = this.store.item(thread, body.run);
      if (run?.kind !== "run" || (run.status !== "running" && run.status !== "waiting")) continue;
      const header = this.store.item(thread, "itm_thread");
      if (header?.data.parent !== undefined) continue;
      const status = body.status === "running" ? "running" : progress.waitingFor === "approval" ? "approval" : "waiting";
      const old = byThread.get(thread);
      if (old && importance[old[0]] <= importance[status]) continue;
      const title = typeof header?.data.title === "string"
        ? cutUtf8(header.data.title.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ""), 80) : "Thread";
      byThread.set(thread, [status, thread, title || "Thread"]);
    }
    // While newer commits are pending, retain the last confirmed projection rather than
    // treating the missing thread as ended. Its final committed append triggers a refresh.
    for (const thread of this.confirmedThreads.keys()) {
      if (!this.enabled(thread) || !this.identity.canWriteThread(thread) || this.caughtUp(thread)) this.confirmedThreads.delete(thread);
    }
    for (const [thread, row] of byThread) this.confirmedThreads.set(thread, row);
    let withheld = false;
    const rows: ActivityRow[] = [];
    for (const [thread, row] of this.confirmedThreads) {
      const uplink = this.store.uplink(thread);
      if (uplink.blocked || uplink.diverged) withheld = true;
      else rows.push(row);
    }
    rows.sort((left, right) => importance[left[0]] - importance[right[0]] || left[1].localeCompare(right[1]));
    const running = rows.filter(row => row[0] === "running").length;
    const approvals = rows.filter(row => row[0] === "approval").length;
    return { rows, running, waiting: rows.length - running, approvals, withheld };
  }

  private publish() {
    if (!this.ready || this.identity.list.frozen || !this.targets.length) return;
    const now = this.now();
    const projection = this.projection();
    const signature = JSON.stringify(projection);
    const active = projection.running + projection.waiting > 0;
    if (!active && projection.withheld) return; // Leave the last confirmed row to expire.
    for (const target of this.targets) {
      if (!verifyActivityKey(this.identity.list, target.device, target, now)) continue;
      const old = this.sent.get(target.device);
      if (!old && !active) continue;
      if (old && (now < old.at || (old.session === this.session && old.key === target.key &&
          old.projection === signature && (!active || now - old.at < REFRESH_MS)))) continue;
      const at = now === old?.at ? now + 1 : now;
      const sealed = sealActivityProjection(this.identity, target, at, projection);
      if (this.send({ v: 0, t: "push_activity", to: target.device, key: target.key,
        active, alert: projection.waiting > 0, at, sealed })) {
        this.sent.set(target.device, { key: target.key, at, projection: signature, session: this.session });
      }
    }
  }
}
