import { b64u, genesisHash, openRecord, ProtocolError, type RecordBody } from "@bosun/protocol";
import { realpathSync } from "node:fs"; // Bun has no synchronous canonical path lookup.
import type { IdentityProvider } from "../identity.ts";
import type { ProjectRegistry } from "../projects.ts";
import type { DaemonStore, ReadScope } from "../store.ts";
import type { TaskRefGrants } from "./task-grants.ts";

export class ReadAccess {
  constructor(
    private readonly store: DaemonStore,
    private readonly identity: IdentityProvider,
    private readonly projects: ProjectRegistry,
    private readonly taskGrants: TaskRefGrants,
    private readonly now: () => number,
    private readonly workspaceRoot = (_thread: string, path: string, signedPath: string | undefined): string | undefined =>
      path === signedPath ? path : undefined,
  ) {}

  private verifiedRecord(thread: string, epoch: number, seq: number): RecordBody | null {
    const envelope = this.store.envelopeAt(thread, epoch, seq);
    if (!envelope || envelope.epoch !== epoch || envelope.seq !== seq) return null;
    const { identity } = this;
    try {
      const record = openRecord(envelope, {
        thread,
        writer: identity.list.writer(identity.machine.device),
        threadKeys: (key, recordEpoch) => identity.keyForRecord(thread, key, recordEpoch),
      });
      return record.supported ? record.body : null;
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      return null;
    }
  }

  ownsThread(thread: string): boolean {
    return this.store.thread(thread) !== null && this.genesis(thread) !== null;
  }

  ownsCaptureThread(thread: string): boolean {
    const header = this.genesis(thread);
    return this.store.thread(thread) !== null && !!header && !this.store.isScratchThread(thread) && !Object.hasOwn(header.data, "importedFrom");
  }

  /** Locate an exact version for local capture, using the sealed log rather than the projection body. */
  ownedRecord(thread: string, epoch: number, seq: number): RecordBody | null {
    return this.ownsThread(thread) ? this.verifiedRecord(thread, epoch, seq) : null;
  }

  private genesis(thread: string): RecordBody | null {
    if (this.store.deletionFenced(thread)) return null;
    if (this.store.envelopeAt(thread, 0, 1)?.prev !== b64u(genesisHash())) return null;
    const record = this.verifiedRecord(thread, 0, 1);
    return record?.kind === "thread" && record.data.machine === this.identity.machine.device &&
      !Object.hasOwn(record.data, "importedFrom") ? record : null;
  }

  ownedProject(thread: string): { id: string; path?: string } | undefined {
    const binding = this.genesis(thread)?.data.project;
    if (!binding || typeof binding !== "object" || !("id" in binding) || typeof binding.id !== "string") return;
    const signedPath = "path" in binding ? binding.path : undefined;
    if (signedPath !== undefined && typeof signedPath !== "string") return;
    return { id: binding.id, ...(signedPath !== undefined && { path: signedPath }) };
  }

  registeredRoot(thread: string): string | undefined {
    const binding = this.ownedProject(thread);
    if (!binding) return;
    const registration = this.projects.resolve(binding.id);
    if (registration) return this.workspaceRoot(thread, registration.path, binding.path);
    return undefined;
  }

  refRecords(ref: string, sender?: string): { thread: string; epoch: number; record: RecordBody }[] {
    return this.store.recordsForItem(ref, "ref").flatMap(({ thread, epoch, seq }) => {
      if (this.store.isScratchThread(thread) || !this.ownsThread(thread) || (sender && !this.allows(sender, { kind: "ref", thread, ref, epoch }))) return [];
      const record = this.verifiedRecord(thread, epoch, seq);
      return record?.kind === "ref" && record.item === ref ? [{ thread, epoch, record }] : [];
    });
  }

  allows(sender: string, scope: ReadScope): boolean {
    try {
      this.identity.list.requireOpen();
      const device = this.identity.list.requireActive(sender);
      if (this.store.isScratchThread(scope.thread) || !this.ownsThread(scope.thread)) return false;
      if (scope.kind === "pr_checkout" || scope.kind === "handoff") return false; // Checked by the daemon.
      if (scope.kind !== "ref") {
        return device.role === "client" && this.identity.threadKeyEpoch(scope.thread) === scope.epoch &&
          this.registeredRoot(scope.thread) === scope.root && (scope.kind === "file" || realpathSync(scope.root) === scope.root);
      }
      // The verified record's own key/epoch is used even after the writer rotates.
      return device.role === "client" || this.taskGrants.allows(sender, scope.thread, scope.ref, this.now());
    } catch {
      return false;
    }
  }
}
