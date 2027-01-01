import type { SubtaskState } from "../types.ts";

/**
 * The machine writes some texts in English, or as bare codes. This is the one place that turns them into what the
 * user reads. A text that is not known here stays as it is: it can be the agent's own words.
 */

/** The name of a machine, or undefined when this device does not know it. */
export type MachineNameOf = (machineId: string) => string | undefined;

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const UNKNOWN_MACHINE = "一台未知的机器";

/** Why a machine or the relay refused, and what to do about it. */
const REJECTION_TEXT: Readonly<Record<string, string>> = {
  // Connection
  offline: "连接断开了，恢复后重试。",
  disconnected: "连接断开了，恢复后重试。",
  target_offline: "这台机器不在线，等它上线后重试。",
  timeout: "这台机器没有回应，请重试。",
  unavailable: "这台机器现在无法处理这个操作，请稍后重试。",
  disk_full: "这台机器的磁盘满了，没有执行这个操作。请在那台机器上腾出一些空间，再重试。",
  app_disk_full: "这台电脑的磁盘满了，没有执行这个操作。请腾出一些空间，再重试。",
  app_store_failed: "Bosun 没能在这台电脑上保存数据，没有执行这个操作。请重试；如果还是不行，请重新打开 Bosun。",
  internal_error: "这台机器处理时出错了，请重试。",
  busy: "这台机器正在处理别的请求，请稍后重试。",
  rate_limited: "操作太频繁，请稍后重试。",
  too_large: "内容太长，请缩短后重试。",
  unsupported: "这台机器暂时不支持这个操作，请先更新那台机器上的 Bosun。",
  unsupported_op: "这台机器暂时不支持这个操作，请先更新那台机器上的 Bosun。",
  sign_in_failed: "没能登录，请重试。如果还是不行，请在那台机器的终端里登录。",
  key_refused: "官方不接受这把密钥，没有保存。现在的登录不变。",
  key_unchecked: "那台机器没能向官方确认这把密钥，可能是网络或代理不通，也可能是官方暂时不处理请求。没有保存，现在的登录不变。",
  gateway_invalid: "地址或模型名不对。地址要用 https，只有本机和局域网的地址可以用 http。",
  gateway_path_invalid: "模型列表的路径不对。请填以 / 开头的路径，或者同一个服务器上的完整地址。",
  gateway_no_models: "这个路径没有返回模型列表。请检查路径，或者直接填写模型名。",
  gateway_unreachable: "那台机器连不上这个地址。请检查地址，以及那台机器的网络和代理。",
  gateway_refused_key: "这个地址不接受这把密钥。请检查密钥。",
  gateway_refused_request: "这个地址拒绝了第一个模型的请求。可能是模型名不对，密钥不能用它，或者这个模型不支持需要的接口。",
  gateway_incompatible: "这个地址没有提供需要的接口。Claude Code 需要 Anthropic Messages，Codex 需要 OpenAI Responses。",
  gateway_busy: "这个地址能连上，但是现在不处理请求。可能是额度用完、请求太多，或者服务出错。",
  no_environment_key: "在这台机器的环境变量里没有找到 API 密钥。请检查终端的配置文件，或者直接填写密钥。",
  // Someone or something else was first
  stale: "这个请求已经处理过或过期了，请查看最新内容。",
  stale_run: "当前没有正在运行的回复，请直接发送或加入队列。",
  stale_request: "这个请求已经处理过或过期了，请查看最新内容。",
  stale_task: "这个任务已经不再等待处理，可能在别的设备上处理过，或者被撤回了。",
  stale_attempt: "这个任务已经重新开始，请查看最新的一次。",
  breaker_not_open: "这个任务的启动保护没有触发，不需要重新打开。",
  stale_revision: "内容刚刚在别处改过，请查看后重试。",
  stale_runtime: "这个线程刚刚换了运行时，请查看后重试。",
  conflict: "内容刚刚在别处改过，请查看后重试。",
  invalid_state: "当前状态不能这样操作，请查看最新内容。",
  thread_not_ready: "这个线程还没有准备好，请稍后重试。",
  thread_exists: "这个线程已经存在，请刷新后查看。",
  same_runtime: "这个线程已经在用这个运行时。",
  subtask_terminal: "这个子任务已经结束。",
  already_closed: "这个任务已经结束。",
  duplicate_active_task: "同一个任务已经在运行。",
  decision_already_resolved: "这个问题已经有了决定。",
  expired: "这个请求已经过期，需要重新发起。",
  withdrawn: "这个请求已经撤回。",
  already_resolved: "这个请求已经处理过了。",
  already_dispatched: "这个任务已经派发出去了。",
  completed: "这个任务已经完成。",
  cancelled: "这个请求已经取消。",
  stale_question: "这个问题已经回答过或过期了，请查看最新内容。",
  stale_registration: "这台机器的信息刚刚变过，请重试。",
  stale_rule: "这条规则刚刚在别处改过，请查看后重试。",
  bind_mismatch: "这个请求的内容变了，没有执行。请让它重新发起。",
  // Something is gone
  unknown_request: "没有找到这个请求，它可能已经处理过。",
  unknown_rule: "没有找到这条规则，它可能已经被删除。",
  unknown_item: "没有找到对应的内容，它可能已经被删除。",
  not_found: "没有找到对应的内容，它可能已经被删除。",
  unknown_thread: "这台机器上没有这个线程，它可能已经被删除。",
  missing_thread: "这台机器上没有这个线程，它可能已经被删除。",
  unknown_parent_thread: "发起任务的线程已经不在了。",
  unknown_task: "没有找到这个任务，它可能已经结束。",
  unknown_subtask: "没有找到这个子任务，它可能已经结束。",
  unknown_project: "这台机器上没有这个项目目录，请先在那台机器上添加仓库。",
  not_a_repo: "找不到这个项目的文件夹，或者它已经不是 Git 仓库。请在那台机器上检查这个文件夹。",
  unknown_target: "没有找到要派发的机器，它可能已经从账号中移除。",
  // Permission
  choice_not_offered: "这个请求不能这样处理，请换一个选项。",
  scope_not_offered: "这个请求只能批准这一次。",
  delivery_not_offered: "这个请求不支持这种交付方式。",
  feedback_unsupported: "这个请求不能附带说明，请直接拒绝。",
  decision_unsupported: "这个请求不能这样处理，请换一个选项。",
  risk_changed: "这个工具的风险等级变了，请重新选择。",
  unclassified_tool: "这个工具还没有分类，只能逐次批准。",
  approval_required: "这个操作需要先批准。",
  read_only: "这个线程是只读的，不能执行这个操作。",
  peer_denied: "对方机器没有允许这个操作。",
  denied: "这个操作没有被允许。",
  not_client: "这台设备没有处理这个请求的权限，请换一台已登录的设备。",
  fork: "设备列表不一致，为安全起见没有执行。请重新连接后再试。",
  device_revoked: "这台设备已从账号中移除，请重新登录。",
  wrong_account: "那台机器属于另一个账号。",
  browser_tab_unavailable: "这个标签页已经关闭或换了网站，请重新选择。",
  wrong_target_machine: "这个线程在另一台机器上，请刷新后重试。",
  policy_rejected: "目标机器的接单规则不允许这个任务。",
  policy_changed: "目标机器的接单规则改过了，任务没有启动，需要重新派发。",
  child_spawn_denied: "这个线程不能再派发子任务。",
  project_not_allowed: "目标机器不接受发往这个项目的任务。",
  runtime_not_allowed: "目标机器不允许用这个运行时执行任务。",
  mode_not_allowed: "目标机器不允许这么高的权限，请降低权限后重试。",
  permission_mode_exceeds_cap: "超过了这台机器允许的最高权限，请选择更低的权限。",
  exceeds_thread_permission_mode: "超过了这个线程当前的权限，请先调整线程权限。",
  project_scope_mismatch: "这个操作超出了线程所在的项目。",
  untrusted_continuation_source: "不能从这个来源继续线程。",
  // Form
  invalid: "内容不完整或格式不对，请检查后重试。",
  invalid_answer: "回答不完整，请检查后重试。",
  retry_limit: "重试次数已经用完。",
  queue_full: "排队的任务太多了，请等一些完成后再试。",
  // Runtime
  usage_limit: "这个运行时的额度用完了，请稍后再试或换一个运行时。",
  limited: "这个线程正在等额度重置，消息可以先排队。",
  not_limited: "这次暂停已经结束或变过了，请查看最新内容。",
  no_reset_time: "不知道额度什么时候重置，不能排定自动继续。",
  dispatch_unknown: "上次继续是否送达还不清楚，请用「现在重试」确认。",
  carry_secret: "这个子会话处理过密钥，不能带上下文。",
  target_not_revoked: "机器还不知道那台机器已经移除，请稍后再试。",
  probe_unknown: "这台机器没能确认额度是否已重置，请稍后重试。",
  runtime_unavailable: "运行时没有安装或没有登录，请在那台机器上检查后重试。",
  runtime_disabled: "这个运行时已停用，请在机器设置中启用。",
  runtime_error: "运行时出错了，请重试。",
  unsupported_target: "目标机器不能运行这种任务。",
  unsupported_setting: "这个运行时不支持这项设置。",
  orchestrator_unavailable: "这台机器现在无法派发任务，请稍后重试。",
  queue_unavailable: "消息没有排上队，请重试。",
  daemon_restarted: "Bosun 在那台机器上重启了，任务没有完成，请重试。",
};

export function isRejectionCode(code: string): boolean {
  return Object.hasOwn(REJECTION_TEXT, code);
}

/** A sentence for a refusal. A code is for the log, so an unknown one is not shown. */
export function rejectionText(code: string): string {
  if (isRejectionCode(code)) return REJECTION_TEXT[code]!;
  console.warn("Bosun: refused with", code);
  return "这台机器没有接受这个操作，请重试。";
}

/** Why a task ended, where the general refusal says it badly or not at all. */
const TASK_END_TEXT: Readonly<Record<string, string>> = {
  cancelled: "已取消。",
  stopped: "已停止。",
  reassigned: "已经换成新的一次尝试。",
  withdrawn: "任务已经撤回，没有运行。",
  expired: "等待太久，任务已经过期，没有运行。",
  start_breaker_open: "智能体连续三次没能启动，已停止自动重试。请在那台机器上确认它已安装并登录，再重新打开，或换一个智能体。",
  breaker_open: "智能体连续三次没能启动，已停止自动重试。请在那台机器上确认它已安装并登录，再重新打开，或换一个智能体。",
  runtime_unavailable: "智能体没能启动。请在那台机器上确认它已安装并登录，再重试。",
  runtime_start_failed: "智能体没能启动。请在那台机器上确认它已安装并登录，再重试。",
  native_start_refused: "智能体没能启动。请在那台机器上打开它看看是否正常，再重试。",
  runtime_missing: "那台机器上没有安装这个智能体。请先安装，或换一个智能体。",
  runtime_logged_out: "这个智能体在那台机器上还没有登录。请先登录，再重试。",
  target_revoked: "那台机器已从账号中移除，任务没有完成。可以改派到别的机器。",
  delivery_unconfirmed: "不确定任务有没有送到那台机器，没有自动重发。",
  attachment_unavailable: "附件读取失败，任务没有完成。请检查连接后重试。",
  history_unavailable: "之前的对话读取失败，任务没有完成。请重试。",
};

/** An agent that is signed out says so in English. */
export const saysSignedOut = (raw: string): boolean => SIGNED_OUT.test(raw);
const SIGNED_OUT = /\bnot logged in\b|\blogged out\b|please run \/login|\brequires sign-?in\b/i;

/** What the programs behind the agents say in English, and what the person can do about it. */
const PROGRAM_ERRORS: readonly (readonly [RegExp, string])[] = [
  [SIGNED_OUT, "智能体还没有登录。请在那台机器上登录，再重试。"],
  [/\bcould not start\b|\bfailed to start\b/i, TASK_END_TEXT.runtime_unavailable!],
  [/\bstopped before the turn ended\b|\bdisconnected before\b/i, "和智能体的连接断开了，没有完成。请重试。"],
  [/\breached the output token limit\b/i, "回复太长，超过了模型一次能写的长度。可以让它分几次完成。"],
  [/^Claude (?:provider failed|returned an error result|reported an error)$/i, "模型服务没有正常回应。可以稍后重试，或换一个模型。"],
  [/\brejected the (?:model|thought level|thinking level)\b/i, "智能体没有接受所选的模型或思考强度，消息没有发出。请重新选择，再发送。"],
  [/\bissue with the selected model\b|\bmodel\b.{0,80}\b(?:not found|does not exist|not available|not supported)\b/i, "这个账号现在用不了所选的模型。请换一个模型，再重试。"],
  [/\bprompt is too long\b|\bcontext (?:window|length)\b.{0,40}\bexceed|\bexceed\w*\b.{0,60}\bcontext (?:window|length)\b/i, "对话太长，超过了模型一次能读的长度。可以先压缩上下文，或开一个新线程继续。"],
  [/\breached the request limit for one turn\b/i, "这一轮的步骤太多，智能体先停下了。发一条「继续」可以接着做。"],
  [/\brefused to continue\b/i, "智能体拒绝继续这个请求。可以换一种说法，或换一个模型。"],
  [/\boverloaded\b|\bservice unavailable\b|\bhigh demand\b|\bat capacity\b|\b(?:503|529)\b/i, "模型服务现在很忙，没有完成。可以等一会儿再试，或换一个模型。"],
  [/\bresource[ _]?(?:has been )?exhausted\b|\bquota\b|\brate.?limit|\btoo many requests\b|\b429\b/i, "模型服务说请求太多，或者额度用完了。请在用量里看看还剩多少，等一会儿再试，或换一个模型。"],
  [/\btimed? ?out\b/i, "等模型服务等得太久，没有完成。请重试。"],
  [/^Claude rejected the request$/i, "智能体没有接受这个请求。请检查所选的模型和设置，再重试。"],
];

/** An explanation for an error that a program wrote in English, when it is a known one. */
export const programErrorText = (raw: string): string | undefined => PROGRAM_ERRORS.find(([pattern]) => pattern.test(raw))?.[1];

/** A bare code, such as `runtime_unavailable`. */
export const isBareCode = (value: string): boolean => /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(value);
/** Whether a text was written for the person, and not by a program in English. */
export const isLocalText = (value: string): boolean => /\p{Script=Han}/u.test(value);

const endCodeText = (code: string): string | undefined =>
  (Object.hasOwn(TASK_END_TEXT, code) ? TASK_END_TEXT[code] : isRejectionCode(code) ? REJECTION_TEXT[code] : undefined);

const EXACT_TEXT: Readonly<Record<string, string>> = {
  "Waiting for target machine": "等待目标机器响应",
  "Waiting for target approval": "等待在目标机器上接受",
  "Accepted by target machine": "目标机器已接受",
  "Running on target machine": "正在目标机器上运行",
  "Waiting for tool approval on target": "等待批准操作",
  "Waiting for input on target": "等待回复",
  "Bosun restarted before the task started": "任务开始前 Bosun 重启了",
  "Not listed by this Claude Code. Your account may not have it.": "这台机器上的 Claude Code 没有列出它，你的账号不一定能用",
  "Interrupted by a Bosun restart": "因 Bosun 重启而中断",
  "Run interrupted by user": "你停止了这次运行",
  "Interrupted during previous shutdown.": "因上次关闭而中断",
  "Paused at its usage limit": "用量到了上限，已暂停",
  "Target declined the incoming task request.": "那台机器拒绝了这个任务。",
  "Target did not start task.": "任务没有启动。",
  "Subtask cancelled.": "已取消。",
  "Subtask did not complete.": "子任务没有完成。",
  "Subtask completed.": "子任务已完成。",
  "Subtask failed without output.": "子任务没有完成，也没有返回内容。",
  "Task failed: three consecutive failed starts.": TASK_END_TEXT.start_breaker_open!,
  "Cancelled by user": "已由你取消",
  Cancelled: "已取消",
  cancelled: "已取消",
  "Authentication failed. The runtime is retrying.": "登录验证失败，运行时正在重试。",
};

/** Why a machine asks before it starts subtasks: `code` or `code:<id>`, as in the spawn approval. */
function spawnReason(reason: string, nameOf: MachineNameOf): string | undefined {
  const at = reason.indexOf(":");
  const code = at < 0 ? reason : reason.slice(0, at);
  const id = at < 0 ? "" : reason.slice(at + 1);
  const machine = () => nameOf(id) ?? UNKNOWN_MACHINE;
  switch (code) {
    case "untrusted_remote_target":
      return `“${machine()}”还没有设为自动接受任务`;
    case "explicit_ask_policy":
      return `“${machine()}”要求每次都先询问`;
    case "cross_workspace_project":
      return "会在这个线程之外的项目里工作";
    case "strict_caller_mode":
      return "这个线程的权限要求逐项批准";
    case "previously_declined_retry":
      return "之前拒绝过这个任务";
    case "profile_consent_required":
      return "它可能不经询问就运行命令或修改文件";
    case "explicit_confirmation_required":
      return "需要你确认";
    default:
      return undefined;
  }
}

/** One text the machine wrote for the user. */
export function daemonText(raw: string, nameOf: MachineNameOf = () => undefined): string {
  const value = raw.trim();
  if (Object.hasOwn(EXACT_TEXT, value)) return EXACT_TEXT[value]!;

  const scope = /^Confirmed scope for (\d+) subtask\(s\): (.+)$/.exec(value);
  if (scope) {
    const reasons = scope[2]!.split(", ").map(r => spawnReason(r, nameOf));
    // A reason that is not known must still be read before approving.
    return reasons.every(r => r !== undefined) ? `要派发 ${scope[1]} 个子任务：${[...new Set(reasons)].join("；")}` : raw;
  }
  const impact = /^Dispatch (\d+) subtask\(s\) across (\d+) target machine\(s\)$/.exec(value);
  if (impact) return `向 ${impact[2]} 台机器派发 ${impact[1]} 个子任务`;
  const ended = /^Target ended task \((\w+)\): ([a-z_]+)$/.exec(value);
  if (ended) return daemonReason(ended[2]!, nameOf);
  const resumed = /^Resumed after answer from /.exec(value);
  if (resumed) return "收到回答后继续";
  const retrying = /^Retrying attempt \S+$/.exec(value);
  if (retrying) return "正在重试";
  const cancelled = /^Cancelled: ([\s\S]+)$/.exec(value);
  if (cancelled) {
    const why = daemonText(cancelled[1]!, nameOf);
    return why.startsWith("已") ? why : `已取消：${why}`;
  }
  const blocked = /^Blocked: ([\s\S]+)$/.exec(value);
  if (blocked) return `等待回答：${blocked[1]}`;
  return raw;
}

/** Why a task ended: a code the machine sent, or a text. */
export function daemonReason(raw: string, nameOf?: MachineNameOf): string {
  const value = raw.trim();
  const known = endCodeText(value);
  if (known) return known;
  if (!isBareCode(value)) return daemonText(raw, nameOf);
  console.warn("Bosun: a task ended with", value);
  return "任务没有完成，可以重试。";
}

/** `text` is for the person. `original` is what the program wrote, when that says more than `text`. */
export interface TaskEndText {
  text: string;
  original?: string;
}

/** What a task that ended without a result says. */
export function taskEndText(raw: string, nameOf?: MachineNameOf): TaskEndText {
  const value = raw.trim();
  const wrapped = /^(?:Target ended task \(\w+\): |(?:Subtask failed on target|Target did not start task|Subtask cancelled) \()([\s\S]+?)\)?\.?$/.exec(value);
  const said = wrapped?.[1] ?? value;
  if (isBareCode(said) || endCodeText(said)) {
    return { text: daemonReason(said, nameOf), ...(endCodeText(said) ? {} : { original: value }) };
  }
  if (wrapped && isLocalText(said)) return { text: said };
  const text = daemonText(value, nameOf);
  const known = isLocalText(text) || value.length > 500 ? undefined : programErrorText(value);
  // Anything else can be the agent's own words.
  return known ? { text: known, original: value } : { text };
}

/** One text of a subtask's card: what an agent says while it works, or why it ended. */
export function subtaskText(state: SubtaskState, raw: string, nameOf?: MachineNameOf): string {
  if (state === "done") return daemonText(raw, nameOf);
  const ended = state === "failed" || state === "not_started" || state === "declined" || state === "cancelled";
  return ended || isBareCode(raw.trim()) ? taskEndText(raw, nameOf).text : daemonText(raw, nameOf);
}

/** The number at the end of `<task>.a<number>`. */
export function taskAttemptNumber(attempt: unknown): number | undefined {
  const digits = typeof attempt === "string" ? /\.a(\d+)$/.exec(attempt)?.[1] : undefined;
  return digits ? Number(digits) : undefined;
}

/** Why a task ended before it started, or undefined for a task in any other state. */
export function unstartedText(state: SubtaskState, reason: unknown, nameOf?: MachineNameOf): string | undefined {
  const why = text(reason);
  const known = endCodeText(why);
  if (state === "declined") return known ?? "这个任务被拒绝了，没有运行。";
  if (state !== "not_started") return undefined;
  if (known) return known;
  return why && !isBareCode(why) ? `任务没有启动（${daemonText(why, nameOf)}）。` : "任务没有启动。";
}
