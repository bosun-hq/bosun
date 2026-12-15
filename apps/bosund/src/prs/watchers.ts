import { canonicalize } from "@bosun/crypto";
import { constants as fsConstants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { ThreadWriter } from "../writer.ts";
import { CommandError } from "../commands.ts";
import { BackgroundExecDeferred, type Runner, runArgv } from "../exec.ts";
import type { IdentityProvider } from "../identity.ts";
import type { DaemonStore, ThreadInfo } from "../store.ts";
import { githubRepo } from "./github.ts";
import { type GitHubOptions, PrSync } from "./index.ts";
import { fitsPrMetadata } from "./reads.ts";
import { projectGit } from "../projects/git.ts";

export const PR_ITEM = "itm_pr_snapshot";
export const DEFAULT_GIT_SCAN_MS = 30_000;
export const DEFAULT_STALE_THREAD_MS = 7 * 24 * 60 * 60_000;

export interface PrWatchersOptions {
  /** Background git scan interval in ms. Defaults to 30_000 (30 s). */
  scanIntervalMs?: number;
  /** Skip background scanning of threads without recent activity (unless tracking an open PR). Defaults to 7 days. */
  staleThreadMs?: number;
  /** Lightweight non-Worker folder check for background scans (injectable for tests). */
  verifyBackgroundRoot?: (root: string) => Promise<boolean>;
}

/**
 * Lightweight direct async folder check for background PR scans.
 * Avoids spawning a JSC Worker thread per folder while preserving symlink/boundary safety:
 * rejects relative paths, NUL bytes, symlinked roots, non-macOS-system symlinked parents,
 * inode mismatches, and unreadable directories.
 */
export async function verifyPrBackgroundRoot(root: string): Promise<boolean> {
  if (!root || !isAbsolute(root) || root.includes("\0")) return false;
  try {
    const normalized = resolve(root);
    const lst = await lstat(normalized);
    if (!lst.isDirectory() || lst.isSymbolicLink()) return false;
    const real = await realpath(normalized);
    const samePath = real === normalized || (process.platform === "darwin" && real === `/private${normalized}`);
    if (!samePath) return false;
    const st = await stat(real);
    if (!st.isDirectory() || st.dev !== lst.dev || st.ino !== lst.ino) return false;
    await access(real, fsConstants.R_OK | fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

type Checkout = { branch: string; repo: string; pushedHead: string };
type Watcher = { root: string; checkout: Checkout; sync: PrSync };
const deferred = Symbol("checkout inspection deferred");
type CheckoutResult = Checkout | typeof deferred | undefined;
type WatchResult = Watcher | typeof deferred | undefined;

async function gitCheckout(runArgv: Runner, cwd: string, background?: { root: string; log: (line: string) => void; queue: true }): Promise<Checkout | undefined> {
  const run = async (args: string[]) => {
    const result = await runArgv(projectGit(cwd, args), { cwd: "/", timeoutMs: 2_000, ...(background && { background }) });
    if (result.deferred) throw new BackgroundExecDeferred();
    if (result.exitCode === null) throw new CommandError("unavailable");
    return result;
  };
  const branch = await run(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (branch.exitCode !== 0) return undefined;
  const name = branch.stdout.trim();
  const pushRemote = await run(["config", "--get", `branch.${name}.pushRemote`]);
  const defaultPush = pushRemote.exitCode === 0 ? pushRemote : await run(["config", "--get", "remote.pushDefault"]);
  const upstream = defaultPush.exitCode === 0 ? defaultPush : await run(["config", "--get", `branch.${name}.remote`]);
  const remote = upstream.exitCode === 0 ? upstream.stdout.trim() : "origin";
  const url = await run(["remote", "get-url", "--push", "--", remote]);
  const head = await run(["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${name}^{commit}`]);
  const repo = url.exitCode === 0 ? githubRepo(url.stdout.trim()) : undefined;
  if (!repo) return undefined;
  return { branch: name, repo, pushedHead: head.exitCode === 0 ? head.stdout.trim() : "" };
}

/** Watches only the locally registered checkout selected by the signed thread genesis. */
export class PrWatchers {
  private readonly watchers = new Map<string, Watcher>();
  private readonly refreshing = new Map<string, { foreground: boolean; promise: Promise<WatchResult> }>();
  private readonly checkouts = new Map<string, Promise<CheckoutResult>>();
  private readonly scanIntervalMs: number;
  private readonly staleThreadMs: number;
  private readonly verifyBackgroundRoot: (root: string) => Promise<boolean>;
  private tick: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(
    private readonly store: DaemonStore,
    private readonly identity: IdentityProvider,
    private readonly root: (thread: string) => string | undefined,
    private readonly folderReady: (thread: string) => Promise<boolean>,
    private readonly writer: (thread: string) => ThreadWriter | undefined,
    private readonly github: GitHubOptions | undefined,
    private readonly now: () => number,
    private readonly log: (line: string) => void,
    private readonly run: Runner = runArgv,
    options: PrWatchersOptions = {},
  ) {
    this.scanIntervalMs = options.scanIntervalMs ?? DEFAULT_GIT_SCAN_MS;
    this.staleThreadMs = options.staleThreadMs ?? DEFAULT_STALE_THREAD_MS;
    this.verifyBackgroundRoot = options.verifyBackgroundRoot ?? verifyPrBackgroundRoot;
  }

  start(): void {
    this.wake();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.tick;
  }

  wake(): void {
    if (this.stopped || this.tick) return;
    clearTimeout(this.timer);
    this.tick = this.scan().catch(() => this.log("pr sync scan failed")).finally(() => {
      this.tick = undefined;
      if (this.stopped) return;
      const due = Math.min(...Array.from(this.watchers.values(), ({ sync }) => sync.nextPollAt() ?? Infinity));
      this.timer = setTimeout(() => this.wake(), Math.min(this.scanIntervalMs, Math.max(0, due - this.now())));
      this.timer.unref();
    });
  }

  private skipBackgroundThread(info: Pick<ThreadInfo, "thread"> & { createdAt?: number }): boolean {
    const { thread } = info;
    if (this.store.item(thread, "itm_thread")?.data.archived === true) return true;
    if (this.store.deletionFenced?.(thread) === true) return true;
    if (this.store.isImportedThread?.(thread) === true) return true;
    if (this.store.isNativeChildThread?.(thread) === true) return true;
    if (this.staleThreadMs <= 0) return false;
    // Never skip a thread that currently tracks an open PR.
    if (this.watchers.get(thread)?.sync.snapshot()?.state === "OPEN") return false;
    const cached = this.store.item(thread, PR_ITEM)?.data.snapshot;
    if (cached && typeof cached === "object" && "state" in cached && cached.state === "OPEN") return false;
    const latestRun = this.store.latestRun?.(thread);
    const runTs = latestRun ? this.store.item(thread, latestRun)?.ts : undefined;
    const prTs = this.store.item(thread, PR_ITEM)?.ts;
    const activity = Math.max(
      typeof info.createdAt === "number" ? info.createdAt : 0,
      typeof runTs === "number" ? runTs : 0,
      typeof prTs === "number" ? prTs : 0,
    );
    return activity > 0 && this.now() - activity > this.staleThreadMs;
  }

  private async scan(): Promise<void> {
    const threads = this.store.threads();
    const active = new Set(threads.map(({ thread }) => thread));
    for (const thread of this.watchers.keys()) if (!active.has(thread)) this.watchers.delete(thread);

    // Deduplicate background folder verification and git inspection by unique repo/worktree path.
    const byRoot = new Map<string, string[]>();
    for (const info of threads) {
      const { thread } = info;
      if (this.skipBackgroundThread(info)) {
        this.watchers.delete(thread);
        continue;
      }
      const root = this.root(thread);
      if (!root) {
        this.clearWatcher(thread);
        continue;
      }
      let group = byRoot.get(root);
      if (!group) {
        group = [];
        byRoot.set(root, group);
      }
      group.push(thread);
    }

    await Promise.all([...byRoot.entries()].map(async ([root, group]) => {
      // Git and GitHub I/O for one checkout must never block command receipt or another repo's poll.
      // Share one lightweight folder verification + git checkout read across all threads in this repo.
      const checkoutPromise = (async (): Promise<CheckoutResult> => {
        if (!await this.verifyBackgroundRoot(root) || this.stopped) return undefined;
        return this.readCheckout(root, false);
      })();
      const scheduled = group.map(thread => {
        const pending = this.refreshing.get(thread);
        if (pending) return { thread, promise: pending.promise };
        const promise = checkoutPromise.then((checkout): WatchResult => {
          if (this.stopped || this.root(thread) !== root) return undefined;
          if (checkout === deferred) return deferred;
          return this.applyCheckout(thread, root, checkout);
        }).finally(() => {
          if (this.refreshing.get(thread)?.promise === promise) this.refreshing.delete(thread);
        });
        this.refreshing.set(thread, { foreground: false, promise });
        return { thread, promise };
      });
      await Promise.all(scheduled.map(async ({ thread, promise }) => {
        try {
          const watcher = await promise;
          if (!watcher || watcher === deferred) return;
          await watcher.sync.poll();
          if (this.watchers.get(thread) === watcher && !this.stopped) this.publish(thread, watcher.sync);
        } catch {
          this.log(`pr sync failed thread=${thread}`);
        }
      }));
    }));
  }

  private clearWatcher(thread: string): void {
    const previous = this.watchers.get(thread);
    this.watchers.delete(thread);
    if (previous || this.store.item(thread, PR_ITEM)) this.publish(thread);
  }

  private refresh(thread: string, foreground = false): Promise<WatchResult> {
    const pending = this.refreshing.get(thread);
    if (pending) {
      if (!foreground) return pending.promise;
      return pending.promise.then(async result => {
        if (result === deferred) return this.refresh(thread, true);
        if (!pending.foreground && result && !await this.folderReady(thread)) return undefined;
        return result;
      });
    }
    const promise = this.load(thread, foreground).finally(() => {
      if (this.refreshing.get(thread)?.promise === promise) this.refreshing.delete(thread);
    });
    this.refreshing.set(thread, { foreground, promise });
    return promise;
  }

  private readCheckout(root: string, foreground: boolean): Promise<CheckoutResult> {
    const pending = this.checkouts.get(root);
    if (pending) return foreground ? pending.then(result => result === deferred ? this.readCheckout(root, true) : result) : pending;
    const scan = gitCheckout(this.run, root, foreground ? undefined : { root, log: this.log, queue: true }).catch((error): CheckoutResult => {
      if (error instanceof BackgroundExecDeferred) return deferred;
      throw error;
    }).finally(() => this.checkouts.delete(root));
    this.checkouts.set(root, scan);
    return scan;
  }

  private async load(thread: string, foreground: boolean): Promise<WatchResult> {
    const root = this.root(thread);
    if (root) {
      const ready = foreground ? await this.folderReady(thread) : await this.verifyBackgroundRoot(root);
      if (!ready || this.root(thread) !== root || this.stopped) return undefined;
    }
    const checkout = root ? await this.readCheckout(root, foreground) : undefined;
    if (this.stopped || this.root(thread) !== root) return undefined;
    if (checkout === deferred) return deferred;
    return this.applyCheckout(thread, root, checkout);
  }

  private applyCheckout(thread: string, root: string | undefined, checkout: Checkout | undefined): Watcher | undefined {
    const previous = this.watchers.get(thread);
    if (!root || !checkout) {
      this.clearWatcher(thread);
      return undefined;
    }
    if (previous?.root === root && previous.checkout.repo === checkout.repo && previous.checkout.branch === checkout.branch) {
      if (checkout.pushedHead && previous.checkout.pushedHead !== checkout.pushedHead) previous.sync.onBranchPush();
      previous.checkout = checkout;
      return previous;
    }
    const sync = new PrSync({
      thread, repo: checkout.repo, branch: checkout.branch, machine: this.identity.machine, devices: this.identity.list,
      ...(this.github && { github: this.github }), now: this.now,
    });
    if (previous) this.publish(thread);
    const watcher = { root, checkout, sync };
    this.watchers.set(thread, watcher);
    return watcher;
  }

  async forCommand(thread: string, { publish = true } = {}): Promise<PrSync | undefined> {
    const watcher = await this.refresh(thread, true);
    if (!watcher || watcher === deferred) return undefined;
    await watcher.sync.poll();
    if (this.watchers.get(thread) !== watcher || this.stopped) return undefined;
    if (publish) this.publish(thread, watcher.sync);
    return watcher.sync;
  }

  async stillCurrent(thread: string, sync: PrSync): Promise<boolean> {
    const watcher = await this.refresh(thread, true);
    return !!watcher && watcher !== deferred && watcher.sync === sync;
  }

  private publish(thread: string, sync?: PrSync): void {
    const latest = sync?.snapshot() ?? null;
    const snapshot = latest && fitsPrMetadata(latest) ? latest : null;
    const syncError = latest && !snapshot ? "too_large" : sync?.syncError() ?? null;
    const previous = this.store.item(thread, PR_ITEM);
    const cached = previous?.data.snapshot;
    const checkout = this.watchers.get(thread)?.checkout;
    const sameCheckout = cached && typeof cached === "object" && "repo" in cached && "headBranch" in cached &&
      checkout && cached.repo === checkout.repo && cached.headBranch === checkout.branch && fitsPrMetadata(cached);
    const data = { code: "pr_snapshot", snapshot: snapshot ?? (sync && syncError && sameCheckout ? cached : null), syncError };
    if ((!previous && !snapshot && !syncError) || (previous && canonicalize(previous.data) === canonicalize(data))) return;
    this.writer(thread)?.write({ item: PR_ITEM, kind: "notice", status: "completed", ts: this.now(), data });
  }
}
