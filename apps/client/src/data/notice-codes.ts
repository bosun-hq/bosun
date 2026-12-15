// How a `notice` is shown, BY CODE (docs/protocol.md §3.3). The daemon writes an English `text` next to each `code`; the
// timeline must not show it: every code the daemon emits has Chinese copy here, and the copy is fixed text plus, at most, a
// STRUCTURED field of the record (`reason`, `workspace`, `freedBytes`), never the record's own `text`, so a runtime cannot put
// words into a known notice. Pure TypeScript with no nsh, so the table, the timeline rows (data/record-rows.ts, desktop and iPhone
// alike) and any text that echoes a notice (search, status) share one source, and a root test pins it against the daemon's code list.
//
// Presentation, by one rule: progress or a state change the person need not act on is a QUIET LINE (one low-emphasis row in
// the 工作记录 line's style, no card); something that stopped the work, failed or wants the person to do something is a CARD
// (Desktop-Interactions, 状态与错误). A record the timeline has another row for, or that only carries machine state, is hidden.
// A code this table does not know keeps the record's own text as a card, as plain text and cut to a bounded length.
import { FORK_NOTICE_CODES } from "@bosun/protocol";
import { RUNTIMES } from "./runtime-registry";
import type { NoticeItem } from "./types";

export type NoticeForm = "line" | "card" | "hidden";

export type NoticePresentation = {
  form: NoticeForm;
  tone: NoticeItem["tone"];
  icon: NoticeItem["icon"];
  title: string;
  body: string;
};

type Data = Readonly<Record<string, unknown>>;
type Entry = (data: Data) => NoticePresentation;

const NONE: NoticePresentation = { form: "hidden", tone: "neutral", icon: "stop", title: "", body: "" };
const hidden: Entry = () => NONE;
const line = (title: string, tone: NoticeItem["tone"] = "neutral", icon: NoticeItem["icon"] = "stop"): Entry =>
  () => ({ form: "line", tone, icon, title, body: "" });
const card = (tone: NoticeItem["tone"], title: string, body = "", icon: NoticeItem["icon"] = tone === "neutral" ? "stop" : "alert"): Entry =>
  () => ({ form: "card", tone, icon, title, body });

const grouped = (n: number) => Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");

// Maps, looked up only with a string: a record's field (`reason`, `workspace`) is data from a writer, and a plain object would
// answer `constructor`, `__proto__` or `toString` with an inherited value instead of the fallback.
const restartedBecause = new Map([
  ["resume_failed", "无法恢复原会话，已开启新的原生会话继续"],
  ["session_size", "会话历史过长，已开启新的原生会话继续"],
  ["user_requested", "已按你的要求开启新的原生会话"],
]);

const handoffBody = new Map([
  ["different", "新运行时的工作区与之前不同。"],
  ["unknown", "无法确认新运行时的工作区是否相同。"],
]);

const lookup = (map: ReadonlyMap<string, string>, key: unknown): string | undefined => typeof key === "string" ? map.get(key) : undefined;

/** The codes only one runtime's writer emits, with the copy that runtime's entry gives them (data/runtime-registry.ts). */
const runtimeNotices = RUNTIMES.flatMap(runtime => (runtime.notices ?? []).map((notice): [string, Entry] =>
  [notice.code, "line" in notice ? line(notice.line) : card(notice.tone, notice.title, notice.body)]));

/** Every code the daemon writes (the root test extracts them from the daemon's source) and the protocol documents. */
const table = new Map<string, Entry>([
  // Stop, restart and recovery of the run.
  ["interrupt_requested", line("已请求停止")],
  ["server_restarted", card("neutral", "守护进程已重启", "进行中的运行已停止。")],
  ["session_restarted", data => data.reason === "model_changed" ? NONE : ({
    form: "line", tone: "neutral", icon: "stop", body: "",
    title: lookup(restartedBecause, data.reason) ?? "已开启新的原生会话继续此线程",
  })],
  ["context_recovered", line("已恢复上下文")],
  ["runtime_updated", line("运行时已更新")],
  ["runtime_handoff", data => {
    const workspace = typeof data.workspace === "string" ? data.workspace : "";
    const differs = workspace ? workspace !== "same" : data.level === "warning" || data.level === "warn";
    return differs
      ? { form: "card", tone: "warning", icon: "alert", title: "已交接运行时上下文", body: lookup(handoffBody, workspace) ?? "" }
      : { form: "line", tone: "neutral", icon: "stop", title: "已交接运行时上下文", body: "" };
  }],
  ["worktree_cleaned", data => ({
    form: "line", tone: "neutral", icon: "stop", body: "",
    // Only a size a counter could really hold; a huge or odd number says nothing.
    title: typeof data.freedBytes === "number" && Number.isSafeInteger(Math.round(data.freedBytes)) && data.freedBytes >= 0
      ? `工作区已清理 · 已释放 ${grouped(data.freedBytes)} 字节` : "工作区已清理",
  })],
  ["worktree_missing", card("danger", "隔离工作区已丢失", "这个线程无法继续运行，未发送的消息已取消。")],
  ["hash_chain_break", card("danger", "记录链校验失败")],
  ["snapshot_too_large", line("快照超过大小限制，完整历史仍可查看", "warning", "alert")],
  ["runtime_unavailable", card("danger", "原会话已不可用", "无法接着暂停的会话继续。")],
  // A paused thread ended or switched (§5.7, §10.3): quiet, nothing for the person to do.
  ["limit_ended", data => {
    if (data.reason === "runtime_switched") return NONE;
    return { form: "line", tone: "neutral", icon: "stop", body: "",
      title: "这一轮不再续跑" };
  }],
  // Subtasks.
  // Carried context, said only from this record (§8.8). Counts are structured fields; the delivered text is not shown here.
  ["task_handoff", data => {
    const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const entries = count(data.entries);
    const dropped = count(data.dropped);
    const title = data.delivered === "" ? "上下文未送入：超出该运行时的预算"
      : entries !== undefined && dropped !== undefined && dropped <= entries
        ? `上下文已送入（${entries - dropped} 段，略去 ${dropped} 段）` : "上下文已送入";
    return { form: "line", tone: "neutral", icon: "stop", title, body: "" };
  }],
  ["task_abandoned", card("warning", "已放弃一个子任务的原尝试", "没有确认它已停止，它之后的结果会被拒收。")],
  ["task_dispatched", line("前置任务已完成，任务已派发")],
  ["dependency_failed", card("warning", "前置任务失败", "这个任务不会开始。")],
  ["task_result_delivered", hidden],
  ["peer_message", line("收到协作子任务消息")],
  // The runtime asked for something Bosun will not do for it.
  ["runtime_auth_retry", card("warning", "运行时认证失败，正在重试", "请检查这台机器上的登录状态或代理凭据。可停止当前任务，重新登录后再发送。")],
  ["runtime_provider_key_missing", card("warning", "当前模型缺少 API 密钥", "请在这台机器上配置所选服务的密钥，或切换到已配置的模型后重试。")],
  ["native_secret_unsupported", card("warning", "已拒绝直接索要机密", "请让智能体改用 request_secret 工具。")],
  ["mcp_elicitation_unsupported", card("warning", "已取消一个 MCP 输入请求", "Bosun 无法显示它。")],
  ["unsupported_tool_input", card("warning", "已拒绝一次无法确认的调用", "Bosun 看不清它要做什么，没有批准。")],
  ...runtimeNotices,
  ["plan_changed", card("warning", "计划已变化或无法读取", "请让智能体重新提交审阅。")],
  ["plan_unavailable", card("warning", "无法读取这个会话的计划", "请让智能体写出可读的计划再提交。")],
  ["record_too_large", card("warning", "计划太长，无法完整显示", "请让智能体提交更短的计划。")],
  // Drawn by another row (the limit rows, §5.7) or machine state with nothing to say.
  ["usage_limited", hidden],
  ["limit_postponed", hidden],
  ["limit_resume_stopped", hidden],
  ["limit_resumed", hidden],
  ["settings_changed", hidden],
  ["import_project_changed", hidden],
  ["pr_snapshot", hidden],
  ["recall_audit", hidden],
  ["recall_denied", hidden],
]);

/**
 * Codes whose own text IS the content and is shown as written (plain text, bounded): the runtime's own warnings, which the
 * timeline folds into one quiet row (data/warning-group.ts), and the T3 importer's records of a past T3 thread (`t3_*`).
 * A code the daemon starts to emit must be in the table above or listed here deliberately.
 */
export const RAW_TEXT_CODES: ReadonlySet<string> = new Set(["configWarning", "deprecationNotice", "warning", "guardianWarning"]);
export const RAW_TEXT_PREFIXES: readonly string[] = ["t3_"];

/**
 * The writer's own notices whose text is written in Chinese by the daemon and shown as written (plain, bounded): a thread
 * fork's. The structured fork cards replace them only where the records prove their origin (data/thread-fork.ts).
 */
export const WRITER_TEXT_CODES: ReadonlySet<string> = FORK_NOTICE_CODES;

/** Codes the protocol documents but no daemon writes today (they keep their copy for a writer that does). */
export const DOCUMENTED_ONLY_CODES: ReadonlySet<string> = new Set(["context_recovered", "runtime_updated", "hash_chain_break"]);

export const knownNoticeCodes = (): string[] => [...table.keys()];
export const isKnownNoticeCode = (code: string) => table.has(code);
export const isRawTextNoticeCode = (code: string) =>
  RAW_TEXT_CODES.has(code) || WRITER_TEXT_CODES.has(code) || RAW_TEXT_PREFIXES.some(prefix => code.startsWith(prefix));

const RAW_LIMIT = 500;

/** Control characters, zero-width and line/paragraph separators and the bidirectional overrides: never part of a plain line. */
const strip = (c: number) => c <= 0x1f || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || c === 0x2028 || c === 0x2029 ||
  (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff;

/** A runtime's text as one line of plain text: control and bidi-override characters out, white space folded, at most `max` characters. */
export function plainNoticeText(value: unknown, max = RAW_LIMIT): string {
  if (typeof value !== "string") return "";
  const cleaned = Array.from(value.slice(0, max * 4), char => strip(char.codePointAt(0)!) ? " " : char).join("")
    .replace(/\s+/g, " ").trim();
  const chars = Array.from(cleaned);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : cleaned;
}

const codeOf = (data: Data) => typeof data.code === "string" ? data.code : "";

/** The presentation of a known code, or undefined for a code the table does not know. */
export function knownNotice(data: Data): NoticePresentation | undefined {
  const entry = table.get(codeOf(data));
  if (!entry) return;
  try {
    const shown = entry(data);
    // Whatever the record held, what is shown is text. Anything else degrades to the unknown-code card.
    if (typeof shown.title === "string" && typeof shown.body === "string") return shown;
  } catch { /* a record that breaks its entry is shown as an unknown one */ }
}

/** A notice by its code; an unknown code keeps the record's own text, as plain text, in a card toned by its level. */
export function presentNotice(data: Data): NoticePresentation {
  const known = knownNotice(data);
  if (known) return known;
  const message = plainNoticeText(data.text);
  if (!message) return NONE;
  const level = typeof data.level === "string" ? data.level : "";
  const tone = level === "error" ? "danger" : level === "warn" || level === "warning" ? "warning" : "neutral";
  return { form: "card", tone, icon: tone === "neutral" ? "stop" : "alert", title: message, body: "" };
}

/** One line of text for what echoes a notice (search results, status text): title, then body. Empty for a hidden notice. */
export function noticeLineText(presentation: Pick<NoticePresentation, "title" | "body">): string {
  return [presentation.title, presentation.body].filter(part => typeof part === "string" && part.trim()).join(" · ");
}

/**
 * Reconciles live-worded notices (such as `runtime_auth_retry` saying "正在重试") with whether
 * their owning run is still active so historical notices alongside a final failure read in past tense.
 */
export function settledNoticeCopy(
  item: Pick<NoticeItem, "code" | "title" | "body" | "run">,
  opts: { activeRun: string | null | undefined; working: boolean },
): { title: string; body: string } {
  if (item.code === "runtime_auth_retry") {
    const retrying = item.run ? opts.activeRun === item.run : opts.working;
    if (!retrying) {
      return {
        title: "运行时认证失败（重试已结束）",
        body: "请检查这台机器上的登录状态或代理凭据，重新登录后再发送。",
      };
    }
  }
  return { title: item.title, body: item.body };
}
