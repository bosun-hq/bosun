import { lstatSync, mkdirSync, opendirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  isPrCommit, PR_CHECKOUT_REQUEST_MS, PR_CHECKOUT_TTL_MS, ProtocolError, type PrCheckoutRequest, type PrCheckoutRefusalDetail,
} from "@bosun/protocol";
import { userHome, type Env } from "../config.ts";
import type { ExecResult } from "../exec.ts";
import { folderProbeRoot, runFolderProbeWorker, scheduleFolderProbe, type FolderProbeDelay } from "../projects/folder-probe.ts";
import { projectGit } from "../projects/git.ts";
import { directoryNameStat, readDirectoryIdentity, terminalDirectoryName, withTerminalCwd } from "../terminal/cwd.ts";
import type { CommandDisposition } from "../store.ts";
import { ghResponse, resolveGhExecutable, runBoundedGh, type GitHubOptions } from "./github.ts";

const HOST = "github.com";
const PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/snap/bin";
const LOCAL_MS = 8_000;
const FETCH_MS = 20_000;
const STDOUT_BYTES = 64 * 1024;
const SCRATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FETCH_REF = "refs/bosun/pr-checkout/head";
export const PR_CHECKOUT_SWITCH_ARG = "__pr-checkout-switch";
const PIN_REFUSED = 78;
const CHECKOUT_BRANCH = /^bosun\/pr-checkout\/thr_[a-z2-7]{26}\/[1-9]\d*\/[a-f0-9]{40}$/;
const QUERY = "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){nameWithOwner pullRequest(number:$number){number headRefOid}}}";
const gitEnv = {
  PATH, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "", GIT_PROTOCOL_FROM_USER: "0", GIT_ATTR_NOSYSTEM: "1",
};
const localOptions = [
  "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
  "-c", "core.ignoreStat=false", "-c", "core.trustctime=true", "-c", "core.checkStat=default",
  "-c", "core.logAllRefUpdates=true", "-c", "submodule.recurse=false",
  "-c", "core.protectHFS=true", "-c", "core.protectNTFS=true",
];
const gitOperations = [
  "index.lock", "HEAD.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD",
  "rebase-apply", "rebase-merge", "sequencer", "BISECT_START", "BISECT_LOG",
];
const unsafeIndexEntry = /^(?:[a-zS]|[^ ] 160000 [a-f0-9]+ [123]\t)/;
const gitlinkEntry = /^H 160000 ([a-f0-9]{40}) 0\t([\s\S]+)$/;
const checkoutIndexEntry = (record: string): boolean => unsafeIndexEntry.test(record) || gitlinkEntry.test(record);

export type CheckoutBinding = {
  project: string;
  root: string;
  gitDir: string;
  common: string;
  pin: string;
  rootPin: string;
};

type Head = { sha: string; ref: string | null };
export type CheckoutProgress =
  | { kind: "pr_checkout"; phase: "acquiring"; scratch: string; binding: CheckoutBinding }
  | { kind: "pr_checkout"; phase: "switching"; scratch: string; binding: CheckoutBinding; original: Head; branch: string };
type CheckoutRunner = typeof runBoundedGh;
type PrepareLaunch = NonNullable<Parameters<CheckoutRunner>[5]>;
type Git = (...args: string[]) => Promise<ExecResult>;
type Admission = {
  resolve(): CheckoutBinding;
  preflight(): Promise<void>;
  reauthorize(): void;
  lock(root: string): () => void;
  idle(root: string): void;
  hold(release: () => void): void;
  persist(progress: CheckoutProgress): void;
};

function fail(code = "unavailable"): never {
  throw new ProtocolError(code, code);
}

export class CheckoutConfigRefusal extends ProtocolError {
  constructor(readonly detail: PrCheckoutRefusalDetail) {
    super("unavailable", "unavailable");
  }
}

function refuseConfig(detail: PrCheckoutRefusalDetail, submodule: boolean): never {
  if (submodule) return fail();
  throw new CheckoutConfigRefusal(detail);
}

function existing(path: string) {
  try { return lstatSync(path, { bigint: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Check both the canonical pathname and the directory generation. */
export function checkoutDirectoryPin(path: string): string {
  const pin = terminalDirectoryName(path);
  if (!pin) return fail("not_found");
  return [pin.device, pin.inode, pin.birthtimeNs].join(":");
}

function switchArgs(branch: string, sha: string): string[] {
  return ["checkout", "--no-overwrite-ignore", "--no-guess", "--no-track", "--no-recurse-submodules",
    "-b", branch, sha, "--"];
}

/** Only the isolated subprocess changes cwd. Git inherits the verified descriptor's directory. */
export async function runPrCheckoutSwitch(args: string[]): Promise<number> {
  const [root, pin, branch, sha, scratch] = args;
  if (args.length !== 5 || !root || !pin || !branch || !CHECKOUT_BRANCH.test(branch) || !isPrCommit(sha) ||
      !branch.endsWith("/" + sha) || !scratch || !SCRATCH_ID.test(scratch)) return 2;
  const [device, inode, birthtimeNs] = pin.split(":");
  const identity = readDirectoryIdentity({ device, inode, birthtimeNs });
  if (!identity) return 2;
  let startingGit = false;
  try {
    const child = withTerminalCwd({ path: root, ...identity }, () => {
      startingGit = true;
      return Bun.spawn({
        cmd: ["git", ...localOptions, ...switchArgs(branch, sha)],
        env: { ...gitEnv, GIT_REFLOG_ACTION: "bosun checkout " + scratch },
        stdin: "ignore", stdout: "inherit", stderr: "inherit",
      });
    });
    return (await child.exited) === 0 ? 0 : 1;
  } catch { return startingGit ? 1 : PIN_REFUSED; }
}

function text(result: ExecResult): string {
  if (result.exitCode !== 0) return fail();
  return result.stdout;
}

function parseObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  return value as Record<string, unknown>;
}

function nulList(output: string): string[] {
  if (!output) return [];
  if (!output.endsWith("\0")) return fail();
  return output.slice(0, -1).split("\0");
}

class Budget {
  private readonly started = performance.now();

  constructor(private readonly now: () => number, private readonly expiresAt: number, private readonly receivedAt: number) {}

  remaining(limit: number): number {
    const now = this.now();
    if (now >= this.expiresAt) return fail("expired");
    const ms = Math.min(limit, this.expiresAt - now,
      PR_CHECKOUT_REQUEST_MS - Math.max(now - this.receivedAt, performance.now() - this.started));
    if (ms < 1) return fail();
    return ms;
  }
}

export class PrCheckout {
  private readonly ghBin: string | null;
  private readonly ghEnv: Env;
  private readonly scratchRoot: string;
  private readonly emptyDirectories = new Map<string, Promise<boolean | null | FolderProbeDelay>>();

  constructor(
    private readonly home: string, options: GitHubOptions, private readonly now: () => number,
    private readonly run: CheckoutRunner = runBoundedGh,
  ) {
    const env = options.env ?? process.env;
    this.ghBin = resolveGhExecutable(env, options.executable);
    this.ghEnv = {
      HOME: userHome(env), PATH, ...(env.XDG_CONFIG_HOME && { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME }),
      GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    };
    this.scratchRoot = join(home, "pr-checkout");
  }

  private async exec(
    argv: string[], env: Env, limit: number, budget: Budget, cwd?: string, prepare?: PrepareLaunch,
    keepStdoutNulRecord?: Parameters<CheckoutRunner>[6],
  ): Promise<ExecResult> {
    const timeout = budget.remaining(limit);
    let result: ExecResult;
    try { result = await this.run(argv, env, STDOUT_BYTES, timeout, cwd, prepare, keepStdoutNulRecord); } catch (error) {
      budget.remaining(limit);
      if (argv[0] === this.ghBin && (error as NodeJS.ErrnoException).code === "ENOENT") return fail("gh_missing");
      return fail();
    }
    budget.remaining(limit);
    return result;
  }

  private gh(args: string[], budget: Budget) {
    if (!this.ghBin) return fail("gh_missing");
    return this.exec([this.ghBin, ...args], this.ghEnv, LOCAL_MS, budget);
  }

  private async credential(budget: Budget): Promise<string> {
    const result = await this.gh(["auth", "token", "--hostname", HOST], budget);
    const token = result.stdout.trim();
    if (result.exitCode !== 0 || !/^[!-~]{1,4096}$/.test(token)) return fail("gh_not_logged_in");
    return "Authorization: Basic " + Buffer.from("x-access-token:" + token).toString("base64");
  }

  private async verifyHead(request: PrCheckoutRequest, budget: Budget): Promise<void> {
    const [owner, repo] = request.repo.split("/");
    const result = await this.gh([
      "api", "--hostname", HOST, "--include", "--method", "POST",
      "-f", "query=" + QUERY, "-f", "owner=" + owner, "-f", "repo=" + repo,
      "-F", "number=" + request.number, "--", "graphql",
    ], budget);
    const { status, headers, body } = ghResponse(result.stdout);
    if (status === 429 || headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")) return fail();
    if (status === 401 || result.exitCode === 4) return fail("gh_not_logged_in");
    if (status === 403 || status === 404) return fail("github_no_access");
    if (result.exitCode !== 0 || status !== 200) return fail();
    const response = parseObject(JSON.parse(body));
    if (Array.isArray(response.errors) && response.errors.length) return fail("github_no_access");
    const repository = parseObject(response.data).repository;
    if (repository === null) return fail("github_no_access");
    const record = parseObject(repository);
    if (typeof record.nameWithOwner !== "string" || record.nameWithOwner.toLowerCase() !== request.repo) return fail("not_found");
    if (record.pullRequest === null) return fail("not_found");
    const pr = parseObject(record.pullRequest);
    if (pr.number !== request.number) return fail("not_found");
    if (!isPrCommit(pr.headRefOid)) return fail();
    if (pr.headRefOid !== request.expectedHeadSha) return fail("stale");
  }

  private git(root: string, budget: Budget, prepare?: PrepareLaunch): Git {
    return (...args) => this.exec(projectGit(root, [...localOptions, ...args]), gitEnv, LOCAL_MS, budget, undefined, prepare,
      args[0] === "ls-files" ? checkoutIndexEntry : undefined);
  }

  private async safeConfig(git: Git, dir: string, common: string, submodule = false): Promise<void> {
    // The checkout may have arbitrary .gitattributes. Refuse configured external
    // drivers and includes before invoking any operation that can inspect the index.
    if (existing(join(dir, "config.worktree")) || existing(join(common, "objects", "info", "alternates")) ||
        existing(join(common, "info", "grafts"))) return refuseConfig("unsupported_config", submodule);
    const config = join(common, "config");
    if (!existing(config)?.isFile()) return fail();
    const keys = nulList(text(await git("config", "--file", config, "--no-includes", "--null", "--name-only", "--list")))
      .map(key => key.toLowerCase());
    if (keys.some(key => /^(?:extensions\.partialclone|remote\..+\.promisor)$/.test(key))) {
      return refuseConfig("partial_clone", submodule);
    }
    if (keys.some(key => /^core\.sparsecheckout(?:cone)?$/.test(key))) return refuseConfig("sparse_checkout", submodule);
    if (keys.some(key => key.startsWith("filter."))) return refuseConfig("git_filter", submodule);
    if ((!submodule && keys.includes("core.worktree")) ||
        keys.some(key => /^(?:include(?:if)?\.|diff\..+\.(?:command|textconv)$|diff\.external$|merge\..+\.driver$|extensions\.|submodule\..+\.update$)/.test(key))) {
      return refuseConfig("unsupported_config", submodule);
    }
  }

  private async inspect(binding: CheckoutBinding, git: Git, previous?: string): Promise<Head> {
    const { root, gitDir, common } = binding;
    await this.safeConfig(git, gitDir, common);
    const identity = text(await git("rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"));
    if (identity !== [root, gitDir, common, ""].join("\n")) return fail("not_found");
    const tree = text(await git("worktree", "list", "--porcelain", "-z")).split("\0\0")
      .map(entry => entry.split("\0")).find(entries => entries[0] === "worktree " + root);
    if (!tree || tree.some(field => /^(?:locked|prunable)(?: |$)/.test(field))) return fail(tree ? "conflict" : "not_found");
    const head = await this.head(git);
    if (tree[1] !== "HEAD " + head.sha || (tree.find(field => field.startsWith("branch "))?.slice(7) ?? null) !== head.ref) return fail("stale");
    await this.clean(git, root, gitDir, common, previous);
    return head;
  }

  private async head(git: Git): Promise<Head> {
    const sha = text(await git("rev-parse", "--verify", "HEAD^{commit}")).trim();
    if (!isPrCommit(sha)) return fail();
    const symbolic = await git("symbolic-ref", "--quiet", "HEAD");
    const ref = symbolic.stdout.trim();
    if (symbolic.exitCode === 1) return { sha, ref: null };
    if (symbolic.exitCode !== 0 || !ref.startsWith("refs/heads/")) return fail();
    return { sha, ref };
  }

  private async clean(git: Git, root: string, gitDir: string, common: string, previous?: string): Promise<void> {
    if (gitOperations.some(entry => existing(join(gitDir, entry)))) return fail("conflict");
    const staged = await git("diff-index", "--cached", "--quiet", "--no-ext-diff", "--ignore-submodules=none", "HEAD", "--");
    if (staged.exitCode !== 0) return fail(staged.exitCode === 1 ? "conflict" : "unavailable");
    const index = nulList(text(await git("ls-files", "--stage", "-v", "-z")));
    if (index.some(entry => unsafeIndexEntry.test(entry))) return fail("conflict");
    const status = text(await git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all"));
    if (status) return fail("conflict");
    for (const entry of index) {
      const link = gitlinkEntry.exec(entry);
      if (!link) continue;
      const location = resolve(root, link[2]!);
      const relative = location.slice(root.length + 1);
      if (!location.startsWith(root + "/") || relative !== link[2]) return fail();
      const dotGit = join(location, ".git");
      const info = existing(location);
      if (!info) continue;
      if (!info.isDirectory() || !directoryNameStat(location)) return fail("conflict");
      if (!existing(dotGit)) {
        // An uninitialized submodule is an empty directory. Files here are
        // otherwise invisible to the parent status walk.
        const empty = await scheduleFolderProbe(this.emptyDirectories, location, folderProbeRoot(location, undefined, this.home),
          () => runFolderProbeWorker({ kind: "empty-directory", path: location }));
        if (empty === false) return fail("conflict");
        if (empty === "busy") return fail("busy");
        if (empty !== true) return fail();
        continue;
      }
      const sub = (...args: string[]) => git("-C", location, ...args);
      const subDir = text(await sub("rev-parse", "--absolute-git-dir")).trimEnd();
      if ((subDir !== dotGit && !subDir.startsWith(join(common, "modules") + "/")) ||
          !directoryNameStat(subDir)) return fail();
      await this.safeConfig(sub, subDir, subDir, true);
      const identity = text(await sub("rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"));
      if (identity !== [location, subDir, ""].join("\n")) return fail();
      const subHead = (await this.head(sub)).sha;
      if (subHead !== link[1]) {
        // Checkout is non-recursive. An initialized submodule can stay at the old gitlink.
        if (!previous) return fail("conflict");
        const old = nulList(text(await git("--literal-pathspecs", "ls-tree", "-z", previous, "--", link[2]!)));
        if (old.length !== 1 || old[0] !== `160000 commit ${subHead}\t${link[2]}`) return fail("conflict");
      }
      await this.clean(sub, location, subDir, subDir);
    }
  }

  private async disposition(git: Git, branch: string, sha: string, head: Head): Promise<"noop" | "switch"> {
    const ref = "refs/heads/" + branch;
    if ((await git("check-ref-format", ref)).exitCode !== 0) return fail("invalid");
    const existing = await git("show-ref", "--verify", "--quiet", "--", ref);
    if (existing.exitCode === 0) {
      if (head.ref === ref && head.sha === sha) return "noop";
      return fail("conflict");
    }
    if (existing.exitCode !== 1) return fail();
    if (!await this.retainsHead(git, head)) return fail("conflict");
    return "switch";
  }

  private async retainsHead(git: Git, head: Head): Promise<boolean> {
    return head.ref !== null || !!text(await git("for-each-ref", "--count=1", "--format=%(refname)",
      "--contains=" + head.sha, "refs/heads/"));
  }

  private scratchPath(scratch: string): string {
    if (!SCRATCH_ID.test(scratch)) return fail();
    return join(this.scratchRoot, scratch);
  }

  private async fetch(
    progress: CheckoutProgress, request: PrCheckoutRequest, header: string, budget: Budget, admit: Admission,
  ): Promise<void> {
    const path = this.scratchPath(progress.scratch);
    mkdirSync(this.scratchRoot, { recursive: true, mode: 0o700 });
    checkoutDirectoryPin(this.scratchRoot);
    mkdirSync(path, { mode: 0o700 });
    const git = this.git(path, budget);
    text(await git("init", "--bare", "--template=", "--quiet"));
    // The disposable repository owns the ref and all transport configuration.
    // Only objects are shared with the verified checkout. No configured remote,
    // URL rewrite, credential helper or Git config can supply the fetch endpoint.
    const objects = join(progress.binding.common, "objects");
    this.ensureBinding(admit, progress.binding);
    const fetch = await this.exec(projectGit(path, [
      "-c", "http.followRedirects=false", "-c", "credential.helper=", "-c", "core.hooksPath=/dev/null",
      "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-maintenance",
      "--", "https://github.com/" + request.repo + ".git", `refs/pull/${request.number}/head:${FETCH_REF}`,
    ]), {
      ...gitEnv, GIT_ALLOW_PROTOCOL: "https", GIT_OBJECT_DIRECTORY: objects,
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader", GIT_CONFIG_VALUE_0: header,
    }, FETCH_MS, budget);
    if (fetch.exitCode !== 0) {
      if (/HTTP[^\n]*(?:401|403|404)|returned error: (?:401|403|404)/i.test(fetch.stderr)) return fail("github_no_access");
      return fail();
    }
    const raw = text(await git("rev-parse", "--verify", "--end-of-options", FETCH_REF)).trim();
    if (raw !== request.expectedHeadSha) return fail("stale");
    if (text(await this.git(progress.binding.root, budget)("cat-file", "-t", request.expectedHeadSha)).trim() !== "commit") return fail();
  }

  async cleanInterruptedFetches(): Promise<void> {
    if (!existing(this.scratchRoot)) return;
    checkoutDirectoryPin(this.scratchRoot);
    // Capture names before awaiting; new commands can only create new directories.
    const leftovers: string[] = [];
    const entries = opendirSync(this.scratchRoot);
    try {
      for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
        if (entry.isDirectory() && SCRATCH_ID.test(entry.name)) leftovers.push(entry.name);
      }
    } finally { entries.closeSync(); }
    for (const name of leftovers) await this.cleanup(name).catch(() => {});
  }

  private async cleanup(scratch: string): Promise<void> {
    const path = this.scratchPath(scratch);
    if (!existing(path)) return;
    checkoutDirectoryPin(this.scratchRoot);
    checkoutDirectoryPin(path);
    if (existing(join(path, "HEAD"))) {
      const git = this.git(path, new Budget(this.now, Infinity, this.now()));
      const result = await git("rev-parse", "--verify", "--end-of-options", FETCH_REF);
      if (result.exitCode === 0) {
        const sha = result.stdout.trim();
        if (!isPrCommit(sha)) return fail();
        text(await git("update-ref", "--no-deref", "-d", FETCH_REF, sha));
      } else if (result.exitCode !== 128) return fail();
    }
    rmSync(path, { recursive: true });
  }

  private ensureBinding(admit: Admission, expected: CheckoutBinding): void {
    admit.reauthorize();
    try {
      if (Bun.deepEquals(admit.resolve(), expected)) return;
    } catch { /* A previously verified binding can disappear during Git I/O. */ }
    fail("stale");
  }

  private applied(request: PrCheckoutRequest): CommandDisposition {
    const { thread, repo, number, expectedHeadSha: headSha } = request;
    return { outcome: "accepted", disposition: "applied", thread, prCheckout: { repo, number, headSha } };
  }

  private unknown(thread: string): CommandDisposition {
    return { outcome: "indeterminate", reason: "delivery_unknown", thread };
  }

  async recover(request: PrCheckoutRequest, intent: CheckoutProgress, admit: Admission): Promise<CommandDisposition> {
    await this.cleanup(intent.scratch);
    if (intent.phase !== "switching") {
      return { outcome: "rejected", reason: this.now() >= request.expiresAt ? "expired" : "unavailable" };
    }
    try {
      await admit.preflight();
      this.ensureBinding(admit, intent.binding);
      admit.hold(admit.lock(intent.binding.root));
      if (await this.completed(request, intent, admit)) return this.applied(request);
    } catch { /* Reconciliation is read-only and fail-closed. */ }
    return this.unknown(request.thread);
  }

  private async completed(
    request: PrCheckoutRequest, intent: Extract<CheckoutProgress, { phase: "switching" }>, admit: Admission,
  ): Promise<boolean> {
    const git = this.git(intent.binding.root, new Budget(this.now, Infinity, this.now()));
    const head = await this.inspect(intent.binding, git, intent.original.sha);
    if (head.sha !== request.expectedHeadSha || head.ref !== "refs/heads/" + intent.branch) return false;
    if (!await this.retainsHead(git, intent.original)) return false;
    const reflog = text(await git("reflog", "-1", "--format=%H%x00%gs", "HEAD", "--"));
    this.ensureBinding(admit, intent.binding);
    return reflog === `${head.sha}\0bosun checkout ${intent.scratch}\n`;
  }

  async checkout(request: PrCheckoutRequest, receivedAt: number, admit: Admission): Promise<CommandDisposition> {
    if (request.expiresAt - this.now() > PR_CHECKOUT_TTL_MS) return fail("invalid");
    const budget = new Budget(this.now, request.expiresAt, receivedAt);
    await admit.preflight();
    budget.remaining(LOCAL_MS);
    const binding = admit.resolve();
    admit.hold(admit.lock(binding.root));
    admit.idle(binding.root);
    const git = this.git(binding.root, budget);
    const branch = `bosun/pr-checkout/${request.thread}/${request.number}/${request.expectedHeadSha}`;
    const original = await this.inspect(binding, git);
    const operation = await this.disposition(git, branch, request.expectedHeadSha, original);
    const header = await this.credential(budget);
    await this.verifyHead(request, budget);
    const scratch = crypto.randomUUID();
    if (operation === "switch") {
      admit.persist({ kind: "pr_checkout", phase: "acquiring", scratch, binding });
      try {
        this.ensureBinding(admit, binding);
        await this.fetch({ kind: "pr_checkout", phase: "acquiring", scratch, binding }, request, header, budget, admit);
      } finally {
        await this.cleanup(scratch);
      }
      await this.verifyHead(request, budget);
    }
    this.ensureBinding(admit, binding);
    admit.idle(binding.root);
    const current = await this.inspect(binding, git);
    if (!Bun.deepEquals(original, current)) return fail("stale");
    if (operation !== await this.disposition(git, branch, request.expectedHeadSha, current)) return fail("conflict");
    this.ensureBinding(admit, binding);
    admit.idle(binding.root);
    budget.remaining(LOCAL_MS);
    if (operation === "noop") return this.applied(request);

    const intent = { kind: "pr_checkout", phase: "switching", scratch, binding, original, branch } as const;
    admit.persist(intent);
    try { budget.remaining(LOCAL_MS); } catch (error) {
      return { outcome: "rejected", reason: error instanceof ProtocolError && error.code === "expired" ? "expired" : "unavailable" };
    }
    let refusal: { error: unknown } | undefined;
    const switching = this.git(binding.root, budget, async () => {
      try {
        this.ensureBinding(admit, binding);
        const beforeLaunch = await this.inspect(binding, git);
        if (!Bun.deepEquals(original, beforeLaunch)) return fail("stale");
        if (await this.disposition(git, branch, request.expectedHeadSha, beforeLaunch) !== "switch") return fail("conflict");
        this.ensureBinding(admit, binding);
        admit.idle(binding.root);
        const entry = import.meta.path.startsWith("/$bunfs/")
          ? [process.execPath, PR_CHECKOUT_SWITCH_ARG]
          : [process.execPath, "--no-env-file", "--config=/dev/null", import.meta.path];
        return { argv: [...entry, binding.root, binding.rootPin, branch, request.expectedHeadSha, scratch],
          timeoutMs: budget.remaining(LOCAL_MS) };
      } catch (error) {
        refusal = { error };
        throw error;
      }
    });
    let status: ExecResult | undefined;
    try {
      status = await switching(...switchArgs(branch, request.expectedHeadSha));
    } catch {
      if (refusal) throw refusal.error;
      // The subprocess may have changed HEAD before the deadline.
    }
    if (status?.exitCode === PIN_REFUSED) return { outcome: "rejected", reason: "stale" };
    try {
      if (await this.completed(request, intent, admit)) return this.applied(request);
      if (status && status.exitCode !== 0) {
        const verify = this.git(binding.root, new Budget(this.now, Infinity, this.now()));
        const unchanged = await this.inspect(binding, verify);
        if (Bun.deepEquals(unchanged, original)) return { outcome: "rejected", reason: "conflict" };
      }
    } catch { /* Unverified after a possible switch. */ }
    return this.unknown(request.thread);
  }
}

if (import.meta.main) process.exit(await runPrCheckoutSwitch(process.argv.slice(2)));
