// What the runtime's non-message records look like in the thread (Desktop-Interactions, Desktop-Thread):
// a command or tool call is one tool-call row (status, what it did, short arguments), a notice,
// an error or a compaction is a status line, a question is the question card. Nothing here
// invents data: a field the record lacks stays absent, and nothing is logged.
import { isBlobId, isStorageId, MAX_BLOB_PLAINTEXT_BYTES } from "@bosun/crypto";
import { terminalOutput, type RecordBody } from "@bosun/protocol";
import { knownNotice, noticeLineText, plainNoticeText, presentNotice } from "./notice-codes";
import { forkNoticeOf } from "./thread-fork";
import { reviewableChanges, truncatedChangeField } from "./live-diff-notes";
import { plainValue } from "./network-host";
import { builtinTool, isImageGeneration, toolLabel } from "./tool-labels";
import { formatDuration, toolKind } from "./tool-run";
import { redact, stepApp, stepAppOf, stepArgs, stepFailure, stepResult, stepTitle } from "./tool-steps";
import type { Attachment, FileChangeRow, NoticeItem, Question, QuestionAnswer, QuestionItem, ToolCall, WorkLogItem } from "./types";
import { recordTraits } from "./runtime-registry";

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value : "";
const scalar = (value: unknown) =>
  typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;
const activeStatus = (body: RecordBody) => ["pending", "running", "waiting"].includes(body.status);
const grouped = (n: number) => Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** Output a command row keeps: the record holds at most 64 KiB itself (the rest is behind 查看终端输出), and the row only
 * refers to that string. The row draws its head and offers the rest only because it really is here. */
const OUTPUT_LIMIT = 65_536;
/** A tool call's output is rebuilt as `k: v` lines, a new string per row, so it stays short. */
const TOOL_OUTPUT_LIMIT = 4_000;

function callStatus(body: RecordBody, exitCode: number | undefined): ToolCall["status"] {
  if (activeStatus(body)) return "running";
  if (body.status === "completed") return exitCode === undefined || exitCode === 0 ? "ok" : "failed";
  return body.status === "interrupted" || body.status === "cancelled" ? "interrupted" : "failed";
}

/** `k: v` lines of an object's top-level plain values; nested values are left out, never dumped as JSON. `clipped` says the text was cut here (the record has more). */
function readable(value: unknown): { text: string; clipped: boolean } | undefined {
  const full = typeof value === "string" ? (value.trim() ? value : undefined) : (() => {
    const lines = Object.entries(object(value)).flatMap(([key, entry]) => {
      const shown = scalar(entry);
      return shown === undefined ? [] : [`${key}: ${shown}`];
    });
    return lines.length ? lines.join("\n") : undefined;
  })();
  return full === undefined ? undefined : { text: clip(full, TOOL_OUTPUT_LIMIT), clipped: full.length > TOOL_OUTPUT_LIMIT };
}

/** The duration a record carries, as the row's text; none when it carries none. */
const durationText = (data: RecordBody["data"]) => formatDuration(data.durationMs);

/** The most of a command that a row names: one line, cut. */
const COMMAND_LINE = 120;
/** The most of the runtime's own description of a step that a row names. */
const DESCRIPTION_LINE = 120;

/** A command as ONE line for a row: the first line that says something, trimmed and cut, and marked when more follows (a heredoc or
 * a script written over several lines is never drawn whole). The exact source stays in the record. */
export function commandLine(shell: string, maskToolInput = false): string {
  const lines = shell.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const line = plainValue(lines[0] ?? "");
  // Redact the whole first line before clipping. A partial token might no longer match.
  const first = maskToolInput ? redact(line, COMMAND_LINE) : clip(line, COMMAND_LINE);
  return lines.length > 1 && !first.endsWith("…") ? `${first} …` : first;
}

/** What the runtime itself says a command does, when it says: Claude's Bash `description`, or what Codex parsed the command to (a
 * single read, search or listing). Untrusted agent text: one plain line, cut. Absent when the record carries neither. */
export function commandDescription(data: RecordBody["data"]): string | undefined {
  const given = text(data.description).trim();
  if (given) return clip(plainValue(given), DESCRIPTION_LINE) || undefined;
  const actions = Array.isArray(data.commandActions) ? data.commandActions : [];
  const only = actions.length === 1 ? object(actions[0]) : undefined;
  if (!only) return undefined;
  const base = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;
  const type = text(only.type);
  if (type === "read") {
    const name = clip(plainValue(text(only.name) || base(text(only.path))), 60);
    return name ? `读取 ${name}` : undefined;
  }
  if (type === "search") return text(only.query) ? `搜索「${clip(plainValue(text(only.query)), 60)}」` : "搜索";
  if (type === "listFiles") return `列出 ${clip(plainValue(base(text(only.path)) || "当前目录"), 60)}`;
  return undefined;
}

export function recordAttachments(data: RecordBody["data"]): Attachment[] {
  return Array.isArray(data.attachments) ? data.attachments.map(value => {
    const a = object(value);
    const { id: attId, name: attName, mime, size, blob, fileKey, storageId, width, height } = a;
    const hasStorageId = storageId !== undefined;
    const validStorageId = !hasStorageId || isStorageId(storageId);
    const readable = typeof attId === "string" && typeof attName === "string" && typeof mime === "string" &&
      typeof size === "number" && Number.isSafeInteger(size) && size >= 0 && size <= MAX_BLOB_PLAINTEXT_BYTES &&
      isBlobId(blob) && isBlobId(fileKey) && validStorageId;
    return {
      name: text(attName),
      size: typeof size === "number" ? `${size} B` : "",
      ...(typeof size === "number" && Number.isSafeInteger(size) && size >= 0 && { bytes: size }),
      ...(typeof width === "number" && Number.isSafeInteger(width) && width > 0 && { width }),
      ...(typeof height === "number" && Number.isSafeInteger(height) && height > 0 && { height }),
      ...(readable && { attachmentId: attId, mime }),
      ...(hasStorageId && validStorageId && { storageId: storageId as string }),
      ...(hasStorageId && !validStorageId && { unsupportedStorage: true }),
    };
  }) : [];
}

/** A `command` record as one row: "运行 `cmd`", its exit code (when not zero) and duration on the right. A command the runtime
 * described is that description, the command itself one line under it when the row opens.
 * `shell` is the command as display text. */
export function commandRow(body: RecordBody, shell: string): WorkLogItem {
  const { item: id, data } = body;
  const exitCode = typeof data.exitCode === "number" && Number.isSafeInteger(data.exitCode) ? data.exitCode : undefined;
  const status = callStatus(body, exitCode);
  const output = terminalOutput(body);
  const shown = shell || "终端命令";
  const description = commandDescription(data);
  // A single native ripgrep search exits 1 when nothing matched. Keep the
  // original exit code in details. Pipelines and diagnostics remain failures.
  const action = Array.isArray(data.commandActions) && data.commandActions.length === 1 ? object(data.commandActions[0]) : null;
  const search = text(action?.command);
  const noMatches = status === "failed" && exitCode === 1 && action?.type === "search" &&
    /^(?:[\w./-]+\/)?rg\s/.test(search) && !/[|;&`$<>\r\n]/.test(search.replace(/'[^']*'/g, "")) &&
    data.outputBytes === 0 && !output?.text && !data.outputTruncated;
  const attachments = recordAttachments(data);
  return {
    kind: "worklog", id, toolCall: true, summary: shown, steps: [],
    ...(output?.text && { terminalOutput: true }),
    call: {
      id, status: noMatches ? "ok" : status, kind: "shell", summary: "运行 ", code: commandLine(shown), duration: durationText(data),
      ...(description && { description }),
      ...(noMatches && { noMatches: true as const, output: "未找到匹配项 · 退出码 1" }),
      ...(exitCode !== undefined && { exitCode }),
      ...(output?.text && { output: clip(output.text, OUTPUT_LIMIT), terminalOutput: true,
        ...((output.truncated || output.text.length > OUTPUT_LIMIT) && { outputTruncated: true }) }),
      ...(attachments.length && { attachments }),
    },
  };
}

/** A `tool_call` record as one row: "berth.deploy · service: relay", or "读取 README.md" for a built-in tool. */
export function toolCallRow(body: RecordBody): WorkLogItem {
  const { item: id, data } = body;
  const name = toolLabel(text(data.server), text(data.name), data.input) || text(data.summary) || "工具调用";
  // A built-in tool reads as a verb and its target ("读取 README.md"); its target is the argument.
  const built = builtinTool(text(data.server), text(data.name), data.input);
  const input = object(data.input);
  const path = built ? text(input.file_path) || text(input.path) || text(input.notebook_path) : "";
  const args = built ? [] : Object.entries(object(data.input)).flatMap(([key, value]) => {
    const shown = scalar(value);
    return shown === undefined || !shown.trim() ? [] : [redact(`${key}: ${clip(shown.replace(/\s+/g, " "), 32)}`, 80)];
  }).slice(0, 2);
  const status = callStatus(body, undefined);
  // A browser or computer-use step: one line (what the runtime gave it, or derived from its tool and target), its arguments
  // from an allowlist and its result's text (only for a tool the table says is a step; a plain MCP tool's result is as before).
  const app = stepApp(text(data.server), text(data.name));
  // A step's result is hidden but for a short status (stepResult), and a failed step says "步骤失败" with its error's words only
  // through the redactor (stepFailure); the error of any other tool is shown as before.
  const output = app
    ? readable(status === "failed" ? stepFailure(data.error ?? data.output) : stepResult(text(data.name), data.output))
    : readable(data.output) ?? (status === "failed" ? readable(data.error) : undefined);
  const title = app ? stepTitle(text(data.server), text(data.name), data.input) : undefined;
  const stepArgRows = app ? stepArgs(data.input) : [];
  const attachments = recordAttachments(data);
  // Keep the same image block from generation through completion, including old records without an attachment.
  const generated = isImageGeneration(text(data.server), text(data.name));
  const prompt = generated ? clip(plainValue(text(input.prompt)), 2_000) : "";
  const progress = status === "running" ? clip(plainValue(text(data.progress)), DESCRIPTION_LINE) : "";
  const afterParts = [...args, ...(progress ? [progress] : [])];
  return {
    kind: "worklog", id, toolCall: true, summary: title ?? name, steps: [],
    call: {
      id, status, kind: toolKind(text(data.server), text(data.name)), summary: title ?? name,
      ...(afterParts.length && !app && { after: ` · ${afterParts.join("，")}` }), duration: durationText(data),
      ...(progress && app && { description: progress }),
      ...(app && { app: stepAppOf(data.output) ?? app, ...(title && { title }), ...(stepArgRows.length && { args: stepArgRows }) }),
      ...(built?.target && { verb: built.verb, target: built.target }),
      ...(path && { path }),
      ...(output && { output: output.text, ...(output.clipped && { outputTruncated: true }) }),
      ...(attachments.length && { attachments }),
      ...(generated && { generatedImage: { ...(prompt && { prompt }) } }),
    },
  };
}

export const errorTitles: Record<string, string> = {
  provider_error: "模型服务出错",
  transport_error: "与运行时的连接中断",
  permission_error: "没有权限",
  validation_error: "请求无效",
  runtime_unavailable: "运行时不可用",
  unknown: "出错了",
};

/** A `notice`, BY CODE (data/notice-codes.ts): the Chinese copy of a code the daemon emits, as a quiet line or a card; the
 * record's own English text is shown only for a code the table does not know. Usage-limit notices are the limit rows' (§5.7). */
export function noticeRow(body: RecordBody): NoticeItem | undefined {
  const { item: id, data } = body;
  const code = text(data.code);
  try {
    const shown = presentNotice(data);
    if (shown.form === "hidden") return;
    const quiet = shown.form === "line";
    const fork = forkNoticeOf(data);
    return { kind: "notice", id, ...(body.run && { run: body.run }), tone: shown.tone, icon: shown.icon, ...(fork && { fork }), title: quiet ? noticeLineText(shown) : shown.title,
      body: quiet ? "" : shown.body, ...(quiet && { quiet: true as const }), ...(shown.tone === "warning" && code && { code }) };
  } catch {
    // One bad record must not break the thread's rows: it is the unknown-code card, its text as plain text.
    const message = plainNoticeText(data.text);
    return message ? { kind: "notice", id, tone: "neutral", icon: "stop", title: message, body: "" } : undefined;
  }
}

/** An `error`: a red status line with the runtime's message. A usage limit is a pause, drawn by the limit rows. */
export function errorRow(body: RecordBody): NoticeItem | undefined {
  const { item: id, data } = body;
  const failure = text(data.class);
  if (failure === "usage_limit") return;
  // A writer's own error (the daemon's `runtime_unavailable`) names a code and has no class: the code's copy, not "出错了".
  const coded = failure ? undefined : knownNotice(data);
  if (coded) return coded.form === "hidden" ? undefined : { kind: "notice", id, tone: coded.tone, icon: coded.icon, title: coded.title, body: coded.body };
  const message = text(data.message);
  // The run went on, so it is not a failure.
  if (data.willRetry === true) return { kind: "notice", id, tone: "neutral", icon: "stop", title: "运行时遇到临时错误，已自动重试", body: message };
  return { kind: "notice", id, tone: "danger", icon: "alert", title: (Object.hasOwn(errorTitles, failure) ? errorTitles[failure] : undefined) ?? errorTitles.unknown!, body: message };
}

/** A `compaction`: "上下文已压缩", with the token counts the record carries. */
export function compactionRow(body: RecordBody): NoticeItem {
  const { item: id, data } = body;
  if (activeStatus(body)) return { kind: "notice", id, tone: "info", icon: "spinner", title: "正在压缩上下文", body: "" };
  const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const before = count(data.beforeTokens);
  const after = count(data.afterTokens);
  return {
    kind: "notice", id, tone: "neutral", icon: "stop", title: "上下文已压缩",
    body: before !== undefined && after !== undefined
      ? `上下文从约 ${grouped(before)} 个 token 压缩到 ${grouped(after)}，原始记录仍可查看。` : "原始记录仍可查看。",
  };
}

const interruption: Record<string, string> = {
  skipped: "已跳过，智能体没有等这个回答就继续了。",
  expired: "提问已过期，没有收到回答。",
  runtime_restarted: "运行时重启过，这个提问已失效。",
};

/** A `question`: asked questions with the options the record lists. A record without options is a
 * card with the question text only (the card has no buttons then); with no readable question it is
 * not a question card at all. */
export function questionRow(body: RecordBody): QuestionItem | undefined {
  const { item: id, data } = body;
  // The T3 importer uses these stable IDs and stores settled history without a live bind.
  const t3 = body.status === "completed" && data.bind === undefined && /^itm_t3[a-z2-7]{26}$/.test(id)
    && /^req_t3[a-z2-7]{26}$/.test(text(data.request));
  const questions: Question[] = (Array.isArray(data.questions) ? data.questions : []).flatMap((value, index) => {
    const question = object(value);
    const prompt = text(question.prompt) || (t3 ? text(question.question) : "") || text(question.header);
    if (!prompt.trim()) return [];
    const options = (Array.isArray(question.options) ? question.options : []).flatMap(entry => {
      const option = object(entry);
      const label = text(option.label) || (t3 ? text(entry) : "");
      if (!label) return [];
      return [{
        label,
        ...(text(option.description) && { description: text(option.description) }),
        ...(option.recommended === true && { recommended: true }),
        ...(text(option.preview) && { preview: text(option.preview) }),
      }];
    });
    return [{
      id: text(question.id) || `q${index + 1}`, header: text(question.header), prompt,
      multiSelect: question.multiSelect === true, allowOther: question.allowOther === true, options,
    }];
  });
  if (!questions.length) return;
  const stored = object(data.answer);
  const promptCounts = new Map<string, number>();
  if (t3) {
    for (const { prompt } of questions) promptCounts.set(prompt, (promptCounts.get(prompt) ?? 0) + 1);
  }
  const answer: QuestionAnswer = Object.fromEntries(questions.flatMap(({ id, prompt, options }) => {
    const entry = object(Object.hasOwn(stored, id) ? stored[id] : undefined);
    const selected = Array.isArray(entry.selected)
      ? entry.selected.filter((label): label is string => typeof label === "string" && !!label.trim()) : [];
    const other = text(entry.other);
    if (selected.length || other.trim()) return [[id, { selected, other: other.trim() ? other : null }]];
    // Old T3 imports carried the answer as a string keyed by the exact question text.
    const legacy = promptCounts.get(prompt) === 1 && Object.hasOwn(stored, prompt) ? text(stored[prompt]) : "";
    if (!legacy.trim()) return [];
    return [[id, options.some(option => option.label === legacy)
      ? { selected: [legacy], other: null } : { selected: [], other: legacy }]];
  }));
  // Codex's async question is attached to a completed message. There is no waiting RPC.
  const state = activeStatus(body) ? "waiting" : body.status === "declined" ? "declined"
    : body.status !== "completed" ? "skipped" : Object.keys(answer).length ? "answered" : "unanswered";
  return {
    kind: "question", id, machine: "", runtime: "", questions, state,
    ...(state === "answered" && { answer }),
    ...(state === "waiting" && data.declinable === true && { declinable: true }),
    ...(state === "unanswered" && data.delivery === "follow_up" && { note: "这不是答题卡：在输入框发送的内容会作为一条新消息发给智能体。" }),
    ...(state === "declined" && { note: "你选择了不回答" }),
    ...(state === "skipped" && { note: (Object.hasOwn(interruption, text(data.reason)) ? interruption[text(data.reason)] : undefined) ?? "已跳过。" }),
  };
}

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** Added and removed lines of one change, counted from its diff text; undefined when they cannot be told. */
function lineCounts(diff: unknown, kind: FileChangeRow["kind"], truncated: boolean, nativeAdd: boolean):
  { added: number; removed: number } | undefined {
  if (typeof diff !== "string" || truncated || (nativeAdd && diff.includes("\0"))) return;
  const rows = diff.split(/\r?\n/);
  if (rows.at(-1) === "") rows.pop();
  if (nativeAdd) return { added: rows.length, removed: 0 };
  const first = rows.findIndex(row => row.startsWith("@@"));
  if (first === -1) {
    // A new or deleted file may carry its content without a unified-diff header.
    if (kind === "update") return;
    return kind === "add" ? { added: rows.length, removed: 0 } : { added: 0, removed: rows.length };
  }
  let added = 0;
  let removed = 0;
  for (const row of rows.slice(first)) {
    if (row.startsWith("+")) added++;
    else if (row.startsWith("-")) removed++;
  }
  return { added, removed };
}

/** A `file_change` record: one row per changed file, with its name and +added −removed. A record that
 * names no file is one row that opens the file panel. Nothing here is logged. */
export function fileChangeRow(body: RecordBody): WorkLogItem {
  const { item: id, data } = body;
  const status: FileChangeRow["status"] = activeStatus(body) ? "running"
    : body.status === "completed" ? "ok" : body.status === "interrupted" || body.status === "cancelled" ? "interrupted" : "failed";
  const diffs = reviewableChanges(body);
  const files = (Array.isArray(data.changes) ? data.changes : []).flatMap((value, index): FileChangeRow[] => {
    const change = object(value);
    const path = text(change.path);
    if (!path) return [];
    const nativeKind = typeof change.kind === "string" ? change.kind : text(object(change.kind).type);
    const kind = nativeKind === "add" || nativeKind === "delete" ? nativeKind : "update";
    const target = text(change.movePath);
    const diff = diffs.find(entry => entry.index === index);
    const truncated = change.diffTruncated === true || truncatedChangeField(body, index, "diff", "kind", "path", "movePath", "target");
    const counts = diff ? {
      added: diff.diff.lines.filter(line => line.type === "add").length,
      removed: diff.diff.lines.filter(line => line.type === "del").length,
    } : lineCounts(change.diff, kind, truncated, !!recordTraits(body.native?.provider).addDiffIsContent && kind === "add");
    return [{
      item: id, index, path, name: baseName(path), kind, status, ...(truncated && { truncated: true }),
      ...(!change.target && !target && !truncatedChangeField(body, index, "path") && { previewPath: path }),
      ...(target && target !== path && { moved: baseName(target) }),
      ...counts, ...(diff && { diff }),
    }];
  });
  const rows: FileChangeRow[] = files.length ? files : [{ item: id, index: 0, path: "", name: "", kind: "update", status }];
  return { kind: "worklog", id, summary: files.length ? files.map(file => file.path).join(" ") : "修改了文件", steps: [], files: rows,
    ...(diffs.length && { diffs }) };
}
