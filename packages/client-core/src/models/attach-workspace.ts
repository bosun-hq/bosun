// Attaching a new thread to an existing worktree, and the base of a new one (workspace design §3, protocol §5.11): what
// the writer's `project_workspaces` listing reads as, the base menu and its memory, and the copy of attached and held
// workspaces. Pure, so `bun test` covers it (tests/client-workspaces).
import type { ProjectBranch, ProjectCommit, ProjectWorkspaces, ProjectWorktree, RetainedWorktree, WorkspaceView } from "@bosun/protocol";

export const WORKSPACE_STATE_LABEL: Record<WorkspaceView["state"], string> = {
  active: "活跃", kept: "保留", eligible: "可清理", cleaned: "已清理",
};

/** How long a listing is reused for one machine and project before it is asked for again. */
export const LISTING_TTL_MS = 30_000;

export const ATTACH_LABEL = "已有工作树";
export const ATTACH_EMPTY = "没有可用的工作树。新工作树会创建一个。";
export const ATTACH_FOOTER = "关联到已有工作树后，这个工作树会一直保留，直到所有关联的线程被删除。";
export const ATTACH_TRUNCATED = "还有更多工作树未显示";
export const ATTACH_ESTIMATE = "按已同步的线程估计";
export const ATTACH_RECHECK = "重新检查";

export const BLOCKED_TEXT: Record<NonNullable<ProjectWorktree["blocked"]>, string> = {
  busy: "这个工作树正在被准备、清理或检出，或者上次的清理没有完成，或者有会话正在其中继续；在此之前不能关联",
  unavailable: "暂时无法验证这个工作树（例如没有访问权限，或所在的卷重新挂载过），不能关联",
  full: "已有 32 个线程在用这个工作树",
  identity: "这个工作树所在的文件系统不能可靠识别目录（例如网络卷），不能关联",
  unknown: "暂时不能关联",
};

const short = (commit: string) => commit.slice(0, 7);
export const branchName = (ref: string): string => ref.replace(/^refs\/(heads|remotes)\//, "");
export const worktreeBranch = (branch: string | null, head: string): string => branch ? branchName(branch) : `游离 HEAD ${short(head)}`;

/** Where a candidate came from, naming the owner thread when this device knows it. */
export function sourceLabel(row: Pick<ProjectWorktree, "source" | "task" | "owner">, titleOf: (thread: string) => string | undefined): string {
  if (row.source === "linked") return "手动创建的工作树";
  const label = row.task ? "任务工作树" : "线程工作树";
  const title = row.owner ? titleOf(row.owner) : undefined;
  return title ? `${label} · ${title}` : label;
}

/** `N 个线程在用`, marked as an estimate when the writer names threads this device does not know, or more than it names. */
export function usersText(row: Pick<ProjectWorktree, "threads" | "threadCount">, known: (thread: string) => boolean): string {
  const estimate = row.threadCount > row.threads.length || row.threads.some(thread => !known(thread));
  return `${row.threadCount} 个线程在用${estimate ? `（${ATTACH_ESTIMATE}）` : ""}`;
}

export type AttachRow = {
  id: string;
  title: string;
  detail: string;
  badges: string[];
  /** Why it cannot be chosen; absent for an attachable one. */
  blocked?: string;
  /** Verification may succeed later: the row offers 重新检查. */
  recheck: boolean;
  /** The threads the writer names that this device knows are running. */
  running: boolean;
};

export type ThreadLookup = {
  title: (thread: string) => string | undefined;
  running: (thread: string) => boolean;
};

/** The picker's rows, in the writer's order, so that two devices show the same list. */
export function attachRows(listing: ProjectWorkspaces, threads: ThreadLookup, ago: (at: number) => string): AttachRow[] {
  const known = (thread: string) => threads.title(thread) !== undefined;
  return listing.worktrees.map(row => ({
    id: row.worktree,
    title: worktreeBranch(row.branch, row.head),
    detail: [sourceLabel(row, threads.title), short(row.head),
      row.dirty === true ? "有改动" : row.dirty === null ? "状态未知" : "",
      usersText(row, known), row.lastUsedAt === null ? "" : ago(row.lastUsedAt)].filter(Boolean).join(" · "),
    badges: [row.pinned ? "📌" : "", row.state ? WORKSPACE_STATE_LABEL[row.state] : ""].filter(Boolean),
    ...(row.blocked && { blocked: BLOCKED_TEXT[row.blocked] }),
    recheck: row.blocked === "unavailable",
    running: row.threads.some(threads.running),
  }));
}

/** The composer line of a chosen worktree: `已有工作树 · <branch> · N 个线程在用`. */
export function attachLine(row: ProjectWorktree, known: (thread: string) => boolean): string {
  return [ATTACH_LABEL, worktreeBranch(row.branch, row.head), usersText(row, known)].join(" · ");
}

// ---- 新工作树「基于」 ----

export const REMOTE_NOTE = "合并到这个远程分支后可自动清理；通过 squash 合并的 PR 需要本地分支才能识别";
export const COMMIT_NOTE = "按提交创建的工作树不会自动清理，除非手动清理或丢弃";
export const REMOTE_SECTION_NOTE = "上次获取的状态";
export const BASE_GONE = "上次的分支已不存在";
/** More entries than this and the phone's base sheet offers a search field. */
export const BASE_SEARCH_OVER = 20;

export type BaseEntry = { value: string; label: string; detail?: string };
export type BaseSection = { id: "local" | "remote" | "commits"; title: string; subtitle?: string; entries: BaseEntry[] };

export type BaseMenu = {
  /** What omitting `base` means: the checkout's current branch. */
  defaultLabel: string;
  sections: BaseSection[];
  /** The value to send; null for the default. */
  selected: string | null;
  note: string | null;
  /** A remembered ref the listing could not fit: kept, and shown first. */
  unlisted?: BaseEntry;
};

const isRemote = (ref: string) => ref.startsWith("refs/remotes/");
const isRef = (value: string) => value.startsWith("refs/");

const branchEntry = ({ ref }: ProjectBranch): BaseEntry => ({ value: ref, label: branchName(ref) });
const commitEntry = ({ commit, subject }: ProjectCommit): BaseEntry => ({ value: commit, label: short(commit), detail: subject });

/**
 * The menu for a listing and a choice (made now, else remembered). A remembered ref that is gone falls back to the
 * default; one that may only be missing from a capped list stays, and the writer checks it at creation.
 */
export function baseMenu(listing: ProjectWorkspaces, choice: string | null | undefined): BaseMenu {
  const sections: BaseSection[] = [
    { id: "local" as const, title: "本地分支", entries: listing.branches.filter(row => !isRemote(row.ref)).map(branchEntry) },
    { id: "remote" as const, title: "远程跟踪分支", subtitle: REMOTE_SECTION_NOTE,
      entries: listing.branches.filter(row => isRemote(row.ref)).map(branchEntry) },
    { id: "commits" as const, title: "最近提交", entries: listing.commits.map(commitEntry) },
  ].filter(section => section.entries.length > 0);
  const defaultLabel = `基于 ${listing.checkout.branch ? branchName(listing.checkout.branch) : short(listing.checkout.head)}（当前）`;
  const listed = !!choice && sections.some(section => section.entries.some(entry => entry.value === choice));
  const unlisted = choice && !listed && isRef(choice) && listing.truncated.branches
    ? { value: choice, label: `${branchName(choice)}（未列出）` } : undefined;
  const selected = listed || unlisted ? choice! : null;
  const note = selected ? (isRemote(selected) ? REMOTE_NOTE : isRef(selected) ? null : COMMIT_NOTE)
    : choice && isRef(choice) ? BASE_GONE : null;
  return { defaultLabel, sections, selected, note, ...(unlisted && { unlisted }) };
}

/** The label of the base in force: `基于 main`. */
export function baseLabel(menu: BaseMenu): string {
  if (menu.selected === null) return menu.defaultLabel;
  const entry = menu.unlisted?.value === menu.selected ? menu.unlisted
    : menu.sections.flatMap(section => section.entries).find(entry => entry.value === menu.selected)!;
  return `基于 ${entry.label}`;
}

export function searchBase(sections: readonly BaseSection[], query: string): BaseSection[] {
  const needle = query.trim().toLowerCase();
  return needle ? sections.map(section => ({ ...section,
    entries: section.entries.filter(entry => `${entry.label} ${entry.detail ?? ""}`.toLowerCase().includes(needle)) }))
    .filter(section => section.entries.length > 0) : [...sections];
}

/** Remembered bases, keyed `machineId/projectId`, oldest written first; the default forgets the entry. */
export type RememberedBases = Record<string, string>;
export const REMEMBERED_BASES = 200;

export function readRememberedBases(value: unknown): RememberedBases {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value).filter((entry): entry is [string, string] =>
    typeof entry[1] === "string" && entry[1].length > 0 && entry[1].length <= 1024);
  return Object.fromEntries(entries.slice(-REMEMBERED_BASES));
}

export function rememberBase(saved: RememberedBases, key: string, base: string | null): RememberedBases {
  const { [key]: _, ...rest } = saved;
  return base === null ? rest : Object.fromEntries(Object.entries({ ...rest, [key]: base }).slice(-REMEMBERED_BASES));
}

// ---- An attached thread, and the owner of a held workspace ----

export const ATTACHED_MANAGED_NOTE = "有线程关联时这个工作树不会被清理。删除关联的线程后才会恢复清理。";
export const ATTACHED_USER_NOTE = "Bosun 不会修改、清理、移动或删除这个目录。";
export const MISSING_TEXT = "工作树已不存在或已被替换";
export const MISSING_COMPOSER_TEXT = "这个线程的工作树已不存在，不能继续发送";
export const UNREACHABLE_TEXT = "暂时无法访问工作树";
export const ATTACHED_CHECKOUT_TEXT = "已有工作树中不能切换到 PR 分支";
export const HELD_TEXT = "有线程关联到这个工作树，在这些线程被删除前不会自动清理，也不能手动清理或丢弃";
export const ATTACHING_TEXT = "有线程正在关联到这个工作树";
export const ARCHIVE_KEEPS_TEXT = "归档不会解除关联；需要删除关联的线程";
export const SHOW_ATTACHED_LABEL = "查看关联的线程";

/** What the owner's chip says while its item is held. */
export function heldText(attached: readonly string[] | undefined): string {
  return attached?.length ? `${HELD_TEXT}（${attached.length} 个线程）` : ATTACHING_TEXT;
}

// ---- Settings → 项目 ----

export const SETTINGS_PARALLEL = 8;
export const RETAINED_TEXT = "所属线程已删除";
export const heldRowText = (count: number): string => `已关联 ${count} 个线程 · 不会清理`;
export const retainedRowText = (row: Pick<RetainedWorktree, "attachedCount">): string =>
  row.attachedCount > 0 ? `${RETAINED_TEXT} · 已关联 ${row.attachedCount} 个线程 · 删除这些线程前会一直保留` : RETAINED_TEXT;

/** At most `limit` listings are asked for at once. */
export async function pooledListings<T, R>(items: readonly T[], work: (item: T) => Promise<R>, limit = SETTINGS_PARALLEL): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let index = next++; index < items.length; index = next++) results[index] = await work(items[index]!);
  }));
  return results;
}

// ---- Continuing imported history ----

export const CONTINUE_UNAVAILABLE_TITLE = "无法在这台机器上继续这个会话";
export const CONTINUE_UNAVAILABLE_TEXT =
  "会话的目录或原生会话目前不可用（例如目录已移动、会话已更改，或所在的工作树已关联到其他线程）。可以在同一项目中新建线程。";
