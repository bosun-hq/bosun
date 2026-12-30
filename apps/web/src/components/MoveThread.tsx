import React, { useEffect, useRef, useState } from "react";
import { Check, X } from "lucide-react";
import {
  isReachable,
  buildModelChoice,
  formatRelativeTime,
  isMachineOffline,
  isThreadHandedOver,
  projectPlaces,
  projectRemote,
  runtimeCatalogs,
  runtimeMeta,
  sameDirectory,
  startingMode,
  successorOf,
  type BosunDataSource,
  type Machine,
  type MachineId,
  type MoveThreadResult,
  type ProjectHomes,
  type ProjectInfo,
  type RuntimeId,
  type ThreadId,
  type ThreadMoveStatus,
  type ThreadSummary,
} from "@bosun/client-core";
import { AddRepositoryDialog, canCloneOn } from "./AddRepositoryDialog.tsx";
import { ChoiceSelect } from "./FormControls.tsx";
import { ChangeArrow, ChangeDivider } from "./ChangeDivider.tsx";
import { Icon } from "./Icon.tsx";
import { StatusDot } from "./Primitives.tsx";
import { useModalFocus } from "./useModalFocus.ts";
import { ActionButton } from "./kit.tsx";
import { listedName, machinesInUse, replacedBy } from "../state/machine-roster.ts";

/** Whether this thread can be carried on by another machine. */
export function canMoveThread(source: BosunDataSource, thread: ThreadSummary | null | undefined): boolean {
  if (!thread || !source.moveThread || thread.location.machineRemoved || isThreadHandedOver(thread)) return false;
  const machine = source.machines().find(m => m.id === thread.location.machineId);
  return Boolean(machine?.supportsThreadMove) && !source.threadMove?.(thread.id);
}

const REASONS: Record<string, string> = {
  open_subtasks: "还有没结束的子任务，先结束它们。",
  is_subtask: "这是一个还没结束的子任务，不能单独换机器。",
  workspace_attached: "还有别的线程在用同一个工作树，先结束它们。",
  submodules: "仓库里有子模块，不能打包。先提交并推送。",
  git_lfs: "仓库用了 Git LFS，不能打包。先提交并推送。",
  git_filter: "仓库设置了 Git 过滤器，不能打包。先提交并推送。",
  git_operation: "仓库正在合并或变基，先完成它。",
  shallow_repository: "仓库只有部分历史，不能打包。先在那台机器上拉取完整历史。",
  not_repo_root: "线程的目录不是仓库的根目录，不能打包。",
  too_large: "改动超过 64 MB，不能打包。先提交并推送。",
  not_readable: "有文件读不了，不能打包。",
  timeout: "打包用的时间太长，请重试。",
  missing_commits: "新机器上的仓库缺少需要的提交，先在那里拉取最新代码。",
  conflict: "改动没能在新机器上还原。",
  package_unavailable: "新机器没能取到打包好的改动，请重试。",
  disconnected: "连接断开了，请重试。",
  offline: "当前已离线，重新连接后再试。",
  denied: "机器拒绝了这次操作。",
  expired: "命令到得太晚，请重试。",
  unsupported: "机器上的 Bosun 版本不支持换机器，请先升级。",
};

export function moveError(reason: unknown): string {
  const code = (reason as { code?: string } | null)?.code ?? "";
  if (code === "moving" || code === "closed") return "这个线程已经在换机器，或者已经搬走。";
  if (code === "delivery_unknown" || code === "too_early" || code === "not_here" || code === "thread_exists") {
    return (reason as Error).message;
  }
  return REASONS[code] ?? "没有搬成，请重试。";
}

interface Target {
  machine: Machine;
  /** The project's directory there. */
  projectId?: string;
  /** The same directory on a computer that was set up again. Its files are still there. */
  folder?: ProjectInfo;
  note: string;
  /** Can be chosen now. */
  ready: boolean;
  clonable: boolean;
}

function findTargets(source: BosunDataSource, homes: ProjectHomes, thread: ThreadSummary): { targets: Target[]; remote?: string; local: boolean } {
  const machines = source.machines();
  const connected = source.connection() === "connected";
  const { machineId, projectId } = thread.location;
  const members = [...(homes.ofThread(thread.id)?.members ?? []), ...(projectId ? [{ machineId, projectId }] : [])];
  const remote = projectId ? projectRemote([{ machineId, projectId }], machines) ?? projectRemote(members, machines) : undefined;
  const now = replacedBy(source, machineId)?.id;
  const targets = projectPlaces(members, machinesInUse(source)).filter(p => p.machine.id !== machineId).map(({ machine, projectId: known }): Target => {
    const folder = machine.id === now && projectId ? sameDirectory(machines.find(m => m.id === machineId), projectId, machine) : undefined;
    // Without a remote address, a directory of the same name on another computer is not this project.
    const there = folder?.id ?? (remote ? known : undefined);
    const able = Boolean(machine.supportsThreadMove && (thread.role !== "project" || machine.supportsProjectChat));
    const online = connected && isReachable(machine);
    // Without a remote address, the whole repository travels with the thread.
    const missing = Boolean(remote && !there);
    return {
      machine,
      ...(there ? { projectId: there } : {}),
      ...(folder ? { folder } : {}),
      note: isMachineOffline(machine, connected)
        ? `离线${machine.lastSeenAt ? `，最后同步 ${formatRelativeTime(machine.lastSeenAt)}` : ""}`
        : !able
          ? "Bosun 版本太旧，请先升级"
          : missing
            ? "没有这个仓库"
            : remote
              ? "已有仓库"
              : folder
                ? "已有这个项目文件夹"
                : projectId && machine.id === now
                  ? "没有登记这个项目文件夹"
                  : "在线",
      ready: online && able && !missing && runtimeCatalogs(machine).length > 0,
      clonable: online && able && missing && canCloneOn(source, machine),
    };
  });
  return { targets, ...(remote ? { remote } : {}), local: Boolean(projectId && !remote) };
}

const STEPS: Record<ThreadMoveStatus["step"], string> = {
  preparing: "正在停下当前的工作，打包改动",
  creating: "正在新机器上还原，建立线程",
  finishing: "正在收尾",
  stopped: "中途停下了，还没有搬完。",
};

/** Asks where a thread should go on, moves it, and tells what stayed behind. */
export function MoveThreadDialog({
  source,
  homes,
  threadId,
  resume = false,
  away,
  hidden,
  onAwayChange,
  onClose,
  onMoved,
}: {
  source: BosunDataSource;
  homes: ProjectHomes;
  threadId: ThreadId;
  /** Goes on with a move that stopped halfway. */
  resume?: boolean;
  /** The user closed the window while the move goes on. */
  away: boolean;
  /** Away, or waiting behind the window of another move. */
  hidden: boolean;
  onAwayChange: (away: boolean) => void;
  onClose: () => void;
  /** `follow` says that the user waited for it, or asked to see the thread. */
  onMoved: (threadId: ThreadId, follow: boolean) => void;
}) {
  const thread = source.thread(threadId)?.summary;
  const { targets, remote, local } = thread ? findTargets(source, homes, thread) : { targets: [], remote: undefined, local: false };
  const [picked, setPicked] = useState<MachineId | null>(null);
  const [runtime, setRuntime] = useState<RuntimeId | null>(null);
  const [running, setRunning] = useState(resume);
  const [cloning, setCloning] = useState<MachineId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<MoveThreadResult | null>(null);
  const dialog = useRef<HTMLFormElement>(null);
  const started = useRef(false);
  // A move can take minutes. What it does at the end depends on the screen then, not on the one it started from.
  const latest = useRef({ away, onMoved, onAwayChange });
  latest.current = { away, onMoved, onAwayChange };
  const shown = !hidden && !cloning;
  useModalFocus(dialog, !hidden);
  useEffect(() => {
    // Also when the content changes under the focus: the buttons of the last step are gone then.
    if (shown && !dialog.current?.contains(document.activeElement)) dialog.current?.focus();
  }, [shown, running, result]);

  const target = targets.find(t => t.machine.id === picked && t.ready) ?? targets.find(t => t.ready);
  const catalogs = runtimeCatalogs(target?.machine ?? null);
  const wanted = thread?.location.runtimeId;
  const catalog = catalogs.find(c => c.runtimeId === runtime) ?? catalogs.find(c => c.runtimeId === wanted) ?? catalogs[0];
  const sameRuntime = catalogs.some(c => c.runtimeId === wanted);
  const connected = source.connection() === "connected";
  const old = source.machines().find(m => m.id === thread?.location.machineId);
  const oldName = old?.name ?? thread?.location.machineName ?? "";
  const oldOffline = isMachineOffline(old, connected);
  const current = thread && replacedBy(source, thread.location.machineId);
  const folder = target?.folder;
  // A thread that worked in the project's directory itself goes on with every file in it.
  const inFolder = Boolean(folder && thread?.location.workspaceMode === "main");
  const status = source.threadMove?.(threadId);

  const run = async (work: () => Promise<MoveThreadResult>) => {
    setRunning(true);
    setError(null);
    try {
      const done = await work();
      if (done.skipped.length > 0 || done.schedules > 0) {
        setResult(done);
        setRunning(false);
        latest.current.onAwayChange(false);
      } else {
        latest.current.onMoved(done.threadId, !latest.current.away);
      }
    } catch (reason) {
      setError(moveError(reason));
      setRunning(false);
      latest.current.onAwayChange(false);
    }
  };

  useEffect(() => {
    if (!resume || started.current) return;
    started.current = true;
    void run(() => source.finishMove!(threadId));
  }, []);

  const close = () => {
    if (running) {
      // The move goes on, and the dialog comes back if there is something to say.
      onAwayChange(true);
    } else if (result) onMoved(result.threadId, false);
    else onClose();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && shown) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!thread) return null;
  // A move that got stuck is finished or cancelled in the thread, not started again.
  const stuck = resume || Boolean(status);
  const blocked = !connected
    ? "当前已离线，重新连接后可以换机器。"
    : targets.length === 0
      ? "账号里只有这一台机器。连接另一台后可以换过去。"
      : !target && targets.some(t => t.clonable)
        ? "先把仓库克隆到要换过去的机器上。"
        : !target
          ? "现在没有可以换过去的机器。"
          : null;

  const submit = () => {
    if (!target || !catalog || blocked || running) return;
    const same = catalog.runtimeId === wanted;
    const { model, effort, permissionMode } = thread.location;
    const known = same ? catalog.models.find(m => m.id === model) : undefined;
    const choice = known ? { model: known.id, effort } : buildModelChoice(catalog);
    setPicked(target.machine.id);
    void run(() => source.moveThread!(threadId, {
      machineId: target.machine.id,
      ...(target.projectId ? { projectId: target.projectId } : {}),
      ...(inFolder ? { workspaceMode: "main" as const } : {}),
      runtimeId: catalog.runtimeId,
      ...(choice.model ? { model: choice.model } : {}),
      ...(choice.effort ? { effort: choice.effort } : {}),
      permissionMode: startingMode(target.machine, catalog.runtimeId, permissionMode),
    }));
  };

  const targetName = status?.machineName ?? target?.machine.name;
  const inRepo = Boolean(remote || local);
  const goes = [
    "对话的内容、名称和置顶",
    ...(thread.role === "project" ? ["项目的目标、规则和决定"] : []),
    ...(thread.brief?.text ? ["需求文档"] : []),
    ...(thread.tickets?.some(t => !t.closed) ? ["记下的待做"] : []),
    ...(oldOffline ? [] : [
      inRepo ? "没有推送的提交、没有提交的改动" : "临时目录里的文件",
      "排队的消息",
    ]),
  ];
  const stays = [
    ...(oldOffline
      ? [
          ...(inFolder ? [] : [folder ? "原来工作树里的改动" : inRepo ? "没有推送的提交和改动" : "临时目录里的文件"]),
          "排队的消息",
        ]
      : [
          "密钥和 .env 等凭据文件",
          ...(inRepo ? ["被 Git 忽略的文件，例如依赖和构建结果"] : []),
        ]),
    "定时任务和唤醒，会取消",
    "只在这次对话里有效的授权，会重新问你",
  ];

  return (
    <>
      <div
        className="bosun-modal-backdrop"
        data-testid="move-thread-dialog"
        hidden={!shown}
        onMouseDown={e => {
          if (e.target === e.currentTarget && !running) close();
        }}
      >
        <form
          ref={dialog}
          className="bosun-modal"
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-labelledby="move-thread-title"
          onSubmit={e => {
            e.preventDefault();
            e.stopPropagation();
            submit();
          }}
        >
          <header className="bosun-modal__head">
            <h2 id="move-thread-title" className="bosun-modal__title">
              {result ? "已经换好机器" : "换台机器继续"}
            </h2>
            <button type="button" className="bosun-modal__close" aria-label="关闭" onClick={close}>
              <X size={16} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </header>

          <div className="bosun-modal__body">
            {result ? (
              <MoveReport result={result} oldName={oldName} />
            ) : running ? (
              <div className="bosun-move__running" role="status" data-testid="move-running">
                <StatusDot tone="info" pulse />
                <span>
                  <strong>{targetName ? `正在搬到 ${targetName}` : "正在换机器"}</strong>
                  <small>{STEPS[status?.step ?? "preparing"]}。关掉这个窗口也会继续。</small>
                </span>
              </div>
            ) : stuck ? null : (
              <>
                {targets.length > 0 && (
                  <fieldset className="bosun-form-field bosun-move__targets">
                    <legend className="bosun-form-field__label">换到</legend>
                    <ul className="bosun-folders">
                      {targets.map(t => (
                        <li key={t.machine.id} data-testid={`move-target:${t.machine.id}`}>
                          <label className="bosun-folders__row">
                            <input
                              type="radio"
                              name="move-target"
                              value={t.machine.id}
                              checked={target === t}
                              disabled={!t.ready}
                              onChange={() => {
                                setPicked(t.machine.id);
                                setRuntime(null);
                                setError(null);
                              }}
                            />
                            <span className={`status-dot${t.machine.online ? " status-dot--success" : ""}`} aria-hidden="true" />
                            <span className="bosun-folders__two">
                              <span className="truncate">{t.machine.name}</span>
                              <small className="truncate">{t.note}</small>
                            </span>
                            {target === t && <Check size={16} strokeWidth={2} aria-hidden="true" />}
                          </label>
                          {t.clonable && (
                            <button
                              type="button"
                              className="btn btn--secondary btn--sm"
                              data-testid={`move-clone:${t.machine.id}`}
                              onClick={() => setCloning(t.machine.id)}
                            >
                              克隆
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </fieldset>
                )}

                {target && catalog && !sameRuntime && wanted && (
                  <div className="bosun-form-field">
                    <span className="bosun-form-field__label">运行时</span>
                    <ChoiceSelect<RuntimeId>
                      fullWidth
                      align="start"
                      ariaLabel="运行时"
                      testId="move-runtime"
                      value={catalog.runtimeId}
                      options={catalogs.map(c => ({ value: c.runtimeId, label: c.runtime }))}
                      onChange={setRuntime}
                    />
                    <span className="bosun-new-project__caption">{target.machine.name} 上没有可用的 {runtimeMeta(wanted).label}。</span>
                  </div>
                )}

                {oldOffline && (
                  <div className="bosun-move__warning" role="note" data-testid="move-offline-warning">
                    <strong>{current ? `${current.name} 重装前的注册已经归档` : `联系不上 ${oldName}`}</strong>
                    <p>
                      {old?.lastSeenAt ? `最后同步 ${formatRelativeTime(old.lastSeenAt)}。` : ""}
                      {current ? "这个线程不会在那里继续工作。" : "它可能还在继续工作。"}
                      {folder
                        ? inFolder ? `新线程直接在原来的项目文件夹 ${folder.path || folder.name} 里继续。` : `新线程从项目文件夹 ${folder.path || folder.name} 的最新提交开始。`
                        : remote ? "新线程从新机器的仓库里能找到的最新提交开始。"
                        : "新线程只有对话，没有文件。"}
                      {local && !folder && current && target?.machine.id === current.id
                        ? `${current.name} 上还没有登记原来的项目文件夹，要在里面继续，请先添加它。` : ""}
                    </p>
                  </div>
                )}

                {target && (
                  <div className="bosun-move__what">
                    <section>
                      <h3>会一起过去</h3>
                      <ul>{goes.map(line => <li key={line}>{line}</li>)}</ul>
                    </section>
                    <section>
                      <h3>{oldOffline ? "带不走" : "不会过去"}</h3>
                      <ul>{stays.map(line => <li key={line}>{line}</li>)}</ul>
                    </section>
                  </div>
                )}
              </>
            )}

            {error ? (
              <p className="bosun-new-project__caption" role="alert" data-testid="move-error">
                {error}
                {status ? "可以在线程里接着搬，或者取消。" : "原来的线程没有变，可以继续用。"}
              </p>
            ) : !running && !result && !stuck && (blocked || thread.running) ? (
              <p className="bosun-new-project__caption" role="status" data-testid="move-caption">
                {blocked ?? (oldOffline ? "" : "正在生成的回复会停下，换好后发一条消息就能接着做。")}
              </p>
            ) : null}
          </div>

          <footer className="bosun-modal__foot">
            {result ? (
              <button type="button" className="btn btn--primary" data-testid="move-open" onClick={() => onMoved(result.threadId, true)}>
                打开线程
              </button>
            ) : running || stuck ? (
              <button type="button" className="btn btn--secondary" onClick={close}>
                关闭
              </button>
            ) : (
              <>
                <button type="button" className="btn btn--secondary" onClick={close}>
                  取消
                </button>
                <button type="submit" className="btn btn--primary" data-testid="move-submit" disabled={Boolean(blocked) || !catalog}>
                  {target ? <span className="truncate">换到 {target.machine.name}</span> : "换过去"}
                </button>
              </>
            )}
          </footer>
        </form>
      </div>
      {cloning && remote && (
        <AddRepositoryDialog
          source={source}
          machineId={cloning}
          repository={remote}
          onClose={() => setCloning(null)}
          onAdded={machineId => {
            setPicked(machineId);
            setCloning(null);
          }}
        />
      )}
    </>
  );
}

function MoveReport({ result, oldName }: { result: MoveThreadResult; oldName: string }) {
  const files = result.skipped.length + result.skippedMore;
  return (
    <div className="bosun-move__what" data-testid="move-report">
      {files > 0 && (
        <section>
          <h3>{files} 个凭据文件留在 {oldName}</h3>
          <p>需要的话，在新机器上重新创建。</p>
          <ul className="mono">
            {result.skipped.map(path => <li key={path}>{path}</li>)}
            {result.skippedMore > 0 && <li>还有 {result.skippedMore} 个</li>}
          </ul>
        </section>
      )}
      {result.schedules > 0 && (
        <section>
          <h3>取消了 {result.schedules} 个定时任务</h3>
          <p>需要的话，在新线程里重新设置。</p>
        </section>
      )}
    </div>
  );
}

/** Stands where the composer was while a thread is moving, or after it moved. */
export function ThreadMoveNotice({
  source,
  threadId,
  onOpenThread,
  onFinish,
}: {
  source: BosunDataSource;
  threadId: ThreadId;
  onOpenThread?: (threadId: ThreadId) => void;
  onFinish?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, setNow] = useState(0);
  const thread = source.thread(threadId)?.summary;
  const status = source.threadMove?.(threadId);
  const cancelAt = status?.cancelAt;
  useEffect(() => {
    if (cancelAt === undefined || cancelAt <= Date.now()) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [cancelAt]);
  if (!thread || !isThreadMovedOrMoving(source, thread)) return null;

  const to = successorOf(thread);
  if (to) {
    const next = source.thread(to)?.summary;
    return (
      <div className="bosun-move-bar" role="note" data-testid="thread-moved">
        <p>
          <strong>{next ? `已搬到 ${next.location.machineName}` : "已搬到另一台机器"}</strong>
          <span>{next ? "这里只能查看之前的对话。" : "这台设备还没收到新的线程。"}</span>
        </p>
        {next && onOpenThread && (
          <button type="button" className="btn btn--primary btn--sm" data-testid="thread-moved-open" onClick={() => onOpenThread(to)}>
            去那里继续
          </button>
        )}
      </div>
    );
  }

  const running = status !== undefined && status.step !== "stopped";
  const wait = cancelAt === undefined ? 0 : cancelAt - Date.now();
  return (
    <div className="bosun-move-bar" role="status" data-testid="thread-moving">
      <p>
        <strong>
          {running && <StatusDot tone="info" pulse />}
          {status?.machineName ? `正在搬到 ${status.machineName}` : "正在换机器"}
        </strong>
        <span role={error ? "alert" : undefined}>
          {error ?? STEPS[status?.step ?? "stopped"]}
          {running && "。"}
          {!running && !error && wait > 0 && `${Math.ceil(wait / 60_000)} 分钟后可以取消。`}
        </span>
      </p>
      {!running && (
        <div>
          {source.cancelMove && cancelAt !== undefined && wait <= 0 && (
            <ActionButton
              type="button"
              className="btn btn--secondary btn--sm"
              data-testid="thread-move-cancel"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                setError(null);
                return source.cancelMove!(threadId)
                  .catch((reason: unknown) => setError(moveError(reason)))
                  .finally(() => setBusy(false));
              }}
            >
              {busy ? "正在取消…" : "取消换机器"}
            </ActionButton>
          )}
          {status?.canFinish && onFinish && (
            <button type="button" className="btn btn--primary btn--sm" data-testid="thread-move-finish" disabled={busy} onClick={onFinish}>
              接着搬
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Whether a thread takes no messages because of a move, also one that only this device knows about so far. */
export const isThreadMovedOrMoving = (source: BosunDataSource, thread: ThreadSummary): boolean =>
  isThreadHandedOver(thread) || Boolean(source.threadMove?.(thread.id));

/** Leads from the start of a thread to what was said before it moved here. */
export function EarlierPartLink({
  source,
  thread,
  empty,
  onOpenThread,
}: {
  source: BosunDataSource;
  thread: ThreadSummary;
  empty: boolean;
  onOpenThread?: (threadId: ThreadId) => void;
}) {
  const before = thread.continues ? source.thread(thread.continues)?.summary : undefined;
  const previous = before && successorOf(before) === thread.id
    ? before
    : source.threads().find(t => t.id === thread.id)?.earlier?.at(-1);
  if (!previous) return null;
  const [from, to] = [previous, thread].map(({ location }) => listedName(source, location.machineId) ?? location.machineName);
  return (
    <div className="bosun-earlier">
      <ChangeDivider
        testId="thread-earlier"
        summary={`从 ${from} 搬到了 ${to}`}
        action={onOpenThread && (
          <button type="button" className="bosun-inline-action" data-testid="thread-earlier-open" onClick={() => onOpenThread(previous.id)}>
            查看之前的对话
          </button>
        )}
      >
        <span className="change-divider__part">
          <span className="change-divider__old"><Icon name="monitor" size={15} />{from}</span>
          <ChangeArrow />
          <b><Icon name="monitor" size={15} />{to}</b>
        </span>
      </ChangeDivider>
      {empty && !isThreadHandedOver(thread) && <p>之前的对话已经交给新机器，发一条消息就能接着做。</p>}
    </div>
  );
}
