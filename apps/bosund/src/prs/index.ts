import { openCommand, type DeviceIdentity, type DeviceList } from "@bosun/identity";
import type { PrDiff } from "@bosun/protocol";
import { GitHub, GitHubError, normalizeRepo, type GitHubErrorCode, type GitHubOptions, type PrSnapshot } from "./github.ts";

export type { GitHubErrorCode, GitHubOptions, PrChecks, PrSnapshot } from "./github.ts";

const minute = 60_000;
const closedRetention = 24 * 60 * minute;

type MergeTarget = {
  op: "pr.merge";
  thread: string;
  repo: string;
  number: number;
  method: "squash";
  expectedHeadSha: string;
  challenge: string;
};

export type MergeResult =
  | { status: "merged"; commit: string }
  | { status: "unauthorized" | "busy" | "auth" | Exclude<GitHubErrorCode, "auth_required" | "invalid_response"> };

function mergeFailure(error: unknown, fallback: "unavailable" | "indeterminate"): MergeResult {
  if (!(error instanceof GitHubError) || error.code === "invalid_response") return { status: fallback };
  return { status: error.code === "auth_required" ? "auth" : error.code };
}

export type PrSyncOptions = {
  /** The local daemon binds these values to an owned thread before creating the watcher. */
  thread: string;
  repo: string;
  branch: string;
  machine: DeviceIdentity;
  devices: DeviceList;
  github?: GitHubOptions;
  now?: () => number;
};

/** One watcher per owned thread. The daemon controls its lifetime and calls poll() when due. */
export class PrSync {
  private readonly github: GitHub;
  private readonly repo: string;
  private readonly now: () => number;
  private latest: PrSnapshot | null = null;
  private changedAt: number;
  private due: number | null;
  private failures = 0;
  private retryAt = 0;
  private branchRevision = 0;
  private pushed = false;
  private lastError: GitHubErrorCode | null = null;
  private polling: Promise<void> | undefined;
  private merging = false;
  private challenge = crypto.randomUUID();

  constructor(private readonly options: PrSyncOptions) {
    this.repo = normalizeRepo(options.repo);
    if (!options.branch || !options.thread || /[\x00-\x1f\x7f]/.test(options.branch)) {
      throw new TypeError("Invalid thread branch");
    }
    this.now = options.now ?? Date.now;
    this.github = new GitHub(options.github ?? {}, this.now);
    this.changedAt = this.due = this.now();
  }

  snapshot(): PrSnapshot | null {
    return structuredClone(this.latest);
  }

  diff(snapshot: PrSnapshot): Promise<PrDiff> {
    return this.github.diff(snapshot);
  }

  nextPollAt(): number | null {
    return this.due;
  }

  syncError(): GitHubErrorCode | null {
    return this.lastError;
  }

  /** The daemon reports a push to this watcher's branch, including while a poll is in flight. */
  onBranchPush(): void {
    this.branchRevision++;
    this.pushed = true;
    this.due = Math.max(this.now(), this.github.rateLimitUntil(), this.retryAt);
  }

  /** Concurrent ticks share a read. Failed reads keep the last successful snapshot available. */
  poll(): Promise<void> {
    if (this.polling) return this.polling;
    if (this.merging || this.due === null || this.now() < this.due) return Promise.resolve();
    return this.polling = this.refresh().finally(() => { this.polling = undefined; });
  }

  private async refresh(): Promise<void> {
    const limit = this.latest?.closedAt == null ? Infinity : this.latest.closedAt + closedRetention;
    if (this.now() >= limit && !this.pushed) {
      this.due = null;
      return;
    }
    const revision = this.branchRevision;
    try {
      const next = await this.github.forBranch(this.repo, this.options.branch);
      if (revision !== this.branchRevision) return;
      const now = this.now();
      this.pushed = false;
      if (next?.number !== this.latest?.number || next?.headSha !== this.latest?.headSha ||
          next?.state !== this.latest?.state || next?.draft !== this.latest?.draft) this.challenge = crypto.randomUUID();
      if (JSON.stringify(this.latest) !== JSON.stringify(next)) this.changedAt = now;
      this.latest = next;
      this.lastError = null;
      this.failures = 0;
      this.retryAt = 0;
      const stop = next?.closedAt == null ? Infinity : next.closedAt + closedRetention;
      this.due = stop <= now
        ? null
        : Math.min(stop, now + (now - this.changedAt >= 30 * minute ? 5 * minute : minute));
    } catch (error) {
      this.lastError = error instanceof GitHubError ? error.code : "unavailable";
      const now = this.now();
      const backoff = now + Math.min(30, 2 ** this.failures) * minute;
      this.retryAt = Math.max(this.github.rateLimitUntil(), backoff);
      this.due = this.pushed ? this.retryAt : Math.min(limit, this.retryAt);
      this.failures = Math.min(5, this.failures + 1);
    }
  }

  /** Return to an authorized client for an explicit confirmation. Fresh per watcher lifetime. */
  mergeTarget(): MergeTarget | null {
    const pr = this.latest;
    if (!pr || pr.state !== "OPEN" || pr.draft || this.merging) return null;
    return {
      op: "pr.merge",
      thread: this.options.thread,
      repo: pr.repo,
      number: pr.number,
      method: "squash",
      expectedHeadSha: pr.headSha,
      challenge: this.challenge,
    };
  }

  private authorize(sender: string, checkpoint: unknown): void {
    const { devices, machine } = this.options;
    devices.requireActive(machine.device, "machine");
    devices.approver(sender);
    devices.acceptCheckpoint(checkpoint);
  }

  /** Verifies a sealed, signed command and accepts it at most once. */
  async merge(command: unknown, stillCurrent: () => boolean | Promise<boolean> = () => true): Promise<MergeResult> {
    let opened: ReturnType<typeof openCommand>;
    try {
      opened = openCommand(command, { list: this.options.devices, me: this.options.machine });
      if (opened.body.op !== "pr.merge" || opened.body.method !== "squash") return { status: "unauthorized" };
      this.authorize(opened.sender.device, opened.body.ckpt);
    } catch {
      return { status: "unauthorized" };
    }

    await this.polling;
    if (this.polling || this.merging) return { status: "busy" };
    const target = this.mergeTarget();
    if (!target || !Object.entries(target).every(([key, value]) => opened.body[key] === value)) {
      return { status: "stale" };
    }
    this.merging = true;
    this.challenge = crypto.randomUUID();

    try {
      let pr: PrSnapshot;
      try {
        pr = await this.github.view(target.repo, this.options.branch, target.number);
      } catch (error) {
        return mergeFailure(error, "unavailable");
      }
      if (pr.headSha !== target.expectedHeadSha || pr.state !== "OPEN" || pr.draft || !await stillCurrent()) return { status: "stale" };
      try {
        this.authorize(opened.sender.device, opened.body.ckpt);
      } catch {
        return { status: "unauthorized" };
      }

      // A lost response can hide a completed merge. Require a new explicit confirmation to try again.
      try {
        const commit = await this.github.squash(pr);
        this.retryAt = 0;
        return { status: "merged", commit };
      } catch (error) {
        return mergeFailure(error, "indeterminate");
      }
    } finally {
      this.due = Math.max(this.now(), this.github.rateLimitUntil(), this.retryAt);
      this.merging = false;
    }
  }
}
