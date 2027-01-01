import { daemonText, isBareCode, isLocalText, programErrorText, saysSignedOut, taskEndText, unstartedText, type MachineNameOf } from "./daemon-text.ts";
import { FORK_COPY, readForkNotice } from "./thread-fork.ts";
import { changeTitle, readThreadChange } from "./thread-changes.ts";
import type { NoticeItem } from "../types.ts";

/**
 * How a `notice` or `error` record is shown. The daemon writes an English text next to each code; here every code has words of
 * its own. Something that only happened is one quiet line. Something that stopped the work, or that the person has to act on, is
 * a card. What another row already shows, or what only carries state, is not shown.
 */

type Data = Readonly<Record<string, unknown>>;
type Shown = Pick<NoticeItem, "tone" | "title" | "body" | "quiet" | "detail"> | null;

const line = (title: string, tone: NoticeItem["tone"] = "neutral"): Shown => ({ tone, title, body: "", quiet: true });
const card = (tone: NoticeItem["tone"], title: string, body = ""): Shown => ({ tone, title, body });
const text = (value: unknown) => (typeof value === "string" ? value : "");
const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined);
const grouped = (n: number) => n.toLocaleString("en-US");

const RESTARTED: Record<string, string> = {
  resume_failed: "无法恢复原会话，已开启新的原生会话继续",
  session_size: "会话历史过长，已开启新的原生会话继续",
  user_requested: "已按你的要求开启新的原生会话",
};

const BY_CODE: Record<string, Shown | ((data: Data, nameOf?: MachineNameOf) => Shown)> = {
  interrupt_requested: line("已停止"),
  server_restarted: card("warning", "Bosun 在那台机器上重启了", "进行中的运行已中断，不是你停止的。"),
  session_restarted: data => (data.reason === "model_changed" ? null : line(RESTARTED[text(data.reason)] ?? "已开启新的原生会话继续此线程")),
  context_recovered: line("已恢复上下文"),
  runtime_updated: line("运行时已更新"),
  runtime_handoff: data => (data.workspace === "same" || (!data.workspace && data.level !== "warning" && data.level !== "warn")
    ? line("已切换运行时")
    : card("warning", "已切换运行时", "新的运行时不在原来的工作目录里，请先确认改动还在。")),
  worktree_cleaned: data => {
    const freed = count(data.freedBytes);
    return line(freed === undefined ? "工作区已清理" : `工作区已清理 · 已释放 ${grouped(freed)} 字节`);
  },
  worktree_missing: card("danger", "隔离工作区已丢失", "这个线程无法继续运行，未发送的消息已取消。"),
  hash_chain_break: card("danger", "记录链校验失败"),
  snapshot_too_large: line("快照超过大小限制，完整历史仍可查看", "warning"),
  runtime_unavailable: card("danger", "原会话已不可用", "无法接着暂停的会话继续。"),
  limit_resumed: line("已接着原会话继续"),
  limit_ended: data => (data.reason === "runtime_switched" ? null : line("这一轮不再续跑")),
  task_not_run: (data, nameOf) => {
    if (data.state === "cancelled") return line("这个任务已取消，没有运行。");
    return card("neutral", unstartedText(data.state === "declined" ? "declined" : "not_started", data.reason, nameOf)!);
  },
  task_handoff: data => {
    const entries = count(data.entries);
    const dropped = count(data.dropped);
    if (data.delivered === "") return line("上下文未送入：超出该运行时的预算");
    return line(entries !== undefined && dropped !== undefined && dropped <= entries
      ? `上下文已送入（${entries - dropped} 段，略去 ${dropped} 段）` : "上下文已送入");
  },
  task_abandoned: card("warning", "已放弃一个子任务的原尝试", "没有确认它已停止，它之后的结果会被拒收。"),
  task_dispatched: line("前置任务已完成，任务已派发"),
  dependency_failed: card("warning", "前置任务失败", "这个任务不会开始。"),
  peer_message: line("收到协作子任务消息"),
  runtime_auth_retry: card("warning", "运行时登录验证失败，正在重试", "请检查这台机器上的登录状态或代理凭据。可以停止当前任务，重新登录后再发送。"),
  runtime_provider_key_missing: card("warning", "当前模型缺少 API 密钥", "请在这台机器上配置所选服务的密钥，或切换到已配置的模型后重试。"),
  native_secret_unsupported: card("warning", "已拒绝直接索要机密", "请让智能体改用 request_secret 工具。"),
  mcp_elicitation_unsupported: card("warning", "已取消一个 MCP 输入请求", "Bosun 无法显示它。"),
  unsupported_tool_input: card("warning", "已拒绝一次无法确认的调用", "Bosun 看不清它要做什么，没有批准。"),
  // A newer daemon can say more than these two.
  approval_outdated: data => card("warning", "批准没有生效，操作没有执行", /polic/i.test(text(data.text))
    ? "等待期间权限变了，现在的规则不允许这个操作。" : "等待期间文件变了，和你看到的不一样。让智能体再试一次就行。"),
  plan_changed: card("warning", "计划已变化或无法读取", "请让智能体重新提交审阅。"),
  plan_unavailable: card("warning", "无法读取这个会话的计划", "请让智能体写出可读的计划再提交。"),
  record_too_large: card("warning", "计划太长，无法完整显示", "请让智能体提交更短的计划。"),
  thread_writer_conflict: card("warning", "另一个 Codex 客户端正在使用这条会话", "请先在那里关闭这条会话，再回到这里重试。"),
  claude_review_unavailable: card("warning", "Claude Code 在当前连接下无法自动审查，拒绝了一个操作",
    "之后改由 Bosun 判断。让 Claude 再试一次就行。"),
  thread_forked: data => card("neutral", data.seed === "none" ? "这个线程从另一线程分叉而来，不带之前的对话" : "这个线程从另一线程的一条消息处分叉",
    data.changesNotCopied === true ? `${FORK_COPY.intact}${FORK_COPY.uncommitted}` : FORK_COPY.intact),
  fork_seed_uncertain: card("warning", FORK_COPY.uncertain),
  fork_seed_settled: data => line(data.resolution === "without" ? "已选择不带摘录继续" : "已选择重新发送摘录"),
  // The task's own card or the project's pages show these.
  task_result_delivered: null,
  // The run that it stopped says it, with the reason.
  usage_limited: null,
  limit_postponed: null,
  limit_resume_stopped: null,
  import_project_changed: null,
  pr_snapshot: null,
  recall_audit: null,
  recall_denied: null,
};

const AGENTS: Record<string, string> = {
  agy: "Antigravity", cursor: "Cursor", opencode: "OpenCode", grok: "Grok", kiro: "Kiro", muse: "Muse Code", fx: "fx", pi: "Pi", dsh: "DSH", devin: "Devin",
};

/** What every agent that is driven over the same protocol can report: `<agent>_<what>`. */
function agentNotice(code: string): Shown | undefined {
  const [, id = "", what] = /^([a-z]+)_(.+)$/.exec(code) ?? [];
  const name = Object.hasOwn(AGENTS, id) ? AGENTS[id]! : undefined;
  if (!name) return undefined;
  switch (what) {
    case "permission_unavailable":
      return card("warning", `${name} 的权限请求无法显示`, "已取消这次请求，没有授予任何权限。");
    case "mode_changed":
      return card("warning", `${name} 自行切换了模式`, "Bosun 没有要求这次切换，这一轮已停止。");
    case "rules_changed":
      return card("warning", "一条适用于此线程的权限规则在这一轮中生效", `这一轮已取消；已经执行的操作无法撤销。有“每次询问”或“禁止”的规则时 ${name} 不能运行，可以在设置的“权限与 MCP”里查看和撤销。`);
    case "unmediated_action":
      return card("danger", `${name} 报告了未经批准的操作`,
        `它报告的操作与批准的不同，或者询问过的操作未经批准就完成。这台机器上的 Bosun 已停用这个版本的 ${name} CLI。`);
    case "quarantined":
      return card("danger", `这个版本的 ${name} CLI 已停用`,
        `${name} 在另一个线程中报告了未经批准的操作。这台机器上的 Bosun 已停用这个版本的 ${name} CLI。`);
    case "action_not_asked":
      return card("warning", `${name} 未经询问就修改了文件或运行了命令`,
        `哪些操作需要批准由 ${name} 按自己的规则决定。这个操作已经完成，Bosun 只能显示它，无法事先拦下。`);
    case "ended_declined":
      return line(`操作被拒绝，没有执行。${name} 随后结束了这一轮`, "warning");
    case "silent":
      return card("warning", `${name} 很久没有任何进展`, "它可能仍在工作。如果这一轮卡住了，你可以停止它。");
    case "picture_unreadable":
      return card("warning", `${name} 发来的图片无法读取`, "图片的格式不支持，或者内容不完整。可以让它重新生成，或者把图片存成文件。");
    case "config_changed":
      return line(`${name} 自行改了模型或思考强度，下一条消息前会改回线程的设置`);
    default:
      return undefined;
  }
}

function shownByCode(code: string, data: Data, nameOf?: MachineNameOf): Shown | undefined {
  if (!Object.hasOwn(BY_CODE, code)) return agentNotice(code);
  const entry = BY_CODE[code]!;
  return typeof entry === "function" ? entry(data, nameOf) : entry;
}

const ERRORS: Record<string, string> = {
  provider_error: "模型服务出错",
  transport_error: "与运行时的连接中断",
  permission_error: "没有权限",
  validation_error: "请求无效",
  runtime_unavailable: "运行时不可用",
  usage_limit: "已达到用量上限",
};

/** What the person can do about a failure whose own words are in English. */
const ADVICE: Record<string, string> = {
  provider_error: "模型服务没有正常回应。可以稍后重新发送，或换一个模型。",
  transport_error: "和智能体的连接断开了，这一轮没有完成。请重新发送。",
  permission_error: "智能体没有权限做这件事。请检查它登录的账号和这个文件夹的权限。",
  validation_error: "智能体没有接受这个请求。请检查所选的模型和设置，再重新发送。",
  runtime_unavailable: "智能体没能启动。请在这台机器上确认它已安装并登录，再重新发送。",
};

/** What to say about a failure, with the program's own words apart when they are not in the person's language. */
function failureWords(failure: string, words: string): Pick<NoticeItem, "body" | "detail" | "signedOut"> {
  if (!words || isLocalText(words)) return { body: words };
  if (isBareCode(words)) return { body: taskEndText(words).text };
  const known = programErrorText(words);
  if (known) return { body: known, detail: words, ...(saysSignedOut(words) && { signedOut: true }) };
  return { body: Object.hasOwn(ADVICE, failure) ? ADVICE[failure]! : "智能体遇到错误，这一轮没有完成。可以重新发送。", detail: words };
}

/** How a turn fails that Bosun stopped with a notice of its own. */
const STOPPED_BY_BOSUN: ReadonlySet<string> = new Set(Object.values(AGENTS).flatMap(name => [
  `${name} left its approval mode; the turn was stopped`,
  `${name} reported an action that did not match Bosun's answer to its request`,
  `This ${name} version was stopped on this writer`,
]));

const LIMIT = 500;

/** A runtime's own words as one line of plain text, without characters that could disguise it. */
function plain(value: string): string {

  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  return chars.length > LIMIT ? `${chars.slice(0, LIMIT - 1).join("")}…` : clean;
}

/** The row of a record, or null when it says nothing the person has to see. */
export function noticeItem(kind: "notice" | "error", id: string, data: Data, ts: number, nameOf?: MachineNameOf): NoticeItem | null {
  const code = text(data.code);
  const failure = text(data.class);
  const words = plain(daemonText(text(data.body) || text(data.message) || text(data.text), nameOf));
  const own = plain(daemonText(text(data.title), nameOf));
  const fork = readForkNotice(data);
  const item = (shown: Shown): NoticeItem | null => shown && { kind: "notice", id, ts, ...(code && { code }), ...(fork && { fork }),
    ...(code === "runtime_handoff" && Number.isSafeInteger(data.runtimeEpoch) && { epoch: data.runtimeEpoch as number }), ...shown };

  if (code === "settings_changed" || code === "runtime_switched") {
    const change = readThreadChange(data);
    return change && { kind: "notice", id, ts, code, change, tone: "neutral", title: changeTitle(change), body: "", quiet: true };
  }
  // The run went on, so it is not a failure.
  if (data.willRetry === true) return item({ tone: "neutral", title: "运行时遇到临时错误，已自动重试", ...(isLocalText(words) || !words ? { body: words } : { body: "", detail: words }) });
  // Its class is a permission error, and what helps is in the notice of its code.
  if (code === "thread_writer_conflict") {
    const shown = shownByCode(code, data, nameOf);
    return item(shown ? { ...shown, ...(words && !isLocalText(words) && { detail: words }) } : null);
  }
  const known = failure ? undefined : shownByCode(code, data, nameOf);
  if (known !== undefined) return item(known);
  // The notice of the stop says it already.
  if (kind === "error" && STOPPED_BY_BOSUN.has(text(data.message))) return null;
  if (kind === "error") {
    return item({ tone: "danger", title: (Object.hasOwn(ERRORS, failure) && ERRORS[failure]) || own || "出错了", ...failureWords(failure, words) });
  }
  if (!own && !words) return null;
  const level = text(data.level);
  const tone = level === "error" ? "danger" : level === "warn" || level === "warning" ? "warning" : "neutral";
  return item(own ? card(tone, own, words) : card(tone, words));
}

/** A `compaction` record: the agent makes its context smaller, or did. */
export function compactionItem(id: string, status: unknown, data: Data, ts: number): NoticeItem {
  if (status === "running" || status === "pending") return { kind: "notice", id, ts, tone: "info", title: "正在压缩上下文", body: "", busy: true };
  const before = count(data.beforeTokens);
  const after = count(data.afterTokens);
  return {
    kind: "notice", id, ts, tone: "neutral", title: "上下文已压缩",
    body: before !== undefined && after !== undefined
      ? `上下文从约 ${grouped(before)} 个 token 压缩到 ${grouped(after)}，原始记录仍可查看。` : "原始记录仍可查看。",
  };
}
