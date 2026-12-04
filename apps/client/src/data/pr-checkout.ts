// The 检出 of the PR panel (#688, protocol §5.6.3): when the control is offered, what the confirmation dialog says, and the
// honest copy of every way the signed `pr.checkout` can end. It has no UI imports (nothing from `nsh`), so the root tests
// collect it. The head the person confirms is the head the panel displayed; that exact commit is what gets signed.
import { isPrDiffTarget, type GitHubOverview, type PrDiffTarget } from "@bosun/protocol";

export type CheckoutOffer = PrDiffTarget;

/** The seven-character head the dialog and the result name; the signed value is the full commit. */
export const shortSha = (sha: string): string => sha.slice(0, 7);

/** The local branch the writer creates for the confirmed revision (§5.6.3 "Local branch"). */
export const checkoutBranch = (thread: string, number: number, headSha: string): string =>
  `bosun/pr-checkout/${thread}/${number}/${headSha}`;

const TITLE_MAX = 60;

/** A thread title is text anyone could have written (the first prompt, an import): in a dialog of labelled lines it becomes one
 * short line, so no newline or control character can forge a line of its own. */
export function cleanTitle(title: string): string {
  const line = title.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  const chars = [...line];
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join("").trimEnd()}…` : line;
}

/** The thread a result is about, on its own last line: the person may have switched threads while the command ran. */
const named = (text: string, title: string | undefined): string => {
  const thread = cleanTitle(title ?? "");
  return thread ? `${text}\n线程：${thread}` : text;
};

/** The exact revision the panel displays, or null when the control must not show. A thread without a project (scratch), a read-only
 * or revoked thread, a source that cannot sign the command, a connection that is not up, a snapshot that is not the machine's fresh
 * read, a thread whose machine is not known (the dialog could not name it) and a head that is not a full commit all hide it: there is
 * no dead control to press. */
export function checkoutOffer(input: {
  supported: boolean; readOnly: boolean; connected: boolean; scratch: boolean; fresh: boolean; located: boolean;
  overview: GitHubOverview | null;
}): CheckoutOffer | null {
  const { overview } = input;
  if (!input.supported || input.readOnly || !input.connected || input.scratch || !input.fresh || !input.located || !overview || overview.kind !== "pr") return null;
  const target = { repo: overview.repo, number: overview.number, expectedHeadSha: overview.summary.headSha };
  return isPrDiffTarget(target) ? target : null;
}

/** The confirmation names where, what and which commit. Nothing is sent without its 检出 action. */
export function checkoutConfirm(input: { machine: string; thread: string; repo: string; number: number; headSha: string }) {
  const lines = [`机器：${input.machine}`];
  const title = cleanTitle(input.thread);
  if (title) lines.push(`线程：${title}`);
  lines.push(`仓库：${input.repo}`, `PR：#${input.number}`, `提交：${shortSha(input.headSha)}`);
  lines.push("会在该线程的工作区新建并切换到专用分支。有未提交的改动时不会检出。");
  return { title: `检出 PR #${input.number}？`, description: lines.join("\n") };
}

/** The panel moved to another commit while the dialog was open: nothing the person confirmed is signed. */
export const headStillCurrent = (confirmed: string, current: string | null): boolean => current === confirmed;

export function checkoutStale(input: { confirmed: string; current: string | null; number: number }) {
  const now = input.current && input.current !== input.confirmed ? `，现在是 ${shortSha(input.current)}` : "";
  return {
    title: "PR 已更新，没有检出",
    description: `确认的提交是 ${shortSha(input.confirmed)}${now}。刷新后确认新的提交再检出。`,
  };
}

export type CheckoutFailure = {
  title: string;
  text: string;
  /** The panel should offer to read the PR again. */
  refresh: boolean;
  /** The machine may have switched; the person has to look there. */
  uncertain: boolean;
};

type Where = { machine: string; repo: string; number: number };

/** Why the writer refused a repository it cannot check out safely, when its `unavailable` reply says (contract #800: an
 * optional closed `detail` of a rejected `unavailable`). No writer sends it yet and the protocol parser does not carry it, so
 * today every `unavailable` reads as the generic copy; an unknown value reads as the generic copy too. */
export type CheckoutDetail = "partial_clone" | "sparse_checkout" | "git_filter" | "unsupported_config";

export const isCheckoutDetail = (value: unknown): value is CheckoutDetail =>
  value === "partial_clone" || value === "sparse_checkout" || value === "git_filter" || value === "unsupported_config";

/** The `detail` a thrown checkout error carries, when it is a known value (it rides next to `code`; contract #800). */
export const checkoutDetailOf = (error: unknown): CheckoutDetail | undefined => {
  const detail = typeof error === "object" && error !== null && "detail" in error ? error.detail : undefined;
  return isCheckoutDetail(detail) ? detail : undefined;
};

/** What each refused repository shape means for the person: nothing was changed, and what to do about it. */
const detailText = (detail: CheckoutDetail, { machine, repo }: Where): string => {
  switch (detail) {
    case "partial_clone":
      return `部分克隆的仓库无法检出：${machine} 上的 ${repo} 是部分克隆（缺少部分文件内容），Bosun 不能在其中检出 PR。工作区没有被改动。请在 ${machine} 上自己检出这个 PR，或在这个仓库的完整克隆项目里新开线程再试。`;
    case "sparse_checkout":
      return `稀疏检出的仓库无法检出：${machine} 上的 ${repo} 只检出了部分目录，Bosun 不能在其中检出 PR。工作区没有被改动。请在 ${machine} 上自己检出这个 PR，或在这个仓库的完整检出项目里新开线程再试。`;
    case "git_filter":
      return `配置了 Git 过滤器（例如 Git LFS）的仓库无法检出：Bosun 不会运行仓库里配置的外部程序。工作区没有被改动。请在 ${machine} 上自己检出这个 PR。`;
    case "unsupported_config":
      return `${machine} 上 ${repo} 的 Git 配置不受支持（例如外部引用、自定义合并或比较程序），无法检出。工作区没有被改动。请在 ${machine} 上自己检出这个 PR。`;
  }
};

/** Every refusal and every failure of the command, from the machine's reason (or the client's own code) to what the person can do.
 * An unrecognised code reads as an uncertain result: success is never claimed, and neither is a clean refusal. */
export function checkoutFailure(code: string | undefined, where: Where & { title?: string; detail?: unknown }): CheckoutFailure {
  const failure = reasonOf(code, where);
  // Only an `unavailable` refusal carries a detail; on any other code it is ignored.
  if (code === "unavailable" && isCheckoutDetail(where.detail)) {
    return { ...failure, text: named(detailText(where.detail, where), where.title) };
  }
  return { ...failure, text: named(failure.text, where.title) };
}

function reasonOf(code: string | undefined, { machine, repo, number }: Where): CheckoutFailure {
  const refused = (text: string, refresh = false): CheckoutFailure => ({ title: "没有检出", text, refresh, uncertain: false });
  switch (code) {
    case "delivery_unknown":
      return {
        title: "无法确认检出结果",
        text: `${machine} 可能已经切换了工作区，也可能没有。请在该机器上查看当前分支，确认后再决定是否重试。`,
        refresh: false, uncertain: true,
      };
    case "offline":
      return refused(`与 ${machine} 的连接已断开，没有发送。恢复连接后重试。`);
    case "not_sent":
    case "mailbox_full":
      return refused(`没有发送到 ${machine}。稍后重试。`);
    case "stale":
      return refused(`PR 的提交已变化，或这个线程的项目绑定已变化。刷新后确认新的提交再检出。`, true);
    case "expired":
      return refused(`请求在 ${machine} 执行前已过期。重试一次。`);
    case "unsupported_op":
      return refused(`${machine} 上的 Bosun 版本还不支持检出。升级后再试。`);
    case "invalid":
      return refused("请求无效。刷新 PR 后重试。", true);
    case "not_client":
    case "fork":
    case "wrong_account":
    case "missing_checkpoint":
    case "list_behind":
      return refused("这台设备现在不能向该机器发出检出。重新打开 Bosun 后重试。");
    case "unknown_project":
      return refused("这个线程不在项目里，没有可检出的工作区。");
    case "read_only_thread":
      return refused("这是导入的只读线程，不能检出。");
    case "not_found":
      return refused(`${machine} 上找不到这个线程的项目，或项目没有登记 ${repo}，或 #${number} 在 GitHub 上不存在。`);
    case "busy":
      return refused("该线程的工作区正在运行或被占用。等它结束后重试。");
    case "conflict":
      return refused("工作区有未提交、已暂存或未跟踪的改动，子模块有改动，或有未完成的 Git 操作，或同名分支已被占用。提交或暂存改动后重试。");
    case "unavailable":
      return refused(`${machine} 上的 Git 暂时不可用，或 GitHub 限流、超时。工作区没有被改动。稍后重试。`);
    case "gh_missing":
      return refused(`${machine} 上没有安装 gh（GitHub CLI）。安装并登录后重试。`);
    case "gh_not_logged_in":
      return refused(`${machine} 上的 gh 没有登录 GitHub。在该机器上运行 gh auth login 后重试。`);
    case "github_no_access":
      return refused(`${machine} 上登录的 GitHub 账号读不了 ${repo}。检查该机器的 gh 登录账号。`);
    default:
      return {
        title: "无法确认检出结果",
        text: `没有收到 ${machine} 的明确回复。请在该机器上查看当前分支，确认后再决定是否重试。`,
        refresh: false, uncertain: true,
      };
  }
}

/** Only an applied result for exactly the confirmed revision reads as done: the machine, the thread and the branch are named. The
 * result is the same whether the writer switched or the branch was already checked out at that commit, so the copy says neither. */
export function checkoutDone(input: { machine: string; thread: string; title: string; repo: string; number: number; headSha: string }) {
  const branch = checkoutBranch(input.thread, input.number, input.headSha);
  return {
    branch,
    title: "已检出",
    description: named(`已在 ${input.machine} 检出 ${input.repo} #${input.number}（${shortSha(input.headSha)}）。`, input.title) + `\n分支：${branch}`,
  };
}
