import { isDeviceId, isProjectId, newThread, threadIdOf } from "@bosun/identity";
import { fromB64u, ProtocolError, type RecordBody } from "@bosun/protocol";
import type { ChatSettingsBridge } from "../data/chatSettings";
import { resolveImportedResume, type ContinueMethod, type ContinueResult } from "../data/t3";
import type { CommandResult } from "./result";

export const CONTINUE_IMPORT = "thread_continue_import";
const THREAD_ID = /^thr_[a-z2-7]{26}$/;
const NONCE = /^[A-Za-z0-9_-]{22}$/;

export type ImportContinuationIntent = {
  thread: string;
  nonce: string;
  sourceThread: string;
  project: string;
  method: ContinueMethod;
};

type ImportScope = { header: RecordBody; machine: string; project: string | null };

export function readImportContinuation(value: unknown, account: string, writer: string): ImportContinuationIntent {
  const invalid = () => new ProtocolError("invalid", "Invalid import continuation intent");
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 5) throw invalid();
  const { thread, nonce, sourceThread, project, method } = value as Record<string, unknown>;
  if (!isDeviceId(writer) || typeof sourceThread !== "string" || !THREAD_ID.test(sourceThread) ||
      typeof nonce !== "string" || !NONCE.test(nonce) || fromB64u(nonce).length !== 16 ||
      thread !== threadIdOf({ account, writer, nonce }) || thread === sourceThread ||
      !isProjectId(project) || (method !== "native" && method !== "context")) throw invalid();
  return { thread, nonce, sourceThread, project, method };
}

const destinationRejections = new Set([
  "bad_thread_id", "invalid", "not_target", "runtime_unavailable", "thread_exists",
  "unavailable", "unknown_project", "unknown_thread",
]);

/** Retain the command intent across lost replies and client restarts. The next submission has a fresh envelope id. */
export class ImportContinuation {
  private readonly pending = new Map<string, Promise<ContinueResult>>();

  constructor(
    private readonly storage: ChatSettingsBridge,
    private readonly identity: { account: string; deviceId: string },
    private readonly current: (source: string) => ImportScope | undefined,
    private readonly registered: (writer: string, project: string) => boolean,
    private readonly request: (writer: string, intent: ImportContinuationIntent) => Promise<CommandResult>,
  ) {}

  continue(source: string, method: ContinueMethod): Promise<ContinueResult> {
    if (!THREAD_ID.test(source) || (method !== "native" && method !== "context")) {
      return Promise.resolve({ ok: false, reason: "unsupported" });
    }
    const key = `commands.import-continuation.v1.${this.identity.deviceId}.${source}.${method}`;
    const pending = this.pending.get(key);
    if (pending) return pending;
    const operation = this.run(key, source, method).finally(() => this.pending.delete(key));
    this.pending.set(key, operation);
    return operation;
  }

  private async run(key: string, source: string, method: ContinueMethod): Promise<ContinueResult> {
    const { account } = this.identity;
    const saved = await this.storage.getSetting(account, key);
    const scope = this.current(source);
    if (!scope) return { ok: false, reason: "offline" };
    if (method === "native") {
      const binding = resolveImportedResume(scope.header);
      if ("reason" in binding) return { ok: false, reason: binding.reason };
    }
    let intent: ImportContinuationIntent;
    if (saved == null) {
      if (!scope.project || !this.registered(scope.machine, scope.project)) return { ok: false, reason: "session-unavailable" };
      const { thread, nonce } = newThread(account, scope.machine);
      intent = { thread, nonce, sourceThread: source, project: scope.project, method };
      await this.storage.setSetting(account, key, intent);
      const current = this.current(source);
      if (current?.machine !== scope.machine || current.project !== intent.project ||
          !this.registered(scope.machine, intent.project)) {
        await this.storage.setSetting(account, key, null);
        return { ok: false, reason: current ? "session-unavailable" : "offline" };
      }
    } else {
      intent = readImportContinuation(saved, account, scope.machine);
      if (intent.sourceThread !== source || intent.method !== method) throw new ProtocolError("invalid", "Misplaced continuation intent");
    }

    const result = await this.request(scope.machine, intent);
    if (result.outcome === "accepted") {
      await this.storage.setSetting(account, key, null).catch(() => {});
      return { ok: true, threadId: intent.thread };
    }
    // Admission failures may belong to a retry of an already committed destination.
    if (result.thread === intent.thread && destinationRejections.has(result.reason)) {
      await this.storage.setSetting(account, key, null).catch(() => {});
      if (result.reason === "unavailable" || result.reason === "unknown_project") return { ok: false, reason: "session-unavailable" };
      if (result.reason === "runtime_unavailable") return { ok: false, reason: "offline" };
      return { ok: false, reason: "failed" };
    }
    throw new ProtocolError(result.reason, "Could not confirm the continuation outcome");
  }
}
