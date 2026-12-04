import { canonicalBytes } from "@bosun/crypto";
import { isPrDiffTarget } from "./pr-diff.ts";
import { ProtocolError } from "./validate.ts";

export const GITHUB_PREVIEW_BYTES = 96 * 1024;
export const GITHUB_SECTION_BYTES = 2 * 1024 * 1024;
export const GITHUB_PAGE_ROWS = 25;
export const GITHUB_SECTION_ROWS = 200;
export const GITHUB_BODY_BYTES = 16 * 1024;
export const GITHUB_PATCH_BYTES = 64 * 1024;
export const GITHUB_REQUEST_MS = 60_000;
export const GITHUB_EXPIRY_LIMIT_MS = 90_000;
export const GITHUB_CALL_MS = 20_000;

export type GitHubPreviewOp = "github.preview" | "github.previewPage";
export type GitHubTarget = { kind: "pr" | "issue"; repo: string; number: number };
export type GitHubSection = "timeline" | "comments" | "checks" | "reviews" | "files" | "diff";
export type GitHubCheckRowVersion = 1 | 2;
export type GitHubPageCursor = { snapshot: string; section: GitHubSection; cursor: string | null; checkRowVersion?: 2 };
export type GitHubPreviewRequest = GitHubTarget & { thread: string; expiresAt: number } & (
  | { op: "github.preview" }
  | ({ op: "github.previewPage" } & GitHubPageCursor)
);
export type GitHubActor = { login: string };
export type GitHubSummary = {
  title: string; body: string; bodyTruncated: boolean; state: "open" | "closed" | "merged";
  author: GitHubActor | null; createdAt: number; updatedAt: number;
};
export type GitHubPrSummary = GitHubSummary & {
  draft: boolean; baseBranch: string; headBranch: string; baseSha: string; headSha: string;
  additions: number; deletions: number; changedFiles: number;
};
export type GitHubTimelineItem = { id: string; event: string; actor: GitHubActor | null; at: number };
export type GitHubComment = {
  id: string; source: "conversation" | "review"; author: GitHubActor | null; body: string;
  bodyTruncated: boolean; at: number; path: string | null; line: number | null;
};
export type GitHubCheck = {
  id: string; name: string; status: string; conclusion: string | null; at: number | null;
  startedAt?: number | null; completedAt?: number | null; workflow?: string | null; url?: string | null;
};
export type GitHubReview = { id: string; author: GitHubActor | null; state: string; body: string; bodyTruncated: boolean; at: number };
export type GitHubFile = { path: string; previousPath: string | null; status: string; additions: number; deletions: number };
export type GitHubDiff = { path: string; state: "complete" | "binary" | "too_large" | "unavailable"; patch: string | null };
export interface GitHubSectionItems {
  timeline: GitHubTimelineItem;
  comments: GitHubComment;
  checks: GitHubCheck;
  reviews: GitHubReview;
  files: GitHubFile;
  diff: GitHubDiff;
}
type Snapshot = GitHubTarget & { snapshot: string; fetchedAt: number };
export type GitHubOverview = Snapshot & ({ kind: "pr"; summary: GitHubPrSummary } | { kind: "issue"; summary: GitHubSummary });
export type GitHubPage = {
  [Section in GitHubSection]: Snapshot & {
    section: Section; cursor: string | null; next: string | null; truncated: boolean; items: GitHubSectionItems[Section][];
  }
}[GitHubSection];
export type GitHubPreview = GitHubOverview | GitHubPage;

const ISSUE_SECTIONS: readonly GitHubSection[] = ["timeline", "comments"];
const PR_SECTIONS: readonly GitHubSection[] = [...ISSUE_SECTIONS, "checks", "reviews", "files", "diff"];
const THREAD = /^thr_[a-z2-7]{26}$/;
const OPAQUE = /^[A-Za-z0-9_-]{1,128}$/;
const RESULT = ["op", "replyTo", "outcome", "at", "ckpt"];
const REASONS = new Set([
  "invalid", "unsupported_op", "not_client", "too_large", "unknown_project", "unavailable", "busy",
  "internal_error", "bad_thread_id", "missing_checkpoint", "wrong_account", "fork", "expired",
  "not_found", "unsupported_content", "gh_missing", "gh_not_logged_in", "github_no_access", "rate_limited", "stale",
]);
const encoder = new TextEncoder();

export const isGitHubPreviewOp = (op: unknown): op is GitHubPreviewOp =>
  op === "github.preview" || op === "github.previewPage";

function fail(): never {
  throw new ProtocolError("invalid", "Invalid GitHub preview");
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  return value as Record<string, unknown>;
}
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const string = (value: unknown, max = 256): value is string =>
  typeof value === "string" && !/[\u0000\uD800-\uDFFF]/u.test(value) && encoder.encode(value).byteLength <= max;
const opaque = (value: unknown): value is string => typeof value === "string" && OPAQUE.test(value);
const actor = (value: unknown): boolean => value === null || (() => {
  const item = object(value);
  return exact(item, ["login"]) && string(item.login);
})();
const body = (value: Record<string, unknown>): boolean =>
  string(value.body, GITHUB_BODY_BYTES) && typeof value.bodyTruncated === "boolean";
const nullableText = (v: unknown, max = 256): boolean => v === null || string(v, max);
const nullableCount = (v: unknown): boolean => v === null || count(v);
const SUMMARY = ["title", "body", "bodyTruncated", "state", "author", "createdAt", "updatedAt"];
const PR_SUMMARY = [...SUMMARY, "draft", "baseBranch", "headBranch", "baseSha", "headSha", "additions", "deletions", "changedFiles"];
const CHECK_FIELDS = ["id", "name", "status", "conclusion", "at"];
const CHECK_RUN_FIELDS = new Set([...CHECK_FIELDS, "startedAt", "completedAt", "workflow", "url"]);

export function isGitHubTarget(value: Record<string, unknown>): value is GitHubTarget & Record<string, unknown> {
  return (value.kind === "pr" || value.kind === "issue") &&
    isPrDiffTarget({ repo: value.repo, number: value.number, expectedHeadSha: "0".repeat(40) });
}
export function isGitHubSection(kind: unknown, section: unknown): section is GitHubSection {
  return (kind === "issue" ? ISSUE_SECTIONS : PR_SECTIONS).some(item => item === section);
}
function parseSummary(value: unknown, target: Record<string, unknown>): boolean {
  const item = object(value);
  const pr = target.kind === "pr";
  return exact(item, pr ? PR_SUMMARY : SUMMARY) && string(item.title, 4096) && body(item) && actor(item.author) &&
    count(item.createdAt) && count(item.updatedAt) &&
    (item.state === "open" || item.state === "closed" || (pr && item.state === "merged")) &&
    (!pr || (typeof item.draft === "boolean" && string(item.baseBranch, 4096) && string(item.headBranch, 4096) &&
      typeof item.baseSha === "string" && /^[a-f0-9]{40}$/.test(item.baseSha) &&
      typeof item.headSha === "string" && /^[a-f0-9]{40}$/.test(item.headSha) &&
      count(item.additions) && count(item.deletions) && count(item.changedFiles)));
}
function validCheckRunUrl(value: unknown, repo: string): boolean {
  const prefix = `https://github.com/${repo}/runs/`;
  if (typeof value !== "string" || !value.startsWith(prefix)) return false;
  const suffix = value.slice(prefix.length);
  const id = Number(suffix);
  return Number.isSafeInteger(id) && id > 0 && String(id) === suffix;
}

export function isGitHubCheck(value: unknown, repo: string, version: GitHubCheckRowVersion): value is GitHubCheck {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  const { id, name, status, conclusion, at, startedAt, completedAt, workflow, url } = item;
  if (!string(id) || !string(name, 4096) || !string(status) || !nullableText(conclusion) || !nullableCount(at)) return false;
  if (version === 1 || id.startsWith("status:")) return exact(item, CHECK_FIELDS);
  if (!id.startsWith("run:") || !CHECK_FIELDS.every(key => Object.hasOwn(item, key)) ||
      !Object.keys(item).every(key => CHECK_RUN_FIELDS.has(key))) return false;
  if (Object.hasOwn(item, "completedAt") && !(completedAt === null || count(completedAt) && completedAt === at)) return false;
  if (Object.hasOwn(item, "startedAt") && !(startedAt === null ||
      count(startedAt) && (count(completedAt) ? startedAt <= completedAt : startedAt === at))) return false;
  return (!Object.hasOwn(item, "workflow") || workflow === null || string(workflow) && workflow.length > 0) &&
    (!Object.hasOwn(item, "url") || url === null || validCheckRunUrl(url, repo));
}

function validItem(target: GitHubTarget, section: GitHubSection, value: unknown, checkRowVersion: GitHubCheckRowVersion): boolean {
  const item = object(value);
  switch (section) {
    case "timeline":
      return exact(item, ["id", "event", "actor", "at"]) && string(item.id) && string(item.event) && actor(item.actor) && count(item.at);
    case "comments":
      return exact(item, ["id", "source", "author", "body", "bodyTruncated", "at", "path", "line"]) &&
        string(item.id) && (item.source === "conversation" || (target.kind === "pr" && item.source === "review")) &&
        actor(item.author) && body(item) && count(item.at) &&
        (target.kind === "issue" ? item.path === null && item.line === null :
          nullableText(item.path, 4096) && (item.line === null || count(item.line) && item.line > 0));
    case "checks":
      return isGitHubCheck(item, target.repo, checkRowVersion);
    case "reviews":
      return exact(item, ["id", "author", "state", "body", "bodyTruncated", "at"]) && string(item.id) &&
        actor(item.author) && string(item.state) && body(item) && count(item.at);
    case "files":
      return exact(item, ["path", "previousPath", "status", "additions", "deletions"]) && string(item.path, 4096) &&
        nullableText(item.previousPath, 4096) && string(item.status) && count(item.additions) && count(item.deletions);
    case "diff":
      return exact(item, ["path", "state", "patch"]) && string(item.path, 4096) &&
        (item.state === "complete" ? string(item.patch, GITHUB_PATCH_BYTES) && item.patch.startsWith("diff --git ") :
          (item.state === "binary" || item.state === "too_large" || item.state === "unavailable") && item.patch === null);
  }
}

export function parseGitHubPreviewRequest(value: unknown): GitHubPreviewRequest {
  const raw = object(value);
  const { op, thread, expiresAt, snapshot, section, cursor, checkRowVersion } = raw;
  const base = ["op", "thread", "kind", "repo", "number", "expiresAt"];
  if (!isGitHubPreviewOp(op) || !isGitHubTarget(raw) || typeof thread !== "string" || !THREAD.test(thread) || !count(expiresAt)) return fail();
  if (op === "github.previewPage") {
    const keys = [...base, "snapshot", "section", "cursor"];
    if (Object.hasOwn(raw, "checkRowVersion")) {
      if (raw.kind !== "pr" || section !== "checks" || checkRowVersion !== 2) return fail();
      keys.push("checkRowVersion");
    }
    if (!exact(raw, keys) || !opaque(snapshot) ||
        !isGitHubSection(raw.kind, section) || !(cursor === null || opaque(cursor))) return fail();
  } else if (!exact(raw, base)) return fail();
  return raw as GitHubPreviewRequest;
}

export function parseGitHubPreview(value: unknown, checkRowVersion: GitHubCheckRowVersion = 1): GitHubPreview {
  const raw = object(value);
  const base = ["kind", "repo", "number", "snapshot", "fetchedAt"];
  if (!isGitHubTarget(raw) || !opaque(raw.snapshot) || !count(raw.fetchedAt)) return fail();
  if (checkRowVersion === 2 && (raw.kind !== "pr" || raw.section !== "checks")) return fail();
  if (Object.hasOwn(raw, "summary")) {
    if (!exact(raw, [...base, "summary"]) || !parseSummary(raw.summary, raw)) return fail();
  } else {
    const { section, cursor, next, truncated, items } = raw;
    if (!exact(raw, [...base, "section", "cursor", "next", "truncated", "items"]) ||
        !isGitHubSection(raw.kind, section) || !(cursor === null || opaque(cursor)) ||
        !(next === null || opaque(next) && next !== cursor) || typeof truncated !== "boolean" || truncated && next !== null ||
        !Array.isArray(items) || items.length > GITHUB_PAGE_ROWS || next !== null && !items.length ||
        !items.every(item => validItem(raw, section, item, checkRowVersion))) return fail();
  }
  if (canonicalBytes(raw).byteLength > GITHUB_PREVIEW_BYTES) throw new ProtocolError("too_large", "GitHub preview exceeds its byte budget");
  return raw as GitHubPreview;
}

export function parseGitHubPreviewReply(
  body: Record<string, unknown>, op: GitHubPreviewOp, checkRowVersion: GitHubCheckRowVersion = 1,
): { githubPreview?: GitHubPreview; retryAt?: number } {
  if (body.op !== "command_result" || !count(body.at)) return fail();
  if (body.outcome === "accepted") {
    if (!exact(body, [...RESULT, "disposition", "thread", "githubPreview"]) || body.disposition !== "applied" ||
        typeof body.thread !== "string" || !THREAD.test(body.thread)) return fail();
    const githubPreview = parseGitHubPreview(body.githubPreview, checkRowVersion);
    if (("summary" in githubPreview) !== (op === "github.preview")) return fail();
    return { githubPreview };
  }
  if (body.outcome !== "rejected" || typeof body.reason !== "string" || !REASONS.has(body.reason)) return fail();
  const retry = body.reason === "rate_limited";
  if (!exact(body, [...RESULT, "reason", ...(retry ? ["retryAt"] : [])]) || retry && !count(body.retryAt)) return fail();
  return retry ? { retryAt: body.retryAt as number } : {};
}

export function matchesGitHubTarget(a: GitHubTarget, b: GitHubTarget): boolean {
  return a.kind === b.kind && a.repo === b.repo && a.number === b.number;
}
