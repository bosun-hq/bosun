import React, { useEffect, useRef, useState } from "react";
import { unsentStart } from "../screens/NewThreadScreen.tsx";
import { ChevronDown, FileText, Folder, Plus, X } from "lucide-react";
import {
  buildModelChoice,
  createPendingAttachmentFromFile,
  defaultMachine,
  EMPTY_PROJECT_CONTEXT,
  runtimeCatalogs,
  strictestMode,
  type BosunDataSource,
  type PendingAttachment,
  type ProjectHomes,
  type ThreadId,
} from "@bosun/client-core";
import { AddRepositoryDialog, canAddRepository } from "./AddRepositoryDialog.tsx";
import { ChoiceSelect, type ChoiceOption } from "./FormControls.tsx";
import { useModalFocus } from "./useModalFocus.ts";

const NAME_MAX = 60;

/** Creates a project: a name, what it is for, and the files and directory it starts from. */
export function NewProjectDialog({
  source,
  homes,
  onClose,
  onOpenProject,
  onCreated,
}: {
  source: BosunDataSource;
  homes: ProjectHomes;
  onClose: () => void;
  onOpenProject: (key: string) => void;
  onCreated: (threadId: ThreadId) => void;
}) {
  const all = source.machines();
  const machines = all.filter(m => m.online);
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [machineId, setMachineId] = useState(() => defaultMachine([], machines)?.id ?? "");
  const [folderId, setFolderId] = useState<string | null>(null);
  const [files, setFiles] = useState<PendingAttachment[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  // Kept so that a retry after a failed first message does not create a second project.
  const createdId = useRef<ThreadId | null>(null);
  const goalSaved = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [discarding, setDiscarding] = useState(false);
  const [adding, setAdding] = useState(false);
  const dialog = useRef<HTMLFormElement>(null);
  useModalFocus(dialog);

  const dirty = Boolean(name.trim() || goal.trim() || folderId || files.length > 0);
  const dismiss = () => {
    if (busy || adding) return;
    if (dirty) setDiscarding(true);
    else onClose();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const machine = machines.find(m => m.id === machineId);
  const folder = machine?.projects.find(p => p.id === folderId);
  // Once this dialog created its project, the directory belongs to that one, and a retry has to finish it.
  const existing = folder && !createdId.current
    ? homes.list.find(h => h.chat && h.members.some(x => x.machineId === machineId && x.projectId === folder.id))
    : undefined;
  const catalog = runtimeCatalogs(machine ?? null)[0];
  const title = name.trim() || folder?.name || "";

  const blocked =
    source.connection() !== "connected"
      ? "当前已离线，重新连接后可以新建项目。"
      : !machine
        ? "没有在线的机器，连接一台机器后可以新建项目。"
        : !machine.supportsProjectChat
          ? `${machine.name} 上的 Bosun 版本还不支持项目对话，请先升级。`
          : !catalog
            ? `${machine.name} 上没有可用的运行时。`
            : null;

  const create = async () => {
    if (existing) {
      onOpenProject(existing.key);
      return;
    }
    if (blocked || !machine || !catalog || !title || busy) return;
    setBusy(true);
    setError(null);
    const choice = buildModelChoice(catalog);
    const cap = machine.permissionCaps?.[choice.runtimeId] ?? machine.permissionCap;
    try {
      createdId.current ??= await source.createThread({
        machineId: machine.id,
        ...(folder ? { projectId: folder.id } : {}),
        workspaceMode: folder ? "main" : "scratch",
        runtimeId: choice.runtimeId,
        ...(choice.model ? { model: choice.model } : {}),
        ...(choice.effort ? { effort: choice.effort } : {}),
        permissionMode: choice.runtimeId === "agy" ? "approval_required" : cap ? strictestMode("auto_edit", cap) : "auto_edit",
        role: "project",
        title,
        text: "",
      });
      const keepsGoal = Boolean(machine.supportsProjectContext && source.setProjectContext);
      if (keepsGoal && goal.trim() && !goalSaved.current) {
        await source.setProjectContext!(createdId.current, { ...EMPTY_PROJECT_CONTEXT, goal: goal.trim() });
        goalSaved.current = true;
      }
      const message = keepsGoal ? "" : goal.trim();
      if (message || files.length > 0) await source.sendMessage(createdId.current, message, files);
      onCreated(createdId.current);
    } catch (err) {
      // The chat may be there already. The next try must not make a second one.
      createdId.current ??= unsentStart(err, "")?.threadId ?? null;
      setError(err instanceof Error ? err.message : "新建项目失败，请重试。");
      setBusy(false);
    }
  };

  const addFiles = (added: readonly File[]) => setFiles(prev => [...prev, ...added.map(f => createPendingAttachmentFromFile(f))]);

  const drop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    setNote(null);
    const dropped: File[] = [];
    for (const item of Array.from(e.dataTransfer.items)) {
      const entry = item.webkitGetAsEntry?.();
      if (entry?.isDirectory) {
        // The browser gives only the name of a folder, so it has to be one that a machine already registered.
        const owner = [machine, ...machines].find(m => m?.projects.some(p => p.name === entry.name));
        if (owner) pickFolder(owner.id, owner.projects.find(p => p.name === entry.name)!.id);
        else setNote(`“${entry.name}”还没有添加，请点“添加仓库…”选择它。`);
      } else {
        const file = item.getAsFile();
        if (file) dropped.push(file);
      }
    }
    if (source.sendsFiles) addFiles(dropped);
    else if (dropped.length > 0) setNote("这里暂时不能附带文件，可以先选一个目录。");
  };

  const pickFolder = (owner: string, id: string) => {
    setMachineId(owner);
    setFolderId(id);
  };

  const contextOptions: ChoiceOption[] = [
    ...(source.sendsFiles ? [{ value: "files", label: "添加文件…" }] : []),
    ...(machine?.projects.map(p => ({ value: `folder:${p.id}`, label: p.name })) ?? []),
    ...(canAddRepository(source) ? [{ value: "add", label: "添加仓库…" }] : []),
  ];
  const addContext = (value: string) => {
    setNote(null);
    setError(null);
    if (value === "files") fileInput.current?.click();
    else if (value === "add") setAdding(true);
    else setFolderId(value.slice("folder:".length));
  };

  const caption = error ?? (existing ? `这个目录已经属于项目“${existing.name}”。` : (blocked ?? note));

  return (
    <>
    <div
      className="bosun-modal-backdrop"
      data-testid="new-project-dialog"
      hidden={adding}
      onMouseDown={e => {
        if (e.target === e.currentTarget) dismiss();
      }}
    >
      <form
        ref={dialog}
        className="bosun-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-project-title"
        onSubmit={e => {
          e.preventDefault();
          void create();
        }}
      >
        <header className="bosun-modal__head">
          <h2 id="new-project-title" className="bosun-modal__title">
            新建项目
          </h2>
          <button type="button" className="bosun-modal__close" aria-label="关闭" onClick={dismiss} disabled={busy}>
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </header>

        <div className="bosun-modal__body">
          <label className="bosun-form-field">
            <span className="bosun-form-field__label">名称</span>
            <input
              className="field"
              data-testid="new-project-name"
              autoFocus
              maxLength={NAME_MAX}
              placeholder={folder?.name ?? "接口性能"}
              value={name}
              onChange={e => setName(e.target.value)}
            />
          </label>

          <label className="bosun-form-field">
            <span className="bosun-form-field__label">
              目标<em>可选</em>
            </span>
            <textarea
              className="field"
              data-testid="new-project-goal"
              placeholder="把首页接口的响应时间降到 200 毫秒以内"
              value={goal}
              onChange={e => setGoal(e.target.value)}
            />
          </label>

          <div
            className={`bosun-form-field${dragging ? " bosun-new-project--dragging" : ""}`}
            role="group"
            aria-label="上下文"
            data-testid="new-project-context"
            onDragOver={e => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={e => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
            }}
            onDrop={drop}
          >
            <div className="bosun-new-project__context-head">
              <span className="bosun-form-field__label">
                上下文<em>可选</em>
              </span>
              {machine && (
                <ChoiceSelect
                  ariaLabel="机器"
                  testId="new-project-machine"
                  value={machineId}
                  options={all.map(m => ({ value: m.id, label: m.online ? m.name : `${m.name}（离线）`, disabled: !m.online }))}
                  onChange={id => {
                    setMachineId(id);
                    if (id !== machineId) setFolderId(null);
                  }}
                  trigger={
                    <>
                      <span className="truncate">{machine.name}</span>
                      <ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" />
                    </>
                  }
                  triggerClassName="bosun-ghost-select"
                />
              )}
            </div>
            {(folder || files.length > 0) && (
              <ul className="bosun-new-project__items">
                {folder && (
                  <ContextItem
                    icon={<Folder size={16} strokeWidth={1.8} aria-hidden="true" />}
                    name={folder.name}
                    testId="new-project-folder"
                    onRemove={() => setFolderId(null)}
                  />
                )}
                {files.map(f => (
                  <ContextItem
                    key={f.id}
                    icon={<FileText size={16} strokeWidth={1.8} aria-hidden="true" />}
                    name={f.name}
                    testId={`new-project-file:${f.name}`}
                    onRemove={() => setFiles(prev => prev.filter(x => x.id !== f.id))}
                  />
                ))}
              </ul>
            )}
            <ChoiceSelect
              fullWidth
              align="start"
              value=""
              options={contextOptions}
              onChange={addContext}
              ariaLabel="添加上下文"
              testId="new-project-add"
              trigger={
                <>
                  <Plus size={16} strokeWidth={1.8} aria-hidden="true" />
                  <span>{source.sendsFiles ? "添加文件或目录" : "添加目录"}</span>
                </>
              }
              triggerClassName="bosun-new-project__add"
            />
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              data-testid="new-project-files"
              onChange={e => {
                addFiles(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
          </div>

          {caption && (
            <p className="bosun-new-project__caption" role={error ? "alert" : "status"} data-testid="new-project-caption">
              {caption}
            </p>
          )}
        </div>

        <footer className="bosun-modal__foot">
          {discarding ? (
            <>
              <span className="bosun-modal__question" role="alert">
                放弃已填写的内容？
              </span>
              <button type="button" className="btn btn--secondary" onClick={() => setDiscarding(false)}>
                继续填写
              </button>
              <button type="button" className="btn btn--danger-solid" data-testid="new-project-discard" onClick={onClose}>
                放弃
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn--secondary" onClick={onClose} disabled={busy}>
                取消
              </button>
              <button
                type="submit"
                className="btn btn--primary"
                data-testid="new-project-submit"
                aria-busy={busy || undefined}
                disabled={busy || (!existing && (Boolean(blocked) || !title))}
              >
                {existing ? "打开项目" : busy ? "正在新建…" : "新建项目"}
              </button>
            </>
          )}
        </footer>
      </form>
    </div>
    {adding && (
      <AddRepositoryDialog
        source={source}
        machineId={machineId}
        onClose={() => setAdding(false)}
        onAdded={(owner, id) => {
          pickFolder(owner, id);
          setAdding(false);
        }}
      />
    )}
    </>
  );
}

function ContextItem({
  icon,
  name,
  testId,
  onRemove,
}: {
  icon: React.ReactNode;
  name: string;
  testId: string;
  onRemove: () => void;
}) {
  return (
    <li className="bosun-new-project__item" data-testid={testId}>
      {icon}
      <span className="truncate">{name}</span>
      <button type="button" aria-label={`移除 ${name}`} onClick={onRemove}>
        <X size={16} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </li>
  );
}
