import { delimiter, isAbsolute } from "node:path";
import { isPrCommit, parsePrDiff, PR_DIFF_BYTES, prDiffStats, ProtocolError, type PrDiff } from "@bosun/protocol";
import { type Env, userHome } from "../config.ts";
import { type ExecResult, runArgv } from "../exec.ts";
import { defaultExtraDirs, findBinary } from "../runtimes.ts";
import { spawnProject } from "../project-spawn.ts";

const host = "github.com";
const trustedDirs = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/snap/bin"];
const forwardedEnv = [
  "GH_CONFIG_DIR", "XDG_CONFIG_HOME", "LANG", "LC_ALL", "LC_MESSAGES",
  "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy",
] as const;
const repoPattern = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i;
const shaPattern = /^[a-f\d]{40}$/;
const HTTP_HEADER_BYTES = 16 * 1024;
const detailQuery = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number title state isDraft headRefName headRefOid baseRefName closedAt
      isCrossRepository url mergeStateStatus reviewDecision
      latestReviews(first: 100) { nodes { author { login } state submittedAt } }
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  ... on CheckRun { name status conclusion detailsUrl }
                  ... on StatusContext { context state targetUrl }
                }
              }
            }
          }
        }
      }
    }
  }
}`;
const diffIdentityQuery = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number url headRefName headRefOid baseRefOid isCrossRepository changedFiles additions deletions
    }
  }
}`;

export type PrSnapshot = {
  repo: string;
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  draft: boolean;
  headBranch: string;
  headSha: string;
  baseBranch: string;
  closedAt: number | null;
  mergeState: string;
  reviewDecision: string | null;
  reviews: { author: string; state: string; submittedAt: string | null }[];
  checks: { name: string; state: string; url: string | null }[];
};

export type PrChecks = Pick<PrSnapshot, "headSha" | "checks">;

export type GitHubOptions = {
  /** Local configuration, never populated from a thread or command. */
  token?: () => string | undefined;
  env?: Env;
  executable?: string;
};

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const string = (value: unknown) => typeof value === "string" ? value : null;
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function normalizeRepo(repo: string): string {
  if (!repoPattern.test(repo) || /\/\.{1,2}$/.test(repo)) throw new TypeError("Invalid GitHub repository");
  return repo.toLowerCase();
}

export function githubRepo(remote: string): string | undefined {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+)$/i.exec(remote);
  if (!match?.[1]) return undefined;
  try {
    return normalizeRepo(match[1].replace(/\.git$/i, ""));
  } catch {
    return undefined;
  }
}

function parseSnapshot(repo: string, branch: string, number: number, raw: unknown): PrSnapshot {
  const pr = object(raw);
  const url = `https://${host}/${repo}/pull/${number}`;
  if (!pr || pr.number !== number || string(pr.url)?.toLowerCase() !== url ||
      pr.headRefName !== branch || pr.isCrossRepository !== false ||
      typeof pr.headRefOid !== "string" || !shaPattern.test(pr.headRefOid) ||
      typeof pr.isDraft !== "boolean" || typeof pr.title !== "string" || typeof pr.baseRefName !== "string" ||
      (pr.state !== "OPEN" && pr.state !== "CLOSED" && pr.state !== "MERGED") ||
      typeof pr.mergeStateStatus !== "string" ||
      !(pr.reviewDecision == null || typeof pr.reviewDecision === "string") ||
      !(pr.latestReviews == null || Array.isArray(pr.latestReviews)) ||
      !(pr.statusCheckRollup == null || Array.isArray(pr.statusCheckRollup))) {
    throw new GitHubError("invalid_response");
  }
  const closedAt = pr.state === "OPEN" ? null : Date.parse(string(pr.closedAt) ?? "");
  if (closedAt !== null && !Number.isFinite(closedAt)) throw new GitHubError("invalid_response");

  const checks = array(pr.statusCheckRollup).map((rawCheck) => {
    const check = object(rawCheck);
    const name = string(check?.name) ?? string(check?.context);
    const state = (string(check?.conclusion) || string(check?.status)) ?? string(check?.state);
    if (!name || !state) throw new GitHubError("invalid_response");
    return { name, state, url: string(check?.detailsUrl) ?? string(check?.targetUrl) };
  });
  const reviews = array(pr.latestReviews).map((rawReview) => {
    const review = object(rawReview);
    const author = string(object(review?.author)?.login) ?? "ghost";
    const state = string(review?.state);
    if (!state) throw new GitHubError("invalid_response");
    return { author, state, submittedAt: string(review?.submittedAt) };
  });
  return {
    repo, number, url, state: pr.state, title: pr.title, draft: pr.isDraft, headBranch: branch,
    headSha: pr.headRefOid, baseBranch: pr.baseRefName, closedAt, mergeState: pr.mergeStateStatus,
    reviewDecision: pr.reviewDecision ?? null, checks, reviews,
  };
}

export type GitHubErrorCode =
  | "not_installed" | "auth_required" | "rate_limited" | "not_found" | "stale" | "conflict"
  | "checks_required" | "refused" | "unavailable" | "invalid_response" | "indeterminate"
  | "too_large" | "unsupported_content";

export class GitHubError extends Error {
  constructor(readonly code: GitHubErrorCode) {
    super(code);
  }
}

async function collect(
  stream: ReadableStream<Uint8Array>, limit: number, diagnostic = false, keepNulRecord?: (record: string) => boolean,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: !diagnostic, ignoreBOM: true });
  let size = 0;
  let result = "";
  let partial = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        const last = decoder.decode();
        if (keepNulRecord && (partial || last)) throw new GitHubError("unsupported_content");
        return result + last;
      }
      if (!keepNulRecord) {
        size += value.byteLength;
        if (size > limit) throw new GitHubError(diagnostic ? "unavailable" : "too_large");
        result += decoder.decode(value, { stream: true });
        continue;
      }
      // A long stream may contain few relevant records. Bound the partial and retained data.
      const chunk = decoder.decode(value, { stream: true });
      const records = (partial + chunk).split("\0");
      partial = records.pop()!;
      if (Buffer.byteLength(partial) > limit) throw new GitHubError("too_large");
      for (const record of records) {
        if (!keepNulRecord(record)) continue;
        size += Buffer.byteLength(record) + 1;
        if (size > limit) throw new GitHubError("too_large");
        result += record + "\0";
      }
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    if (error instanceof TypeError) throw new GitHubError("unsupported_content");
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** Capture a bounded CLI response, including its diagnostic stream. */
export async function runBoundedGh(
  argv: string[], env: Env, maxBytes: number, timeoutMs: number, cwd?: string,
  prepare?: () => Promise<{ argv: string[]; timeoutMs: number }>,
  keepStdoutNulRecord?: (record: string) => boolean,
): Promise<ExecResult> {
  const prepared = prepare ? await prepare() : undefined;
  const limit = prepared ? Math.min(timeoutMs, prepared.timeoutMs) : timeoutMs;
  const proc = spawnProject({ cmd: prepared?.argv ?? argv, env, ...(cwd !== undefined && { cwd }), stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stdoutPromise = collect(proc.stdout, maxBytes, false, keepStdoutNulRecord);
    const stderrPromise = collect(proc.stderr, HTTP_HEADER_BYTES, true);
    void stdoutPromise.catch(() => {});
    void stderrPromise.catch(() => {});
    const [exitCode, stdout, stderr] = await Promise.race([
      (async (): Promise<[number, string, string]> => {
        await proc.launched;
        return await Promise.all([proc.exited, stdoutPromise, stderrPromise]);
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new GitHubError("unavailable")), limit);
      }),
    ]);
    return { exitCode, stdout, stderr, timedOut: false };
  } catch (error) {
    // Git can be waiting on a transport helper after the deadline or after
    // exceeding the pipe budget. Stop the owned group before releasing it.
    try { process.kill(-proc.pid, "SIGKILL"); } catch {
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }
    await proc.exited;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function resolveGhExecutable(env: Env, executable?: string): string | null {
  if (executable !== undefined) {
    if (!isAbsolute(executable)) throw new TypeError("GitHub CLI executable must be an absolute path");
    return findBinary("gh", {}, [], [executable]);
  }
  // Runtime discovery also supports fish paths and shims. Credential-bearing gh is limited
  // to standard installation directories or an explicit path chosen by the daemon operator.
  const extras = defaultExtraDirs(env);
  return findBinary("gh", {}, trustedDirs.filter((dir) => extras.includes(dir)));
}

export function ghResponse(stdout: string): { status: number | undefined; headers: Map<string, string>; body: string } {
  const status = /^HTTP\/\S+ (\d{3})\b/.exec(stdout);
  const separator = /\r?\n\r?\n/.exec(stdout);
  const headers = new Map<string, string>();
  if (!status || !separator) return { status: undefined, headers, body: stdout };
  for (const line of stdout.slice(0, separator.index).split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).toLowerCase();
    const value = line.slice(colon + 1).trim();
    const previous = name === "link" ? headers.get(name) : undefined;
    headers.set(name, previous === undefined ? value : previous + ", " + value);
  }
  return { status: Number(status[1]), headers, body: stdout.slice(separator.index + separator[0].length) };
}

function classify(result: ExecResult, status: number | undefined, headers: Map<string, string>, mutation: boolean): GitHubErrorCode {
  const diagnostic = result.stderr;
  if (result.timedOut) return mutation ? "indeterminate" : "unavailable";
  if (result.exitCode === null) return "unavailable";
  if (status === 429 ||
      ((status === undefined || status === 200 || status === 403) &&
        (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after") ||
          /rate limit (?:already )?exceeded|secondary rate limit|abuse detection/i.test(diagnostic)))) {
    return "rate_limited";
  }
  if (status === 401 || status === 403 || result.exitCode === 4 ||
      /not logged in|gh auth login|bad credentials|requires authentication/i.test(diagnostic)) return "auth_required";
  if (status === 404 || /could not resolve to a (?:repository|pullrequest)/i.test(diagnostic)) return "not_found";
  if (mutation && status === 409) return "stale";
  if (mutation && status === 405) {
    if (/required status check|checks? (?:are|is) required/i.test(diagnostic)) return "checks_required";
    if (/conflict|not mergeable|cannot be merged/i.test(diagnostic)) return "conflict";
  }
  if (status !== undefined && status >= 400 && status < 500) return "refused";
  return mutation ? "indeterminate" : "unavailable";
}

export function ghRetryTime(headers: Map<string, string>, now: number): number {
  const after = headers.get("retry-after") ?? "";
  const retryAt = /^\d+$/.test(after) ? now + Number(after) * 1_000 : Date.parse(after);
  const reset = Number(headers.get("x-ratelimit-reset")) * 1_000;
  const remaining = headers.get("x-ratelimit-remaining");
  return Math.max(now, Number.isFinite(retryAt) ? retryAt : now,
    (remaining === undefined || remaining === "0") && Number.isFinite(reset) ? reset : now);
}

export class GitHub {
  private readonly executable: string | null;
  private readonly env: Env;
  private limitedUntil = 0;

  constructor(private readonly options: GitHubOptions, private readonly now: () => number = Date.now) {
    this.env = options.env ?? process.env;
    this.executable = resolveGhExecutable(this.env, options.executable);
  }

  rateLimitUntil(): number {
    return this.limitedUntil;
  }

  private run(args: string[], diff = false): Promise<ExecResult> {
    if (!this.executable) throw new GitHubError("not_installed");
    const env: Env = {
      PATH: trustedDirs.join(delimiter),
      HOME: userHome(this.env),
      GH_HOST: host,
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
      GH_TELEMETRY: "false",
    };
    for (const key of forwardedEnv) {
      if (this.env[key] !== undefined) env[key] = this.env[key];
    }
    const token = this.options.token?.()?.trim() || this.env.GH_TOKEN?.trim();
    if (token) env.GH_TOKEN = token;
    const argv = [this.executable, ...args];
    return diff ? runBoundedGh(argv, env, PR_DIFF_BYTES + HTTP_HEADER_BYTES, 20_000) : runArgv(argv, { env, timeoutMs: 20_000 });
  }

  private async request(args: string[], { mutation = false, diff = false } = {}) {
    if (this.now() < this.limitedUntil) throw new GitHubError("rate_limited");
    const result = await this.run(args, diff);
    const httpResponse = ghResponse(result.stdout);
    const { status, headers } = httpResponse;
    if (result.exitCode !== 0 || result.timedOut || (status !== undefined && status >= 400)) {
      const http = status ?? (Number(/\bHTTP\s+(\d{3})\b/i.exec(result.stderr)?.[1]) || undefined);
      const code = classify(result, http, headers, mutation);
      if (code === "rate_limited") {
        const now = this.now();
        let retryAt = ghRetryTime(headers, now);
        // Some GraphQL rate-limit errors arrive without timing headers.
        if (retryAt === now && args.at(-1) === "graphql" && !/secondary rate limit|abuse detection/i.test(result.stderr)) {
          retryAt = await this.graphqlReset(now);
        }
        this.limitedUntil = retryAt > now ? retryAt : now + 60_000;
      }
      throw new GitHubError(code);
    }
    return httpResponse;
  }

  private async json(args: string[], mutation = false): Promise<unknown> {
    const { body } = await this.request(args, { mutation });
    try {
      return JSON.parse(body);
    } catch {
      throw new GitHubError(mutation ? "indeterminate" : "invalid_response");
    }
  }

  private async graphqlReset(now: number): Promise<number> {
    try {
      const result = await this.run(["api", "--hostname", host, "--", "rate_limit"]);
      const graphql = result.exitCode === 0 ? object(object(JSON.parse(result.stdout)?.resources)?.graphql) : undefined;
      if (graphql?.remaining === 0 && typeof graphql.reset === "number" && Number.isFinite(graphql.reset)) {
        return Math.max(now, graphql.reset * 1_000);
      }
    } catch {
      // Preserve the original rate-limit status if the quota lookup also fails.
    }
    return now;
  }

  private async trackedNumber(repo: string, branch: string): Promise<number | undefined> {
    const list = async (state: "open" | "closed") => {
      // The owner:branch filter keeps this result small. A single page covers 100 matches.
      const result = await this.json([
        "api", "--hostname", host, "--include", "--method", "GET",
        "--raw-field", `head=${repo.split("/")[0]}:${branch}`, "--raw-field", `state=${state}`,
        "--raw-field", "per_page=100", "--jq", '[.[] | select(.head.repo.full_name != null) | {repo: .head.repo.full_name, number}]',
        "--", `repos/${repo}/pulls`,
      ]);
      if (!Array.isArray(result)) throw new GitHubError("invalid_response");
      return result
        .map(object)
        .filter((pr) => string(pr?.repo)?.toLowerCase() === repo)
        .map((pr) => {
          if (!isNumber(pr?.number)) throw new GitHubError("invalid_response");
          return pr.number;
        });
    };
    const open = await list("open");
    if (open.length > 1) throw new GitHubError("refused");
    return open[0] ?? (await list("closed"))[0];
  }

  async forBranch(repo: string, branch: string): Promise<PrSnapshot | null> {
    const number = await this.trackedNumber(repo, branch);
    return number === undefined ? null : this.view(repo, branch, number, { verifyCheckHead: true });
  }

  /** Find closed candidates for this exact branch, head and base. Only a verified merge counts. */
  async mergedForWorkspace(repo: string, branch: string, head: string, base: string): Promise<PrSnapshot | null> {
    const query = JSON.stringify(head);
    for (let page = 1; ; page++) {
      const result = object(await this.json([
        "api", "--hostname", host, "--include", "--method", "GET",
        "--raw-field", `head=${repo.split("/")[0]}:${branch}`, "--raw-field", `base=${base}`,
        "--raw-field", "state=closed", "--raw-field", "per_page=100", "--raw-field", `page=${page}`,
        "--jq", `{count: length, candidates: [.[] | select(.head.sha == ${query}) | .number]}`,
        "--", `repos/${repo}/pulls`,
      ]));
      if (!result || !Array.isArray(result.candidates) || !result.candidates.every(isNumber) ||
          typeof result.count !== "number" || !Number.isSafeInteger(result.count) || result.count < 0 || result.count > 100) {
        throw new GitHubError("invalid_response");
      }
      for (const number of result.candidates) {
        const pr = await this.view(repo, branch, number);
        if (pr.state === "MERGED" && pr.headSha === head && pr.baseBranch === base) return pr;
      }
      if (result.count < 100 || page === 10) return null;
    }
  }

  private async pullRequest(repo: string, number: number, query: string) {
    const [owner, name] = repo.split("/");
    const raw = object(await this.json([
      "api", "--hostname", host, "--include",
      "--raw-field", `query=${query}`,
      "--raw-field", `owner=${owner}`, "--raw-field", `repo=${name}`, "--field", `number=${number}`,
      "--", "graphql",
    ]));
    const repository = object(object(raw?.data)?.repository);
    if (repository?.pullRequest === null) throw new GitHubError("not_found");
    return object(repository?.pullRequest);
  }

  async view(repo: string, branch: string, number: number, { verifyCheckHead = false } = {}): Promise<PrSnapshot> {
    const pr = await this.pullRequest(repo, number, detailQuery);
    const lastCommit = object(object(array(object(pr?.commits)?.nodes)[0])?.commit);
    if (verifyCheckHead && lastCommit && lastCommit.oid !== pr?.headRefOid) throw new GitHubError("invalid_response");
    return parseSnapshot(repo, branch, number, pr && {
      ...pr,
      latestReviews: object(pr.latestReviews)?.nodes,
      statusCheckRollup: object(object(lastCommit?.statusCheckRollup)?.contexts)?.nodes,
    });
  }

  async diff(pr: PrSnapshot): Promise<PrDiff> {
    const { repo, number, headSha, headBranch } = pr;
    const requireTracked = async () => {
      if (await this.trackedNumber(repo, headBranch) !== number) throw new GitHubError("not_found");
    };
    await requireTracked();
    const current = await this.pullRequest(repo, number, diffIdentityQuery);
    if (!current) throw new GitHubError("unavailable");
    if (current.number !== number || string(current.url)?.toLowerCase() !== `https://${host}/${repo}/pull/${number}` ||
        current.headRefName !== headBranch || current.isCrossRepository !== false) throw new GitHubError("not_found");
    const { baseRefOid: baseSha, headRefOid, changedFiles, additions, deletions } = current;
    if (!isPrCommit(headRefOid)) throw new GitHubError("unavailable");
    if (headRefOid !== headSha) throw new GitHubError("stale");
    if (!isPrCommit(baseSha) || ![changedFiles, additions, deletions].every(
      value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    )) throw new GitHubError("unavailable");
    // Both objects are from the verified PR, so a ref move during this fetch cannot substitute another head.
    const { status, headers, body } = await this.request([
      "api", "--hostname", host, "--include", "--method", "GET",
      "--header", "Accept: application/vnd.github.diff",
      "--", `repos/${repo}/compare/${baseSha}...${headSha}`,
    ], { diff: true });
    const media = headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (status !== 200 || (media !== "application/vnd.github.diff" && media !== "application/vnd.github.v3.diff") ||
        headers.has("content-range") || headers.has("link")) throw new GitHubError("unavailable");
    const bytes = Buffer.byteLength(body);
    const length = headers.get("content-length");
    if (bytes > PR_DIFF_BYTES) throw new GitHubError("too_large");
    if (length !== undefined && (!headers.has("content-encoding") || headers.get("content-encoding") === "identity") &&
        (!/^\d+$/.test(length) || Number(length) !== bytes)) throw new GitHubError("unavailable");
    if (body.includes("\0") || (body !== "" && !body.startsWith("diff --git "))) {
      throw new GitHubError("unsupported_content");
    }
    const stats = prDiffStats(body);
    if (!stats || stats.changedFiles !== changedFiles || stats.additions !== additions || stats.deletions !== deletions) {
      throw new GitHubError("unavailable");
    }
    let diff: PrDiff;
    try {
      diff = parsePrDiff({ repo, number, baseSha, headSha, diff: body });
    } catch (error) {
      if (error instanceof ProtocolError && error.code === "too_large") throw new GitHubError("too_large");
      throw new GitHubError("unsupported_content");
    }
    await requireTracked();
    return diff;
  }

  async squash(pr: PrSnapshot): Promise<string> {
    // The REST merge endpoint checks sha atomically. This call cannot enqueue auto-merge.
    const result = object(await this.json([
      "api", "--hostname", host, "--include", "--method", "PUT",
      "--raw-field", "merge_method=squash", "--raw-field", `sha=${pr.headSha}`,
      "--", `repos/${pr.repo}/pulls/${pr.number}/merge`,
    ], true));
    if (result?.merged === false) throw new GitHubError("refused");
    const sha = string(result?.sha);
    if (result?.merged !== true || !sha || !shaPattern.test(sha)) throw new GitHubError("indeterminate");
    return sha;
  }
}
