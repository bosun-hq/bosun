import { approvalDiffStats, visibleApprovalText } from "../approval-display.ts";
import { httpFailure, usageLimit, type UsageLimit } from "../failures.ts";
import { stripDataImageUris } from "../tool-images.ts";
import { parseResetTime } from "../../inventory/reset-text.ts";
// Pure helpers that turn Claude Agent SDK payloads into protocol item data (docs/protocol.md §3.3, §10).
// Bun has no synchronous file-exists, lstat or readlink; used for the Write add/update kind and the display target.
import { existsSync, lstatSync, readlinkSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { parseApprovalCommandSegments } from "../../approval-command-segments.ts";
import type { ApprovalPolicyAction } from "../../approval-policy.ts";
import { classifyApprovalPath, type ApprovalPathClassification } from "../../approval-path-policy.ts";
import { deniedProjectComponent } from "../../files/path-policy.ts";
import type { SDKAssistantMessageError, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import { effectiveMode } from "../mode.ts";
import { PERMISSION_MODES, type PermissionMode as BosunPermissionMode } from "@bosun/protocol";
import type { BosunMode, Failure, QuestionAnswer } from "../types.ts";

/** `command.output` and `tool_call.output` keep at most 64 KiB (protocol §3.3). */
export const OUTPUT_LIMIT = 64 * 1024;
/** Subagent `result` keeps at most 16 KiB (protocol §8.2). */
export const RESULT_LIMIT = 16 * 1024;

export type ToolKind = "command" | "file_change" | "plan" | "subagent" | "question" | "plan_review" | "tool";

const FILE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

export function classifyTool(name: string): ToolKind {
  if (name === "Bash") return "command";
  if (FILE_TOOLS.has(name)) return "file_change";
  if (name === "TodoWrite") return "plan";
  if (name === "Agent" || name === "Task") return "subagent";
  if (name === "AskUserQuestion") return "question";
  if (name === "ExitPlanMode") return "plan_review";
  return "tool";
}

/** `mcp__<server>__<tool>` → MCP server and tool; built-in tools report server `claude`. */
export function splitToolName(name: string): { server: string; name: string } {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m?.[1] && m[2] ? { server: m[1], name: m[2] } : { server: "claude", name };
}

export const READ_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "TaskGet", "TaskList"]);

function filePolicyTarget(target: ApprovalPathClassification): Pick<ApprovalPolicyAction, "paths" | "lexicalPaths" | "outsideProject"> {
  return {
    ...(target.canonical && { paths: [target.canonical] }),
    ...(target.lexical && { lexicalPaths: [target.lexical] }),
    ...(target.outsideProject && { outsideProject: true }),
  };
}

function deniedTarget(target: ApprovalPathClassification): boolean {
  return target.canonical?.split("/").some(deniedProjectComponent) === true ||
    target.lexical?.split("/").some(deniedProjectComponent) === true;
}

function providerPath(cwd: string, path: string): string {
  // Preserve traversal components for the path classifier's uncertainty check.
  return isAbsolute(path) ? path : cwd + sep + path;
}

function checkoutPathTarget(root: string | undefined, cwd: string, path: string): ApprovalPathClassification | undefined {
  if (!root || root === cwd || !path) return;
  return classifyApprovalPath(root, providerPath(cwd, path));
}

function confinedFile(cwd: string, path: unknown): boolean {
  if (typeof path !== "string" || nativePathProblem(path, "file path")) return false;
  const target = classifyApprovalPath(cwd, path);
  if (target.outsideProject || !target.canonical || deniedTarget(target)) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function singleFileGrep(input: Record<string, unknown>): input is { path: string; pattern: string } {
  return !onlyKeys(input, ["pattern", "path"], "Grep") && typeof input.pattern === "string" && typeof input.path === "string";
}

function verifiedRead(tool: string, input: Record<string, unknown>, cwd: string): boolean {
  if (tool === "TaskList") return Object.keys(input).length === 0;
  if (tool === "TaskGet") return !onlyKeys(input, ["taskId"], tool) && typeof input.taskId === "string";
  if (tool === "Read") {
    const integer = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    return !onlyKeys(input, ["file_path", "offset", "limit", "pages", "allow_large"], tool) &&
      !optional(input.offset, "offset", integer, "a nonnegative integer") &&
      !optional(input.limit, "limit", integer, "a nonnegative integer") &&
      !optional(input.pages, "pages", value => typeof value === "string" && /^\d+(?:-\d+)?$/.test(value), "a page range") &&
      !optional(input.allow_large, "allow_large", isBool, "a boolean") && confinedFile(cwd, input.file_path);
  }
  // Single-file searches give the SDK no directory tree to traverse or glob to expand.
  if (tool === "Grep") return singleFileGrep(input) && confinedFile(cwd, input.path);
  return false;
}

/** Classify from SDK-provided names and validated inputs. Shell strings carry no verified argv. */
export function policyAction(
  tool: string, input: Record<string, unknown>, cwd: string, mcpServer?: string,
  configuredProtectedPaths: readonly string[] = [], projectRoot?: string,
): ApprovalPolicyAction | undefined {
  const kind = classifyTool(tool);
  if (kind === "file_change") {
    if ("unsupported" in fileOptions(tool, input)) return;
    const path = fileToolPath(input);
    const target = classifyApprovalPath(cwd, path, configuredProtectedPaths);
    const projectTarget = checkoutPathTarget(projectRoot, cwd, path);
    return {
      tool,
      kind: tool === "Write" && !existsSync(path) ? "create" : "edit",
      ...filePolicyTarget(target),
      ...(projectTarget && { projectRuleTarget: filePolicyTarget(projectTarget) }),
      protectedEdit: target.protectedPath || target.regularFileOrNew !== true ||
        (projectTarget !== undefined && (projectTarget.protectedPath || projectTarget.regularFileOrNew !== true)) ||
        (tool === "NotebookEdit" && input.edit_mode === "delete"),
    };
  }
  if (kind === "command") {
    const shellSegments = typeof input.command === "string" ? parseApprovalCommandSegments(input.command) : undefined;
    return { tool, kind: "command", ...(shellSegments && { shellSegments }) };
  }
  const mcpPrefix = mcpServer && `mcp__${mcpServer}__`;
  if (mcpPrefix && tool.startsWith(mcpPrefix) && tool.length > mcpPrefix.length) {
    return { tool, kind: "mcp", mcp: { server: mcpServer, tool: tool.slice(mcpPrefix.length) } };
  }
  const intrinsic = verifiedRead(tool, input, cwd);
  if (tool === "Read" || tool === "Glob" || tool === "Grep" || tool === "LS") {
    const path = tool === "Read" ? input.file_path : input.path;
    const target = typeof path === "string" && normalize(path) !== normalize(cwd) &&
      (tool !== "Read" || !nativePathProblem(path, "file path")) ? classifyApprovalPath(cwd, path) : undefined;
    const targetVerified = target?.resolved === true && (target.outsideProject || target.canonical !== undefined);
    const projectTarget = target && typeof path === "string" ? checkoutPathTarget(projectRoot, cwd, path) : undefined;
    const projectVerified = projectTarget?.resolved === true &&
      (projectTarget.outsideProject || projectTarget.canonical !== undefined);
    const projectGrepCovered = projectTarget !== undefined && projectRoot !== undefined && tool === "Grep" &&
      singleFileGrep(input) && input.path.length > 0 && confinedFile(projectRoot, providerPath(cwd, input.path));
    return {
      tool, kind: intrinsic && targetVerified &&
        (!projectTarget || (projectVerified && !projectTarget.outsideProject && !deniedTarget(projectTarget))) ? "read" : "unknown",
      ...(target && filePolicyTarget({ ...target, outsideProject: targetVerified && target.outsideProject })),
      pathTargetsUnknown: tool === "Read" ? !targetVerified : !intrinsic,
      ...(projectTarget && { projectRuleTarget: {
        ...filePolicyTarget({ ...projectTarget, outsideProject: projectVerified && projectTarget.outsideProject }),
        pathTargetsUnknown: tool === "Read" ? !projectVerified : !intrinsic && !projectGrepCovered,
      } }),
    };
  }
  return { tool, kind: intrinsic ? "read" : "unknown" };
}

/**
 * Claude Bash input is shell source. Record and bind it as `{ shell }`, byte for byte (protocol §3.3,
 * #102): Bosun never splits, parses or runs it.
 */
export function shellCommand(input: Record<string, unknown>): { shell: string } {
  return { shell: typeof input.command === "string" ? input.command : "" };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function truncateUtf8(text: string, limit: number): { text: string; bytes: number; truncated: boolean } {
  const bytes = encoder.encode(text);
  if (bytes.length <= limit) return { text, bytes: bytes.length, truncated: false };
  return { text: decoder.decode(bytes.subarray(0, limit)), bytes: bytes.length, truncated: true };
}

/** Text of a `tool_result` content (string or content blocks). Non-text blocks are summarized by type; raw base64 images are stripped. */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return stripDataImageUris(content);
  if (!Array.isArray(content)) return "";
  return content
    .map((b: unknown) => {
      if (typeof b !== "object" || b === null) return "";
      const block = b as { type?: unknown; text?: unknown };
      if (block.type === "text" && typeof block.text === "string") return stripDataImageUris(block.text);
      return typeof block.type === "string" ? `[${block.type}]` : "";
    })
    .filter((s) => s.length > 0)
    .join("\n");
}

/** UI label only: a lexical, cwd-relative shortening of the native path. It never enters a bind. */
function displayPath(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

/**
 * The file an absolute path reaches, resolved the way the OS does: one component at a time, following symlinks
 * before applying a later `..` (Bun's `realpathSync` collapses `..` lexically first, which is exactly the
 * ambiguity this has to show). A missing tail is appended as written. Null on a symlink loop or an I/O error.
 */
export function physicalPath(path: string): string | null {
  const todo = path.split("/").filter((c) => c.length > 0);
  let cur = "/";
  let hops = 0;
  while (todo.length > 0) {
    const c = todo.shift()!;
    if (c === ".") continue;
    if (c === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, c);
    let link: string | null = null;
    try {
      if (lstatSync(next).isSymbolicLink()) link = readlinkSync(next);
    } catch (error) {
      if ((error as { code?: unknown }).code !== "ENOENT") return null;
      return join(next, ...todo); // the rest does not exist yet (e.g. a new file)
    }
    if (link === null) {
      cur = next;
      continue;
    }
    if (++hops > 40) return null;
    todo.unshift(...link.split("/").filter((x) => x.length > 0));
    if (isAbsolute(link)) cur = "/";
  }
  return cur;
}

/**
 * The real file a native path reaches, when it is not where the display label says (a symlink, `..` after a
 * symlink). Display only, so the card can show the actual target; the bind uses the exact native string.
 */
function displayTarget(path: string, label: string, cwd: string, captured?: string): string | undefined {
  if (!isAbsolute(path)) return undefined;
  const resolved = captured ?? physicalPath(path);
  if (resolved === null) return undefined;
  const implied = isAbsolute(label) ? label : join(physicalPath(cwd) ?? cwd, label);
  return resolved === implied ? undefined : resolved;
}

function lines(prefix: "-" | "+", text: string): string {
  if (text.length === 0) return "";
  return `${text
    .split("\n")
    .map((l) => prefix + l)
    .join("\n")}\n`;
}

function hunk(oldText: string, newText: string): string {
  return `@@\n${lines("-", oldText)}${lines("+", newText)}`;
}

export interface FileChange {
  /** Display label (cwd-relative when inside the project). */
  path: string;
  /** The resolved file, present only when it differs from what `path` suggests (symlinks). */
  target?: string;
  kind: "add" | "update";
  diff: string;
  diffTruncated?: true;
  additions?: number;
  deletions?: number;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

interface FullChange {
  /** The exact path string the tool receives; this, not the label, is what an approval binds. */
  nativePath: string;
  path: string;
  target: string | undefined;
  kind: FileChange["kind"];
  /** Untruncated diff; its hash is what an approval binds. */
  diff: string;
}

export function fileToolPath(input: Record<string, unknown>): string {
  return str(input.file_path) || str(input.notebook_path);
}

function fullChanges(tool: string, input: Record<string, unknown>, cwd: string, resolved?: string): FullChange[] {
  const rawPath = fileToolPath(input);
  let kind: FileChange["kind"] = "update";
  let diff: string;
  switch (tool) {
    case "Edit":
      diff = hunk(str(input.old_string), str(input.new_string));
      break;
    case "MultiEdit": {
      const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [];
      diff = edits.map((e) => hunk(str(e.old_string), str(e.new_string))).join("");
      break;
    }
    case "Write":
      kind = rawPath && existsSync(rawPath) ? "update" : "add";
      diff = hunk("", str(input.content));
      break;
    default: // NotebookEdit
      diff = hunk("", str(input.new_source));
  }
  const path = displayPath(rawPath, cwd);
  const header = `--- ${kind === "add" ? "/dev/null" : `a/${path}`}\n+++ b/${path}\n`;
  return [{ nativePath: rawPath, path, target: displayTarget(rawPath, path, cwd, resolved), kind, diff: header + diff }];
}

/** `file_change.data.changes` (display; diffs capped at 64 KiB) from an Edit / MultiEdit / Write / NotebookEdit input. */
export function fileChanges(tool: string, input: Record<string, unknown>, cwd: string, resolved?: string, includeStats = false): FileChange[] {
  return fullChanges(tool, input, cwd, resolved).map((c) => {
    const t = truncateUtf8(c.diff, OUTPUT_LIMIT);
    return {
      path: includeStats ? visibleApprovalText(c.path) : c.path,
      ...(c.target !== undefined ? { target: includeStats ? visibleApprovalText(c.target) : c.target } : {}),
      kind: c.kind,
      diff: t.text,
      ...(includeStats && approvalDiffStats(c.diff)),
      ...(t.truncated ? { diffTruncated: true as const } : {}),
    };
  });
}

/** Bash input fields that only describe the call; every other field may change what runs (timeout, sandbox flags …). */
const BASH_NOT_OPTIONS = new Set(["command", "description"]);

function bashOptions(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([k]) => !BASH_NOT_OPTIONS.has(k)));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function onlyKeys(input: Record<string, unknown>, allowed: readonly string[], where: string): string | null {
  const extra = Object.keys(input).filter((k) => !allowed.includes(k));
  return extra.length > 0 ? `unsupported field ${extra.map((k) => JSON.stringify(k)).join(", ")} in ${where}` : null;
}

function needString(v: unknown, field: string): string | null {
  return typeof v === "string" ? null : `${field} must be a string`;
}

function optional(v: unknown, field: string, ok: (v: unknown) => boolean, expected: string): string | null {
  return v === undefined || ok(v) ? null : `${field} must be ${expected}`;
}

const isBool = (v: unknown) => typeof v === "boolean";
const oneOf = (...values: string[]) => (v: unknown) => typeof v === "string" && values.includes(v);

/**
 * Why a native file path cannot be bound safely, or null. The bind carries the exact string the tool receives
 * and never resolves it, so the string itself must be unambiguous for the person approving it: absolute,
 * already in normal form (no `.`/`..` segments, `//` or trailing `/`, which the OS resolves after symlinks
 * while a lexical label would not), and NFC (NFC/NFD forms render alike but can name different files).
 * Case is not folded: on a case-insensitive volume two spellings of one file get different binds, which is
 * safe (an approval never covers a string it was not computed for).
 */
function nativePathProblem(path: unknown, field: string): string | null {
  if (typeof path !== "string" || !isAbsolute(path)) return `${field} must be an absolute path`;
  if (path.includes("\0")) return `${field} must not contain NUL`;
  if (normalize(path) !== path || (path.length > 1 && path.endsWith("/"))) return `${field} must be normalized (no ".", "..", "//" or trailing "/")`;
  if (path.normalize("NFC") !== path) return `${field} must be NFC-normalized`;
  return null;
}

/**
 * The execution-affecting fields of a file tool call besides its path and the text the diff shows, or the
 * reason Bosun cannot bind its exact effect. Every input field must be known and well typed; an unknown
 * field or a malformed value declines the call instead of being dropped from the bind (#89 review).
 * Absent optional fields stay `null`: Bosun does not assume the runtime's defaults.
 */
function fileOptions(tool: string, input: Record<string, unknown>): { options: Record<string, unknown> } | { unsupported: string } {
  const pathField = tool === "NotebookEdit" ? "notebook_path" : "file_path";
  const path = input[pathField];
  let problem = nativePathProblem(path, pathField);
  let options: Record<string, unknown> = {};
  switch (tool) {
    case "Edit":
      problem ??=
        onlyKeys(input, ["file_path", "old_string", "new_string", "replace_all"], tool) ??
        needString(input.old_string, "old_string") ??
        needString(input.new_string, "new_string") ??
        optional(input.replace_all, "replace_all", isBool, "a boolean");
      options = { replace_all: input.replace_all ?? null };
      break;
    case "MultiEdit": {
      problem ??= onlyKeys(input, ["file_path", "edits"], tool);
      const edits = input.edits;
      if (!Array.isArray(edits) || edits.length === 0) {
        problem ??= "edits must be a non-empty array";
        break;
      }
      edits.forEach((e: unknown, i) => {
        const where = `edits[${i}]`;
        problem ??= isRecord(e)
          ? (onlyKeys(e, ["old_string", "new_string", "replace_all"], where) ??
            needString(e.old_string, `${where}.old_string`) ??
            needString(e.new_string, `${where}.new_string`) ??
            optional(e.replace_all, `${where}.replace_all`, isBool, "a boolean"))
          : `${where} must be an object`;
      });
      // Count and order of the edits, and each edit's replace_all; the strings are covered by the diff.
      options = { edits: edits.map((e: unknown) => ({ replace_all: isRecord(e) ? (e.replace_all ?? null) : null })) };
      break;
    }
    case "Write":
      problem ??= onlyKeys(input, ["file_path", "content"], tool) ?? needString(input.content, "content");
      break;
    case "NotebookEdit":
      problem ??=
        onlyKeys(input, ["notebook_path", "new_source", "cell_id", "cell_type", "edit_mode"], tool) ??
        needString(input.new_source, "new_source") ??
        optional(input.cell_id, "cell_id", (v) => typeof v === "string", "a string") ??
        optional(input.cell_type, "cell_type", oneOf("code", "markdown"), '"code" or "markdown"') ??
        optional(input.edit_mode, "edit_mode", oneOf("replace", "insert", "delete"), '"replace", "insert" or "delete"');
      options = { cell_id: input.cell_id ?? null, cell_type: input.cell_type ?? null, edit_mode: input.edit_mode ?? null };
      break;
    default:
      problem = `unknown file tool ${tool}`;
  }
  return problem ? { unsupported: `${tool}: ${problem}` } : { options };
}

export type ApprovalType = "command" | "file_change" | "tool";

/**
 * The typed `action` an approval binds (protocol §3.3 table, #102). Only what changes what runs:
 * - command: `{ command: { shell }, cwd, options }` (the description is a UI hint and stays out);
 * - file_change: `{ tool, changes: [{ path, kind, diffSha256 }], grantRoot, options }`: the native operation
 *   (Edit / MultiEdit / Write / NotebookEdit), the exact native path string (unresolved, never the display
 *   label; see `nativePathProblem`), the hash of the full diff, and every other execution-affecting
 *   field (Edit `replace_all`; MultiEdit per-edit `replace_all`, in order; NotebookEdit `cell_id`,
 *   `cell_type`, `edit_mode`). A file tool input with unknown or malformed fields is `unsupported` and must
 *   be declined: Bosun cannot bind its exact effect;
 * - tool: `{ server, name, input }` (the complete SDK tool input).
 */
export function approvalAction(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  diffHash: (diff: string) => string,
): { type: ApprovalType; action: Record<string, unknown> } | { unsupported: string } {
  const kind = classifyTool(toolName);
  if (kind === "command") {
    return { type: "command", action: { command: shellCommand(input), cwd, options: bashOptions(input) } };
  }
  if (kind === "file_change") {
    const op = fileOptions(toolName, input);
    if ("unsupported" in op) return op;
    // `path` is the exact native string the SDK passes to the tool, never the display label or a resolved path.
    const changes = fullChanges(toolName, input, cwd).map((c) => ({ path: c.nativePath, kind: c.kind, diffSha256: diffHash(c.diff) }));
    return { type: "file_change", action: { tool: toolName, changes, grantRoot: cwd, options: op.options } };
  }
  const { server, name } = splitToolName(toolName);
  return { type: "tool", action: { server, name, input } };
}

const PLAN_STATUS: Record<string, string> = { pending: "pending", in_progress: "running", completed: "completed" };

/** `plan.data.steps` from TodoWrite input. */
export function planSteps(input: Record<string, unknown>): { text: string; status: string }[] {
  const todos = Array.isArray(input.todos) ? (input.todos as Record<string, unknown>[]) : [];
  return todos.map((t) => ({ text: str(t.content), status: PLAN_STATUS[str(t.status)] ?? "pending" }));
}

const accountLimitText = /\byou(?:['’]ve| have) hit your (?:weekly |usage )?limit\b/i;

function claudeLimit(text: string, known: UsageLimit | undefined, account: string | undefined, now: number): UsageLimit {
  return usageLimit(account, known?.window, known?.resetAt ?? (accountLimitText.test(text) || known?.window.kind === "five_hour" || known?.window.kind === "weekly"
    ? parseResetTime(text, now) : null));
}

export function failureFromAssistantError(error: SDKAssistantMessageError, message: string,
  known: UsageLimit | undefined, account: string | undefined, now: number): Failure {
  switch (error) {
    case "authentication_failed":
    case "oauth_org_not_allowed":
    case "account_on_hold":
    case "verification_required":
    case "cloud_credential_error":
      return { class: "runtime_unavailable", retryable: false, message: "Claude authentication unavailable" };
    case "billing_error":
      return usageLimit(account, undefined, null, false);
    case "rate_limit":
      return claudeLimit(message, known, account, now);
    case "overloaded":
    case "server_error":
      return { class: "provider_error", retryable: true, message: "Claude provider failed" };
    case "invalid_request":
    case "model_not_found":
      return { class: "validation_error", retryable: false, message: "Claude rejected the request" };
    case "max_output_tokens":
      return { class: "provider_error", retryable: false, message: "Claude reached the output token limit" };
    default:
      return { class: "unknown", retryable: false, message: "Claude reported an error" };
  }
}

export function failureFromResult(result: SDKResultMessage, known: UsageLimit | undefined, account: string | undefined, now: number): Failure {
  if (result.subtype === "error_max_budget_usd") return usageLimit(account, undefined, null, false);
  const detail = result.subtype === "success" ? result.result : (result.errors ?? []).join("\n");
  if (known || accountLimitText.test(detail) || /\b(?:session limit|rate limit (?:reached|exceeded))\b/i.test(detail)) {
    return claudeLimit(detail, known, account, now);
  }
  return { class: "provider_error", retryable: result.subtype === "success" || result.subtype === "error_during_execution",
    message: "Claude returned an error result" };
}

export function failureFromThrow(error: unknown): Failure {
  const detail = error as { code?: unknown; status?: unknown } | null;
  if (detail?.code === "ENOENT") return { class: "runtime_unavailable", retryable: false, message: "Unable to start Claude Code" };
  if (detail?.code === "EACCES") return { class: "permission_error", retryable: false, message: "Claude executable access denied" };
  if (typeof detail?.status === "number") return httpFailure(detail.status);
  return { class: "transport_error", retryable: true, message: "Claude Code connection failed" };
}

/** One question of a `question` item (protocol §3.3, PR #99). */
export interface QuestionDef {
  id: string;
  header: string | null;
  prompt: string;
  multiSelect: boolean;
  allowOther: boolean;
  options: { label: string; description: string | null; recommended: boolean; preview: string | null }[];
}

/** `question.data.questions` from AskUserQuestion input (1–4 questions; "Other" is always offered). */
export function questionsFromInput(input: Record<string, unknown>): QuestionDef[] {
  const raw = Array.isArray(input.questions) ? (input.questions as Record<string, unknown>[]) : [];
  return raw.map((q, i) => ({
    id: `q${i + 1}`,
    header: str(q.header) || null,
    prompt: str(q.question),
    multiSelect: q.multiSelect === true,
    allowOther: true,
    options: (Array.isArray(q.options) ? (q.options as Record<string, unknown>[]) : []).map((o) => ({
      label: str(o.label),
      description: str(o.description) || null,
      recommended: false,
      preview: str(o.preview) || null,
    })),
  }));
}

/** Validate a signed answer against the questions; returns an error message or null. */
export function checkAnswer(questions: readonly QuestionDef[], answer: Readonly<Record<string, QuestionAnswer>>): string | null {
  const ids = new Set(questions.map((q) => q.id));
  for (const key of Object.keys(answer)) if (!ids.has(key)) return `unknown question ${key}`;
  for (const q of questions) {
    const a = answer[q.id];
    if (!a) return `missing answer for ${q.id}`;
    if (!Array.isArray(a.selected) || a.selected.some((s) => typeof s !== "string")) return `selected must be strings (${q.id})`;
    const labels = new Set(q.options.map((o) => o.label));
    if (a.selected.some((s) => !labels.has(s))) return `selected option not offered (${q.id})`;
    if (new Set(a.selected).size !== a.selected.length) return `duplicate selection (${q.id})`;
    if (!q.multiSelect && a.selected.length > 1) return `single choice only (${q.id})`;
    if (a.other !== null && (typeof a.other !== "string" || !q.allowOther)) return `other not allowed (${q.id})`;
    if (a.note !== null && typeof a.note !== "string") return `note must be a string (${q.id})`;
    if (a.selected.length === 0 && !a.other) return `no answer (${q.id})`;
  }
  return null;
}

/** AskUserQuestion `answers` (keyed by question text) and `annotations` for `updatedInput`. */
export function claudeAnswers(
  questions: readonly QuestionDef[],
  answer: Readonly<Record<string, QuestionAnswer>>,
): { answers: Record<string, string>; annotations: Record<string, { notes: string }> } {
  const answers: Record<string, string> = {};
  const annotations: Record<string, { notes: string }> = {};
  for (const q of questions) {
    const a = answer[q.id]!;
    answers[q.prompt] = [...a.selected, ...(a.other ? [a.other] : [])].join(", ");
    if (a.note) annotations[q.prompt] = { notes: a.note };
  }
  return { answers, annotations };
}

/** The stricter of two Bosun modes (hard rule 4: permissions only narrow). */
export function stricterMode(a: BosunMode, b: BosunMode): BosunMode {
  return effectiveMode(a, b);
}

/** Modes a plan_review may offer under a limit. */
export function modesUpTo(cap: BosunMode): BosunPermissionMode[] {
  return PERMISSION_MODES.filter(mode => effectiveMode(mode, cap) === mode);
}

const PERMISSION_RANK: Record<PermissionMode, number> = {
  plan: 0,
  dontAsk: 0,
  default: 1,
  acceptEdits: 2,
  auto: 3,
  bypassPermissions: 4,
};

/** Whether a Claude permission mode stays within a Bosun mode (`plan` is read-only planning). */
export function permissionWithin(permission: PermissionMode, mode: BosunMode): boolean {
  const ceiling = mode === "read_only" ? "dontAsk" : permissionModeFor(mode);
  return PERMISSION_RANK[permission] <= PERMISSION_RANK[ceiling];
}

export function permissionModeFor(mode: BosunMode): PermissionMode {
  // Full access still honors signed ask and deny rules through PreToolUse and canUseTool.
  return mode === "auto" || mode === "auto_edit" ? "acceptEdits" : "default";
}
