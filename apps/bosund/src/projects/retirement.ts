import { join, normalize } from "node:path";
import { commandDigest, parseProjectRemove, projectRemoveDeadline, ProtocolError, resultReason,
  type CommandEnvelope, type ProjectRemoveCommand, type ProjectRemoveDisposition } from "@bosun/protocol";
import type { BosunPaths } from "../config.ts";
import { slotLock, wipePending } from "../enrollment.ts";
import type { IdentityProvider, OpenedCommand } from "../identity.ts";
import type { DaemonStore } from "../store.ts";
import { clearTerminalProjectAccess } from "../terminal/policy.ts";
import type { FileProjectRegistry, ProjectRecord } from "./registry.ts";
import type { Retirement } from "./retirement-state.ts";

const RETIRED_REASON = {
  runtime: "project_removed",
  import: "project_removed",
  terminal: "project_removed",
  file: "not_found",
  liveReference: "not_found",
  preview: "not_found",
  workspace: "unavailable",
  child: "unknown_project",
} as const;

type Use = keyof typeof RETIRED_REASON;
type Refusal = Extract<ProjectRemoveDisposition, { outcome: "rejected" }>;
const unknown = { outcome: "indeterminate", reason: "delivery_unknown" } as const;

interface RetirementHost {
  paths: BosunPaths;
  registry: FileProjectRegistry;
  identity: IdentityProvider;
  store: DaemonStore;
  now(): number;
  /** Requires the active writer enrollment and a ready daemon session. */
  requireWriter(): void;
  /** Durable queue, runtime, child, terminal and workspace activity in addition to in-memory reservations. */
  busy(project: string): boolean;
  /** Reset cached terminal authorization for this project, synchronously and idempotently. */
  invalidateTerminal(project: string): void;
}

function applied(project: string, result: "removed" | "unknown" | "absent"): ProjectRemoveDisposition {
  if (result === "unknown") return unknown;
  if (result === "removed") return { outcome: "accepted", disposition: "applied", project, removed: true, already: false };
  return { outcome: "accepted", disposition: "applied", project, removed: false, already: true };
}

function reject(code: string): never {
  throw new ProtocolError(code, "Project retirement refused");
}

/** Match only registry metadata. Retirement continues to work when the checkout is gone. */
function exactProject(projects: ProjectRecord[], id: string): ProjectRecord | undefined {
  const matches = projects.filter(project => project.id === id);
  if (matches.length > 1) reject("unavailable");
  return matches[0];
}

/**
 * One coordinator per enrolled writer. The mailbox may enable this only once all daemon entry
 * points reserve the project or contribute durable ownership to host.busy().
 */
export class ProjectRetirement {
  private readonly leases = new Map<string, number>();

  constructor(private readonly host: RetirementHost) {}

  check(project: string, use: Use, allowUnregistered = false): void {
    const { projects, retirement } = this.host.registry.retirementSnapshot();
    const entry = retirement.entries.find(row => row.project === project);
    if (entry?.phase === "prepared") reject(use === "runtime" || use === "import" || use === "terminal" ? "busy" : "unavailable");
    if (entry || retirement.reserved.includes(project)) reject(RETIRED_REASON[use]);
    if (!exactProject(projects, project) && !allowUnregistered) {
      reject(use === "runtime" || use === "import" || use === "terminal" ? "unknown_project" : RETIRED_REASON[use]);
    }
  }

  reserve(project: string, use: Use): Disposable {
    this.check(project, use);
    this.leases.set(project, (this.leases.get(project) ?? 0) + 1);
    let released = false;
    return { [Symbol.dispose]: () => {
      if (released) return;
      released = true;
      const left = this.leases.get(project)! - 1;
      if (left) this.leases.set(project, left);
      else this.leases.delete(project);
    } };
  }

  available(project: string, use: Use): boolean {
    try {
      this.check(project, use);
      return true;
    } catch {
      return false;
    }
  }

  /** An unresolved intent reserves its command id across all mailbox operations, even after ledger pruning. */
  commandDigestFor(sender: string, id: string): string | undefined {
    return this.host.registry.retirementSnapshot().retirement.entries.find(entry =>
      this.owns(entry) && entry.request.from === sender && entry.request.id === id)?.digest;
  }

  /** Called after normal §5.1 envelope authentication. Undefined means a conflicting digest was dropped. */
  apply(opened: OpenedCommand): ProjectRemoveDisposition | undefined {
    const { request, digest, operation } = this.bind(opened);
    const { identity, registry } = this.host;
    let effectMayExist = false;
    let earlier: Retirement | ProjectRemoveDisposition;
    try {
      earlier = registry.changeRetirements<Retirement | ProjectRemoveDisposition>((projects, state) => {
        const match = state.entries.find(entry => this.owns(entry) && entry.request.from === request.from && entry.request.id === request.id);
        if (match) {
          effectMayExist = true;
          if (match.digest === digest) registry.syncRetirementReceipt();
          return { changed: false, result: match };
        }
        const command = parseProjectRemove(operation);
        this.requireAuthority(opened, command);
        if (state.entries.some(entry => entry.project === command.project && entry.phase !== "cleaned")) reject("busy");
        const project = exactProject(projects, command.project);
        if (!project) return { changed: false, result: applied(command.project, "absent") };
        this.requireIdle(project, projects);
        const intent = { phase: "prepared" as const, account: identity.account, project: project.id, path: project.path,
          addedAt: project.addedAt, ...(project.source === "picked" && { picked: true as const }), request, digest };
        state.entries.push(intent);
        effectMayExist = true;
        return { changed: true, result: intent };
      });
    } catch (error) {
      // The replacement may have reached disk. Let recovery inspect the journal.
      if (effectMayExist) return unknown;
      throw error;
    }
    if ("outcome" in earlier) return earlier;
    if (earlier.digest !== digest) return;
    if (earlier.phase === "cleaned") return applied(earlier.project, earlier.result);
    if (earlier.result === "unknown") return unknown;
    return this.resume(earlier);
  }

  /** Record a final indeterminate decision before acknowledging it, independent of ledger pruning. */
  recordIndeterminate(sender: string, id: string, digest: string): void {
    this.host.registry.changeRetirements((_, state) => {
      const index = state.entries.findIndex(entry => this.owns(entry) && entry.request.from === sender && entry.request.id === id);
      const entry = state.entries[index];
      if (!entry || entry.digest !== digest) return { changed: false, result: undefined };
      if (entry.result === "unknown") {
        this.host.registry.syncRetirementReceipt();
        return { changed: false, result: undefined };
      }
      state.entries[index] = { ...entry, result: "unknown" };
      return { changed: true, result: undefined };
    });
  }

  /** Invoke before admitting work and retry unresolved commits independently of mailbox redelivery. */
  recover(): void {
    const { entries } = this.host.registry.retirementSnapshot().retirement;
    for (const entry of entries) {
      if (!this.owns(entry) || entry.phase === "cleaned") continue;
      try {
        this.resume(entry);
      } catch (error) {
        // Device sync can unblock this intent. The persisted fence stays in place.
        if (!(error instanceof ProtocolError) || error.code !== "list_behind") throw error;
      }
    }
  }

  pendingPublications(): string[] {
    return this.host.registry.retirementSnapshot().retirement.entries.flatMap(entry =>
      this.owns(entry) && entry.phase === "cleaned" && entry.publicationDue ? [entry.project] : []);
  }

  /** Ack only receipts covered by that inventory, captured when the signed inventory was built. */
  published(projects: readonly string[]): void {
    if (!projects.length) return;
    const covered = new Set(projects);
    this.host.registry.changeRetirements((_, state) => {
      let changed = false;
      for (const entry of state.entries) {
        if (this.owns(entry) && entry.phase === "cleaned" && entry.publicationDue && covered.has(entry.project)) {
          entry.publicationDue = false;
          changed = true;
        }
      }
      return { changed, result: undefined };
    });
  }

  private bind(opened: OpenedCommand) {
    const { envelope: request, body: { ckpt: _, ...operation } } = opened;
    return { request, digest: commandDigest(operation), operation };
  }

  private owns(entry: Retirement): boolean {
    return entry.account === this.host.identity.account && entry.request.to === this.host.identity.machine.device;
  }

  private requireAuthority(opened: OpenedCommand, command: ProjectRemoveCommand): void {
    const { identity, paths } = this.host;
    this.host.requireWriter();
    if (wipePending(paths)) reject("unavailable");
    if (opened.envelope.to !== identity.machine.device) reject("not_target");
    if (!identity.list.isActive(identity.machine.device)) reject("not_target");
    identity.authorizeCommand(opened);
    projectRemoveDeadline(command.expiresAt, this.host.now());
  }

  private requireIdle(project: ProjectRecord, projects: ProjectRecord[]): void {
    // A legacy duplicate root cannot be fenced unambiguously by project ID.
    if (normalize(project.path) !== project.path || projects.some(other => other !== project &&
        (normalize(other.path) === project.path || (project.terminalIdentity && other.terminalIdentity &&
          project.terminalIdentity.device === other.terminalIdentity.device &&
          project.terminalIdentity.inode === other.terminalIdentity.inode &&
          project.terminalIdentity.birthtimeNs === other.terminalIdentity.birthtimeNs)))) reject("unavailable");
    if (this.leases.has(project.id) || this.host.busy(project.id)) reject("busy");
  }

  private savedRefusal(intent: Retirement): Refusal | undefined {
    const { store } = this.host;
    const { from, id } = intent.request;
    const known = store.ledger(from, id);
    if (known?.digest === intent.digest && known.outcome.startsWith("rejected:")) {
      return { outcome: "rejected", reason: resultReason(known.outcome.slice("rejected:".length)) as Refusal["reason"] };
    }
    const saved = store.pendingCommand(from, id);
    if (saved?.digest === intent.digest && saved.progress.kind === "final" && saved.progress.result.outcome === "rejected") {
      return saved.progress.result as Refusal;
    }
  }

  private saveRefusal(intent: Retirement, result: Refusal): void {
    const { store } = this.host;
    const { from, id } = intent.request;
    if (store.ledger(from, id)) return;
    store.durable(() => store.recordProgress(from, id, intent.digest, "", { kind: "final", result }, this.host.now()));
  }

  private resume(intent: Retirement): ProjectRemoveDisposition {
    const { identity, registry, paths } = this.host;
    if (!this.owns(intent)) return unknown;
    if (intent.phase === "prepared") {
      let refusal: Refusal | undefined;
      let refusalSaved = false;
      try {
        const outcome = registry.changeRetirements((projects, state) => {
          const index = state.entries.findIndex(entry => entry.project === intent.project);
          const current = state.entries[index];
          if (current?.phase !== "prepared" || current.digest !== intent.digest ||
              current.request.id !== intent.request.id || current.request.from !== intent.request.from || !this.owns(current)) {
            return { changed: false, result: false };
          }
          const project = exactProject(projects, current.project);
          // If the exact pre-effect row is missing or changed, retain the fence for recovery.
          if (!project || project.path !== current.path || project.addedAt !== current.addedAt ||
              (project.source === "picked") !== (current.picked === true)) return { changed: false, result: false };
          refusal = this.savedRefusal(current);
          if (!refusal) {
            try {
              const opened = identity.authenticateCommand(current.request);
              const { digest, operation } = this.bind(opened);
              const command = parseProjectRemove(operation);
              if (digest !== current.digest || command.project !== current.project) return { changed: false, result: false };
              this.requireAuthority(opened, command);
              this.requireIdle(project, projects);
            } catch (error) {
              if (!(error instanceof ProtocolError) || error.code === "list_behind") throw error;
              // Device lookup failures after a verified intent mean the issuer can no longer authorize it.
              const reason = ["revoked_device", "unknown_device"].includes(error.code) ? "unavailable" : error.code;
              if (reason !== "busy" && reason !== "expired" && reason !== "invalid" && reason !== "not_client" &&
                  reason !== "not_target" && reason !== "fork" && reason !== "unavailable" && reason !== "missing_checkpoint" &&
                  reason !== "wrong_account") throw error;
              refusal = { outcome: "rejected", reason };
            }
          }
          if (refusal) {
            this.saveRefusal(current, refusal);
            refusalSaved = true;
            state.entries.splice(index, 1);
            return { changed: true, result: false };
          }
          state.entries[index] = { ...current, phase: "committed" };
          projects.splice(projects.indexOf(project), 1);
          return { changed: true, result: true };
        });
        if (!outcome) return refusal ?? unknown;
      } catch (error) {
        if (error instanceof ProtocolError && error.code === "list_behind") throw error;
        // I/O may have failed during or after rename. Only a recorded pre-effect result is definitive.
        return refusalSaved && refusal ? refusal : unknown;
      }
    }

    // Operator lock first, just like CLI and private socket grant updates.
    let unlock: (() => void) | null = null;
    try {
      unlock = slotLock(paths, "operator");
      return registry.changeRetirements((_, state) => {
        const index = state.entries.findIndex(entry => entry.project === intent.project);
        const entry = state.entries[index];
        if (!entry || !this.owns(entry) || entry.digest !== intent.digest || entry.phase === "prepared") {
          return { changed: false, result: unknown };
        }
        if (entry.phase === "cleaned") return { changed: false, result: applied(entry.project, entry.result) };
        if (!unlock || wipePending(paths)) {
          state.entries[index] = { ...entry, result: "unknown" };
          return { changed: entry.result !== "unknown", result: unknown };
        }
        try {
          clearTerminalProjectAccess(join(paths.home, "terminal-access.json"), entry.project);
          this.host.invalidateTerminal(entry.project);
        } catch {
          state.entries[index] = { ...entry, result: "unknown" };
          return { changed: entry.result !== "unknown", result: unknown };
        }
        const result = entry.result ?? "removed";
        state.entries[index] = { ...entry, phase: "cleaned", result, publicationDue: true };
        return { changed: true, result: applied(entry.project, result) };
      });
    } catch {
      return unknown;
    } finally {
      unlock?.();
    }
  }
}
