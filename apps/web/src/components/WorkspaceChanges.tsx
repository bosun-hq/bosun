import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import {
  listsWorkspaceChanges,
  type BosunDataSource,
  type ThreadId,
  type ThreadSummary,
  type WorkspaceChange,
  type WorkspaceChanges,
  type WorkspaceFileDiff,
} from "@bosun/client-core";
import { DiffView, type DiffLayout } from "./DiffView.tsx";
import { ActionButton, Waiting } from "./kit.tsx";

const KIND_LABEL: Record<WorkspaceChange["kind"], string> = { add: "新增", update: "修改", delete: "删除" };

/** Keeps the last answer on screen while the next one is on its way. */
function useAnswer<T>(ask: () => Promise<T>, active: boolean) {
  const [answer, setAnswer] = useState<{ value?: T; error?: string; loading: boolean }>({ loading: false });
  const latest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    setAnswer(before => ({ ...before, loading: true }));
    const next = await ask().then(
      value => ({ value, loading: false }),
      (err: unknown) => ({ error: err instanceof Error && err.message ? err.message : "没有成功，请重试。", loading: false }),
    );
    if (latest.current === request) setAnswer(next);
  }, [ask]);
  useEffect(() => {
    if (!active) return;
    void load();
    return () => {
      latest.current++;
    };
  }, [active, load]);
  return { ...answer, load };
}

interface Shown {
  layout?: DiffLayout;
  /** What the button of a file does, unless there is no file to show. */
  openerOf?: (path: string, gone: boolean) => { onOpenFile?: (line?: number) => void };
}

/** With `base`, everything since that commit. Without it, what is not in a commit yet. */
export function FileDiff({ source, threadId, file, base, layout, openerOf }: Shown & { source: BosunDataSource; threadId: ThreadId; file: WorkspaceChange; base?: string | undefined }) {
  const ask = useCallback((): Promise<WorkspaceFileDiff> => source.workspaceDiff!(threadId, file, base), [source, threadId, file, base]);
  const { value: diff, error } = useAnswer(ask, true);
  if (error) return <div role="alert">{error}</div>;
  if (!diff) return <div role="status"><Waiting>正在读取…</Waiting></div>;
  if (diff.binary) return <div>这是二进制文件，不显示内容。</div>;
  if (diff.lines.length === 0) return <div>没有可显示的文字改动。</div>;
  return (
    <>
      <DiffView diff={diff} {...(layout ? { layout } : {})} {...openerOf?.(file.path, file.kind === "delete")} />
      {diff.truncated && <div>改动太长，这里只显示开头。</div>}
    </>
  );
}

/** What Git says about the folder now. It includes files that commands wrote, but not who changed them. */
export function WorkspaceChangesSection({ source, thread, ...shown }: Shown & { source: BosunDataSource; thread: ThreadSummary }) {
  const machine = source.machines().find(m => m.id === thread.location.machineId);
  const active = Boolean(source.workspaceChanges && source.workspaceDiff) && listsWorkspaceChanges(thread, machine);
  const { id, running } = thread;
  // A run that starts or ends may have changed files. In between, the person can ask again.
  const ask = useCallback((): Promise<WorkspaceChanges> => source.workspaceChanges!(id), [source, id, running]);
  const { value: changes, error, loading, load } = useAnswer(ask, active);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  const toggle = (path: string) =>
    setOpen(before => {
      const next = new Set(before);
      if (!next.delete(path)) next.add(path);
      return next;
    });

  return (
    <section className="bosun-workspace-changes" data-testid="workspace-changes" aria-label="工作文件夹里未提交的改动">
      <div className="bosun-workspace-changes__head">
        <span>工作文件夹里未提交的改动</span>
        {active && (
          <ActionButton type="button" className="bosun-chrome-icon-btn" aria-label="重新读取改动" disabled={loading} onClick={() => load()}>
            <RefreshCw size={13} strokeWidth={1.8} />
          </ActionButton>
        )}
      </div>
      {!active ? (
        <div>{machine?.online ? "这台机器上的 Bosun 需要更新，才能显示命令写入的文件。" : "连上这台机器后，才能显示命令写入的文件。"}</div>
      ) : error ? (
        <div role="alert">{error}</div>
      ) : !changes ? (
        <div role="status"><Waiting>正在读取…</Waiting></div>
      ) : !changes.git ? (
        <div>这个文件夹没有使用 Git，看不到命令写入的文件。</div>
      ) : (
        <>
          <div>来自 Git 的当前状态，包括命令写入的文件。不一定是本线程改的，也可能是你或其他线程的改动。</div>
          {changes.files.length === 0 && <div>没有未提交的改动。</div>}
          {changes.files.map(file => (
            <React.Fragment key={file.path}>
              <button
                type="button"
                className="bosun-workspace-changes__file"
                data-testid={`workspace-change:${file.path}`}
                aria-expanded={open.has(file.path)}
                onClick={() => toggle(file.path)}
              >
                {open.has(file.path) ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                <span className="mono truncate" style={{ flex: 1, color: "var(--title)" }}>{file.path}</span>
                <span>{KIND_LABEL[file.kind]}</span>
              </button>
              {open.has(file.path) && <FileDiff source={source} threadId={id} file={file} {...shown} />}
            </React.Fragment>
          ))}
          {changes.truncated && <div>改动的文件太多，这里只列出一部分。</div>}
        </>
      )}
    </section>
  );
}
