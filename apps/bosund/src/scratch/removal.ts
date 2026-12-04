import { b64u, fromB64u, MAX_SCRATCH_BYTES, MAX_SCRATCH_REMOVAL_TTL, ProtocolError, resultReason,
  type CommandEnvelope, type ScratchDirectory } from "@bosun/protocol";
import { CommandError } from "../commands.ts";
import type { CommandDisposition, CommandProgress, DaemonStore, ScratchRemoval, ThreadInfo } from "../store.ts";
import type { ScratchPin } from "./files.ts";

const MAX_LIST_ENTRIES = 100_000;

export interface ScratchRemovalFilesystem {
  managementAvailable(): boolean;
  measure(thread: string, token: Uint8Array, pin: ScratchPin, maxEntries: number): { bytes: number | null; entries: number };
  removalPosition(thread: string, token: Uint8Array, pin: ScratchPin, nonce: string): "original" | "detached" | "absent" | "unsafe";
  detach(thread: string, token: Uint8Array, pin: ScratchPin, nonce: string, authorized: () => boolean): Promise<boolean>;
  purge(thread: string, token: Uint8Array, pin: ScratchPin, nonce: string, authorized: () => boolean): Promise<boolean>;
}

export type ScratchRemovalHost = {
  store: DaemonStore;
  files: ScratchRemovalFilesystem | undefined;
  device: string;
  now(): number;
  owns(thread: string): boolean;
  busy(thread: string): boolean;
  closeIdle(thread: string): Promise<void> | undefined;
};

export class ScratchDirectoryManagement {
  private readonly active = new Map<string, CommandEnvelope>();
  readonly supported: boolean;

  constructor(private readonly host: ScratchRemovalHost) {
    this.supported = host.files?.managementAvailable() === true;
  }

  available(): boolean {
    return this.supported && this.host.files?.managementAvailable() === true;
  }

  running(thread: string, request: CommandEnvelope): boolean {
    const current = this.active.get(thread);
    return current?.id === request.id && current.from === request.from;
  }

  list(): ScratchDirectory[] {
    const { store, files } = this.host;
    if (!files) throw new CommandError("unsupported_op");
    let remaining = MAX_LIST_ENTRIES;
    return store.scratchThreads().flatMap(info => {
      if (!this.host.owns(info.thread)) return [];
      const scratch = info.scratch;
      const removing = store.scratchRemoval(info.thread) !== undefined;
      const state = removing ? "removing" : this.host.busy(info.thread) ? "busy" : "idle";
      let bytes: number | null = null;
      if (!removing && scratch?.pin && remaining > 0) {
        try {
          const measured = files.measure(info.thread, fromB64u(scratch.token), scratch.pin, remaining);
          if (!Number.isSafeInteger(measured.entries) || measured.entries < 0 || measured.entries > remaining) {
            remaining = 0;
          } else {
            remaining -= measured.entries;
            if (measured.bytes !== null && Number.isSafeInteger(measured.bytes) &&
                measured.bytes >= 0 && measured.bytes <= MAX_SCRATCH_BYTES) bytes = measured.bytes;
          }
        } catch {
          // The inspector may have used the remaining entries before reporting an error.
          remaining = 0;
        }
      }
      return [{ thread: info.thread, bytes, state }];
    });
  }

  private target(thread: string): ThreadInfo {
    const { store } = this.host;
    const writer = store.envelopeAt(thread, 0, 1)?.author ?? store.lastEnvelope(thread)?.author;
    if (writer && writer !== this.host.device) throw new CommandError("not_target");
    if (store.preparedThread(thread)?.scratch) throw new CommandError("busy");
    const info = store.thread(thread);
    if (!info?.scratch || info.project !== null) throw new CommandError("unknown_thread");
    if (!this.host.owns(thread)) throw new CommandError("not_target");
    return info;
  }

  async remove(thread: string, expiresAt: number, request: CommandEnvelope,
    reauthorize: () => void, persist: (progress: CommandProgress) => void): Promise<CommandDisposition> {
    const { store, files } = this.host;
    const requireAuthority = () => {
      reauthorize();
      if (expiresAt <= this.host.now()) throw new CommandError("expired");
    };
    requireAuthority();
    if (expiresAt - this.host.now() > MAX_SCRATCH_REMOVAL_TTL) throw new CommandError("invalid");
    const info = this.target(thread);
    const previous = store.scratchRemoval(thread);
    const applied = { outcome: "accepted", disposition: "applied", thread } as const;
    if (previous?.phase === "removed") return applied;
    if (!files) throw new CommandError("unavailable");
    if (this.active.has(thread) || this.host.busy(thread)) throw new CommandError("busy");
    const scratch = info.scratch!;
    if (!scratch.pin || scratch.pin.path !== info.cwd) throw new CommandError("unavailable");
    if (previous && (previous.token !== scratch.token || !Bun.deepEquals(previous.pin, scratch.pin))) {
      throw new CommandError("unavailable");
    }
    let intent: Extract<ScratchRemoval, { phase: "prepared" | "detached" }> = {
      phase: previous?.phase ?? "prepared", nonce: previous?.nonce ?? b64u(crypto.getRandomValues(new Uint8Array(16))),
      token: scratch.token, pin: scratch.pin, expiresAt, request,
    };
    const token = fromB64u(intent.token);
    const position = () => files.removalPosition(thread, token, intent.pin, intent.nonce);
    const before = position();
    if (before === "unsafe" || (!previous && before !== "original") ||
        (intent.phase === "prepared" && before === "absent") || (intent.phase === "detached" && before === "original")) {
      throw new CommandError("unavailable");
    }
    store.durable(() => {
      store.setScratchRemoval(thread, intent);
      persist({ kind: "scratch_remove" });
    });
    this.active.set(thread, request);
    let mayHaveDetached = before === "detached" || intent.phase === "detached";
    let nativeAttempted = false;
    const check = () => {
      requireAuthority();
      if (!this.host.owns(thread)) throw new CommandError("not_target");
      if (this.host.busy(thread)) throw new CommandError("busy");
    };
    const authorized = () => {
      try { check(); return true; }
      catch { return false; }
    };
    try {
      check();
      await this.host.closeIdle(thread);
      check();
      if (intent.phase === "prepared") {
        nativeAttempted = true;
        const detached = await files.detach(thread, token, intent.pin, intent.nonce, authorized);
        if (!detached) {
          check();
          throw new CommandError("unavailable");
        }
        mayHaveDetached = true;
        intent = { ...intent, phase: "detached" };
        store.durable(() => store.setScratchRemoval(thread, intent));
      }
      check();
      const purged = await files.purge(thread, token, intent.pin, intent.nonce, authorized);
      if (!purged) throw new CommandError("unavailable");
      check();
      store.durable(() => {
        store.setScratchRemoval(thread, { phase: "removed" });
        persist({ kind: "final", result: applied });
      });
      return applied;
    } catch (error) {
      if (nativeAttempted && !mayHaveDetached) {
        try { mayHaveDetached = position() !== "original"; }
        catch { mayHaveDetached = true; }
      }
      const result: CommandDisposition = mayHaveDetached
        ? { outcome: "indeterminate", reason: "delivery_unknown", thread }
        : { outcome: "rejected", reason: error instanceof ProtocolError || error instanceof CommandError
          ? resultReason(error.code) : "unavailable", thread };
      store.durable(() => {
        if (!mayHaveDetached) store.setScratchRemoval(thread, previous);
        persist({ kind: "final", result });
      });
      return result;
    } finally {
      this.active.delete(thread);
    }
  }
}
