import {
  GITHUB_BODY_BYTES, GITHUB_CALL_MS, GITHUB_PATCH_BYTES, GITHUB_SECTION_BYTES, GITHUB_SECTION_ROWS,
  isPrCommit, prDiffFilePatches, prDiffStats, type GitHubActor, type GitHubCheck, type GitHubCheckRowVersion,
  type GitHubDiff, type GitHubPrSummary, type GitHubSection, type GitHubSectionItems, type GitHubSummary, type GitHubTarget, type ResultReason,
} from "@bosun/protocol";
import { userHome } from "../config.ts";
import { GitHubError, ghResponse, ghRetryTime, resolveGhExecutable, runBoundedGh, type GitHubOptions } from "../prs/github.ts";

const HOST = "github.com";
const TRUSTED_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/snap/bin";
const PR_FIELDS = "isDraft baseRefName headRefName baseRefOid headRefOid additions deletions changedFiles";
const COMMON_FIELDS = "number title body state author { login } createdAt updatedAt";
const PAGE_SIZE = 25;
const HEADERS_BYTES = 16 * 1024;

export class PreviewError extends Error {
  constructor(readonly code: ResultReason, readonly retryAt?: number) {
    super(code);
  }
}

const fail = (code: ResultReason = "unavailable"): never => { throw new PreviewError(code); };
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown): string {
  if (typeof value !== "string" || /[\u0000\uD800-\uDFFF]/u.test(value)) return fail("unsupported_content");
  return value;
}
function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fail();
}
function timestamp(value: unknown): number {
  return count(Date.parse(text(value)));
}
function actor(value: unknown): GitHubActor | null {
  return typeof object(value).login === "string" ? { login: text(object(value).login) } : null;
}
function body(value: unknown) {
  const raw = text(value ?? "");
  const buffer = Buffer.from(raw);
  if (buffer.length <= GITHUB_BODY_BYTES) return { body: raw, bodyTruncated: false };
  let end = GITHUB_BODY_BYTES;
  while ((buffer[end]! & 0xc0) === 0x80) end--;
  return { body: buffer.subarray(0, end).toString("utf8"), bodyTruncated: true };
}
function rowId(row: Record<string, unknown>, prefix: string): string {
  const id = row.node_id ?? row.id ?? row.sha;
  // Timeline entries sometimes have no GitHub id, including commit references.
  const fallback = () => new Bun.CryptoHasher("sha256").update(JSON.stringify(row)).digest("hex");
  return prefix + (typeof id === "string" || typeof id === "number" ? id : fallback());
}
function checkTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const calendarDay = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value)?.[1];
  if (!calendarDay) return null;
  const at = Date.parse(value);
  if (!Number.isSafeInteger(at) || at < 0) return null;
  // Date.parse may roll a nonexistent calendar day into the following month.
  const midnight = new Date(calendarDay + "T00:00:00Z");
  return Number.isFinite(midnight.getTime()) && midnight.toISOString().startsWith(calendarDay + "T") ? at : null;
}

function checkRunUrl(row: Record<string, unknown>, repo: string): string | null {
  const { id, html_url } = row;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || typeof html_url !== "string") return null;
  const path = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/(?:runs\/([1-9][0-9]*)|actions\/runs\/([1-9][0-9]*)\/job\/([1-9][0-9]*))$/.exec(html_url);
  if (!path || path[0] !== html_url || path[1]!.toLowerCase() !== repo) return null;
  const [, , directId, workflowId, jobId] = path;
  if ((directId ?? jobId) !== String(id) || (workflowId && !Number.isSafeInteger(Number(workflowId)))) return null;
  return `https://${HOST}/${repo}/runs/${id}`;
}

function checkRun(row: Record<string, unknown>, repo: string, headSha: string, version: GitHubCheckRowVersion): GitHubCheck {
  const start = checkTimestamp(row.started_at);
  const completedAt = checkTimestamp(row.completed_at);
  const at = row.completed_at === null || row.completed_at === undefined ? start : completedAt;
  const check: GitHubCheck = {
    id: rowId(row, "run:"), name: text(row.name), status: text(row.status),
    conclusion: row.conclusion === null ? null : text(row.conclusion), at,
  };
  if (version === 1 || row.head_sha !== headSha) return check;
  const startedAt = start !== null && (completedAt === null ? start === at : start <= completedAt) ? start : null;
  const name = object(row.app).name;
  const workflow = typeof name === "string" && name.length > 0 && !/[\u0000\uD800-\uDFFF]/u.test(name) &&
    Buffer.byteLength(name) <= 256 ? name : null;
  return { ...check, startedAt, completedAt, workflow, url: checkRunUrl(row, repo) };
}

function parseJSON(value: string): unknown {
  try { return JSON.parse(value); } catch { return fail("unsupported_content"); }
}

function hasNextPage(link: string | undefined, page: number): boolean | undefined {
  if (link === undefined) return undefined;
  // Require a complete list of GitHub pagination links before inferring that there is no next page.
  const entry = /[ \t]*<([^<>"\\\s]+)>[ \t]*;[ \t]*rel[ \t]*=[ \t]*(?:"(first|prev|next|last)"|(first|prev|next|last))[ \t]*(,|$)/iy;
  const relations = new Map<string, URL>();
  while (true) {
    const match = entry.exec(link);
    if (!match) return fail();
    const relation = (match[2] ?? match[3])!.toLowerCase();
    const url = URL.parse(match[1]!, "https://api.github.com");
    if (url?.protocol !== "https:" || relations.has(relation)) return fail();
    relations.set(relation, url);
    if (match[4] !== ",") break;
  }
  if (relations.has("next")) return true;
  const last = relations.get("last");
  if (last && (last.searchParams.getAll("page").length !== 1 || last.searchParams.get("page") !== String(page))) return fail();
  return false;
}

export type Capture = { rows: GitHubSectionItems[GitHubSection][]; truncated: boolean };
export type ReadBudget = { until: number; expiresAt: number; bytes: number };

export class PreviewGitHub {
  private readonly executable: string | null;
  private readonly env: Record<string, string>;
  private retryAt = 0;

  constructor(options: GitHubOptions = {}, private readonly now = Date.now) {
    const host = options.env ?? process.env;
    this.executable = resolveGhExecutable(host, options.executable);
    this.env = {
      HOME: userHome(host), PATH: TRUSTED_PATH,
      ...(host.XDG_CONFIG_HOME && { XDG_CONFIG_HOME: host.XDG_CONFIG_HOME }),
      GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    };
  }

  check(budget: ReadBudget): void {
    const now = this.now();
    if (now >= budget.expiresAt) fail("expired");
    if (now >= budget.until) fail();
  }

  private async gh(args: string[], budget: ReadBudget, maxOutput: number) {
    this.check(budget);
    if (!this.executable) return fail("gh_missing");
    const timeout = Math.min(GITHUB_CALL_MS, budget.until - this.now(), budget.expiresAt - this.now());
    if (timeout <= 0) {
      this.check(budget);
      return fail();
    }
    try {
      const run = await runBoundedGh([this.executable, ...args], this.env, maxOutput, timeout);
      this.check(budget);
      return run;
    } catch (error) {
      this.check(budget);
      if (error instanceof GitHubError && (error.code === "too_large" || error.code === "unsupported_content")) throw new PreviewError(error.code);
      if ((error as { code?: string }).code === "ENOENT") return fail("gh_missing");
      return fail();
    }
  }

  /** The fingerprint stays on this machine. Do not retain or emit the credential itself. */
  async credential(budget: ReadBudget): Promise<string> {
    const result = await this.gh(["auth", "token", "--hostname", HOST], budget, HEADERS_BYTES);
    const token = result.stdout.trim();
    if (result.exitCode !== 0 || !token) return fail("gh_not_logged_in");
    return new Bun.CryptoHasher("sha256").update(token).digest("hex");
  }

  private async api(endpoint: string, budget: ReadBudget, fields: string[] = [], diff = false) {
    this.check(budget);
    if (this.now() < this.retryAt) throw new PreviewError("rate_limited", this.retryAt);
    if (budget.bytes <= 0) return fail("too_large");
    const graphql = endpoint === "graphql";
    const args = ["api", "--hostname", HOST, "--include", "--method", graphql ? "POST" : "GET"];
    const result = await this.gh([...args, ...fields, "--", endpoint], budget, budget.bytes + HEADERS_BYTES);
    const { status, headers, body } = ghResponse(result.stdout);
    const http = status ?? (Number(/\bHTTP\s+(\d{3})\b/i.exec(result.stderr)?.[1]) || undefined);
    const advertised = headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after");
    if (http === 429 || ((http === 403 || result.exitCode !== 0) && advertised) ||
        /rate limit (?:already )?exceeded|secondary rate limit/i.test(result.stderr)) {
      return this.throttle(headers);
    }
    if (http === 401 || result.exitCode === 4 ||
        /not logged in|gh auth login|bad credentials/i.test(result.stderr)) return fail("gh_not_logged_in");
    if (http === 403 || http === 404) return fail("github_no_access");
    if (http !== 200 || (!graphql && result.exitCode !== 0)) return fail();
    const bytes = Buffer.byteLength(body);
    budget.bytes -= bytes;
    if (budget.bytes < 0) return fail("too_large");
    if (diff) {
      const media = headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if ((media !== "application/vnd.github.diff" && media !== "application/vnd.github.v3.diff") ||
          headers.has("content-range") || headers.has("link")) return fail();
      const length = headers.get("content-length");
      if (length !== undefined && (!headers.has("content-encoding") || headers.get("content-encoding") === "identity") &&
          (!/^\d+$/.test(length) || Number(length) !== bytes)) return fail();
      return { data: body, headers };
    }
    return { data: parseJSON(body), headers };
  }

  private throttle(headers = new Map<string, string>()): never {
    const now = this.now();
    const retry = ghRetryTime(headers, now);
    this.retryAt = Number.isSafeInteger(retry) && retry > now ? retry : now + 60_000;
    throw new PreviewError("rate_limited", this.retryAt);
  }

  async summary(target: GitHubTarget, budget: ReadBudget): Promise<GitHubSummary | GitHubPrSummary> {
    const [owner, repo] = target.repo.split("/");
    const field = target.kind === "pr" ? "pullRequest" : "issue";
    const query = `query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        nameWithOwner
        ${field}(number: $number) { ${COMMON_FIELDS} ${target.kind === "pr" ? PR_FIELDS : ""} }
      }
    }`;
    const { data } = await this.api("graphql", budget, [
      "--raw-field", `query=${query}`, "--raw-field", `owner=${owner}`, "--raw-field", `repo=${repo}`,
      "--field", `number=${target.number}`,
    ]);
    const raw = object(data);
    const repository = object(object(raw.data).repository);
    const errors = Array.isArray(raw.errors) ? raw.errors.map(object) : [];
    if (errors.some(error => error.type === "RATE_LIMITED")) return this.throttle();
    if (errors.some(error => error.type === "FORBIDDEN") ||
        typeof repository.nameWithOwner !== "string" || repository.nameWithOwner.toLowerCase() !== target.repo) {
      return fail("github_no_access");
    }
    const item = repository[field];
    if (item === null && errors.every(error => error.type === "NOT_FOUND" &&
        Array.isArray(error.path) && error.path.length === 2 && error.path[0] === "repository" && error.path[1] === field)) {
      return fail("not_found");
    }
    if (errors.length) return fail();
    const info = object(item);
    if (info.number !== target.number) return fail();
    const state = text(info.state).toLowerCase();
    if (state !== "open" && state !== "closed" && !(target.kind === "pr" && state === "merged")) return fail();
    const summary: GitHubSummary = {
      title: text(info.title), ...body(info.body), state, author: actor(info.author),
      createdAt: timestamp(info.createdAt), updatedAt: timestamp(info.updatedAt),
    };
    if (target.kind === "issue") return summary;
    if (!isPrCommit(info.baseRefOid) || !isPrCommit(info.headRefOid) || typeof info.isDraft !== "boolean") return fail();
    return {
      ...summary, draft: info.isDraft, baseBranch: text(info.baseRefName), headBranch: text(info.headRefName),
      baseSha: info.baseRefOid, headSha: info.headRefOid, additions: count(info.additions),
      deletions: count(info.deletions), changedFiles: count(info.changedFiles),
    };
  }

  private async pages<Row>(
    path: string, budget: ReadBudget, project: (row: Record<string, unknown>) => Row | null,
    limit = GITHUB_SECTION_ROWS, listKey?: string,
  ): Promise<{ rows: Row[]; truncated: boolean }> {
    const readPage = async (page: number, perPage = PAGE_SIZE) => {
      const { data, headers } = await this.api(`${path}?per_page=${perPage}&page=${page}`, budget);
      const items = listKey === undefined ? data : object(data)[listKey];
      if (!Array.isArray(items) || items.length > perPage) return fail();
      return { items, hasNext: hasNextPage(headers.get("link"), page) };
    };
    const rows: Row[] = [];
    if (limit === 0) {
      const first = await readPage(1, 1);
      return { rows, truncated: first.items.length > 0 || first.hasNext === true };
    }
    const maxPages = Math.ceil(limit / PAGE_SIZE);
    for (let page = 1; page <= maxPages; page++) {
      const { items, hasNext } = await readPage(page);
      for (const item of items) {
        const line = project(object(item));
        if (line !== null) rows.push(line);
      }
      if (rows.length > limit) return { rows: rows.slice(0, limit), truncated: true };
      if (hasNext !== true && items.length < PAGE_SIZE) return { rows, truncated: false };
      if (page === maxPages && hasNext === true) return { rows, truncated: true };
    }
    // A full page without a next link can still omit rows. Probe the fixed route
    // with the same page size so the offset stays correct.
    const tail = await readPage(maxPages + 1);
    return { rows, truncated: tail.items.length > 0 || tail.hasNext === true };
  }

  private async diff(path: string, summary: GitHubPrSummary, budget: ReadBudget): Promise<Capture> {
    const { data } = await this.api(`${path}/compare/${summary.baseSha}...${summary.headSha}`, budget,
      ["--header", "Accept: application/vnd.github.diff"], true);
    const patch = text(data);
    const stats = prDiffStats(patch);
    if (!stats || stats.changedFiles !== summary.changedFiles || stats.additions !== summary.additions || stats.deletions !== summary.deletions) {
      return fail();
    }
    const parts = prDiffFilePatches(patch);
    if (!parts) return fail();
    const rows: GitHubDiff[] = parts.slice(0, GITHUB_SECTION_ROWS).map(file => {
      if (!file.path) return fail("unsupported_content");
      if (file.binary) return { path: file.path, state: "binary", patch: null };
      if (Buffer.byteLength(file.patch) > GITHUB_PATCH_BYTES || Buffer.byteLength(JSON.stringify(file.patch)) > 90 * 1024) {
        return { path: file.path, state: "too_large", patch: null };
      }
      return { path: file.path, state: "complete", patch: file.patch };
    });
    return { rows, truncated: parts.length > rows.length };
  }

  async section(
    target: GitHubTarget, section: GitHubSection, summary: GitHubSummary, budget: ReadBudget,
    checkRowVersion: GitHubCheckRowVersion = 1,
  ): Promise<Capture> {
    const root = `repos/${target.repo}`;
    const issue = `${root}/issues/${target.number}`;
    const pr = `${root}/pulls/${target.number}`;
    switch (section) {
      case "timeline":
        return this.pages(issue + "/timeline", budget, row => {
          const authored = object(object(row.commit).author);
          const date = row.created_at ?? object(row.author).date ?? authored.date ?? row.submitted_at ?? row.updated_at;
          if (typeof date !== "string" || !Number.isFinite(Date.parse(date))) return null;
          return { id: rowId(row, "event:"), event: text(row.event), actor: actor(row.actor ?? row.user), at: timestamp(date) };
        });
      case "comments": {
        const comment = (row: Record<string, unknown>, source: "review" | "conversation") => ({
          id: rowId(row, source + ":"), source, author: actor(row.user), ...body(row.body), at: timestamp(row.created_at),
          path: source === "review" ? text(row.path) : null, line: source === "review" && Number(row.line) > 0 ? count(row.line) : null,
        });
        const conversation = await this.pages(issue + "/comments", budget, row => comment(row, "conversation"));
        if (target.kind !== "pr" || conversation.rows.length >= GITHUB_SECTION_ROWS) return conversation;
        const reviews = await this.pages(pr + "/comments", budget, row => comment(row, "review"), GITHUB_SECTION_ROWS - conversation.rows.length);
        return { rows: [...conversation.rows, ...reviews.rows].sort((a, b) => a.at - b.at), truncated: conversation.truncated || reviews.truncated };
      }
      case "reviews":
        return this.pages(pr + "/reviews", budget, row => ({
          id: rowId(row, "review:"), author: actor(row.user), state: text(row.state), ...body(row.body), at: timestamp(row.submitted_at),
        }));
      case "files":
        return this.pages(pr + "/files", budget, row => ({
          path: text(row.filename), previousPath: typeof row.previous_filename === "string" ? text(row.previous_filename) : null,
          status: text(row.status), additions: count(row.additions), deletions: count(row.deletions),
        }));
      case "checks": {
        const { headSha } = summary as GitHubPrSummary;
        const commit = `${root}/commits/${headSha}`;
        const runs = await this.pages(commit + "/check-runs", budget,
          row => checkRun(row, target.repo, headSha, checkRowVersion), GITHUB_SECTION_ROWS, "check_runs");
        if (runs.truncated && runs.rows.length === GITHUB_SECTION_ROWS) return runs;
        // The combined endpoint returns the latest status for each context.
        const statuses = await this.pages(commit + "/status", budget, row => ({
          id: rowId(row, "status:"), name: text(row.context), status: text(row.state),
          conclusion: text(row.state), at: checkTimestamp(row.updated_at ?? row.created_at),
        }), GITHUB_SECTION_ROWS - runs.rows.length, "statuses");
        // An update can move a context between pages, leaving another context unread.
        if (new Set(statuses.rows.map(row => row.name.toLowerCase())).size !== statuses.rows.length) return fail();
        statuses.rows.sort((a, b) => (b.at ?? -1) - (a.at ?? -1));
        return { rows: [...runs.rows, ...statuses.rows], truncated: runs.truncated || statuses.truncated };
      }
      case "diff":
        return this.diff(root, summary as GitHubPrSummary, budget);
    }
  }
}

export const newReadBudget = (until: number, expiresAt: number): ReadBudget => ({
  until, expiresAt, bytes: GITHUB_SECTION_BYTES,
});
