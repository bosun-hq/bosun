import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, FolderGit2, Folder, X } from "lucide-react";
import {
  cloneUrls,
  isMachineOffline,
  parseCloneAddress,
  type BosunDataSource,
  type Machine,
  type MachineId,
} from "@bosun/client-core";
import { ChoiceSelect } from "./FormControls.tsx";
import { chooserError, directoryError, FolderPicker, useFolders } from "./FolderPicker.tsx";
import { SegmentedControl } from "./Primitives.tsx";
import { useModalFocus } from "./useModalFocus.ts";
import { ActionButton } from "./kit.tsx";
import { machinesInUse } from "../state/machine-roster.ts";

type Way = "folder" | "clone";

/** How long to wait for a machine to publish a project it just registered. */
const PUBLISH_WAIT_MS = 10_000;

/** The machine confirms a project before its published list has it. */
function whenListed(source: BosunDataSource, machineId: MachineId, projectId: string): Promise<void> {
  const listed = () => source.machines().some(m => m.id === machineId && m.projects.some(p => p.id === projectId));
  if (listed()) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(done, PUBLISH_WAIT_MS);
    const unsubscribe = source.subscribe(event => {
      if (event.type === "machines" && listed()) done();
    });
  });
}

/** True when a repository can be added on at least one machine. */
export const canAddRepository = (source: BosunDataSource): boolean =>
  source.machines().some(m => Boolean((m.supportsProjectFolders && source.browseFolders) || m.discovered?.length));

export const canCloneOn = (source: BosunDataSource, machine: Machine): boolean =>
  Boolean(source.cloneProject && machine.supportsProjectClone && machine.supportsProjectFolders);

/** Registers a directory of any machine, or clones a repository there. */
export function AddRepositoryDialog({
  source,
  machineId: firstMachine,
  repository,
  onClose,
  onAdded,
}: {
  source: BosunDataSource;
  machineId?: MachineId;
  /** Asks for this `host/owner/repo` only: the project has it on another machine. */
  repository?: string;
  onClose: () => void;
  onAdded: (machineId: MachineId, projectId: string) => void;
}) {
  const connected = source.connection() === "connected";
  const machines = machinesInUse(source);
  const [machineId, setMachineId] = useState(
    () => firstMachine ?? (machines.find(m => m.isLocal && m.online) ?? machines.find(m => m.online) ?? machines[0])?.id ?? "",
  );
  const machine = machines.find(m => m.id === machineId);
  const clones = Boolean(machine && canCloneOn(source, machine));
  const [wanted, setWay] = useState<Way>(repository ? "clone" : "folder");
  const way: Way = clones ? wanted : "folder";
  const [address, setAddress] = useState(repository ? cloneUrls(repository).https : "");
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [doing, setDoing] = useState<"form" | "beside" | null>(null);
  const busy = doing !== null;
  const [error, setError] = useState<{ text: string; ssh?: string } | null>(null);
  const dialog = useRef<HTMLFormElement>(null);
  useModalFocus(dialog);

  const offline = isMachineOffline(machine, connected);
  const reachable = connected && Boolean(machine?.online) && Boolean(machine?.supportsProjectFolders && source.browseFolders);
  const folders = useFolders(source, reachable ? machineId : undefined);
  const discovered = (way === "folder" && folders.names.length === 0 && machine?.online && source.addDiscovered && machine.discovered) || [];
  const suggested = discovered.filter(d => folders.matches(`${d.name} ${d.remote ?? ""} ${d.path}`));
  const sameName = (name: string) => discovered.filter(d => d.name === name).length > 1;
  const found = suggested.find(d => d.candidate === picked);
  const target = parseCloneAddress(address);
  const cloneName = name.trim() || target?.name || "";

  /** Repositories that another machine has and this one does not. */
  const elsewhere = useMemo(() => {
    const own = new Set(machine?.projects.map(p => p.remote?.toLowerCase()));
    const others = machines.flatMap(m => (m.id === machineId ? [] : m.projects.flatMap(p => (p.remote ? [p.remote.toLowerCase()] : []))));
    return [...new Set(others)].filter(remote => !own.has(remote)).sort();
  }, [machines, machine, machineId]);

  const close = () => {
    if (!busy) onClose();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const ready = way === "clone" ? Boolean(target && cloneName && folders.ready) : Boolean(found || folders.canAdd);
  const blocked = !connected
    ? "当前已离线，重新连接后可以添加。"
    : !machine
      ? "还没有机器，连接一台机器后可以添加。"
      : offline
        ? `${machine.name} 离线，上线后可以添加。`
        : !reachable && discovered.length === 0
          ? `${machine.name} 上的 Bosun 版本还不能浏览文件夹，请先升级。`
          : null;

  /** The machine found this folder before, so it can be added without opening it. */
  const candidateAt = (name: string) =>
    way === "folder" && source.addDiscovered
      ? machine?.discovered?.find(d => d.path === `~/${[...folders.names, name].join("/")}`)?.candidate
      : undefined;
  const chooses = way === "folder" && !blocked && machine?.isLocal ? source.chooseLocalFolder : undefined;

  /** Registers what `pick` returns. Nothing changes when the person picked nothing. */
  const add = async (pick: () => Promise<string | undefined>, explain: (reason: unknown) => string) => {
    if (!machine || busy) return;
    setDoing("beside");
    setError(null);
    try {
      const projectId = await pick();
      if (projectId) {
        await whenListed(source, machine.id, projectId);
        onAdded(machine.id, projectId);
      } else {
        setDoing(null);
      }
    } catch (reason) {
      setError({ text: explain(reason) });
      setDoing(null);
    }
  };

  const submit = async () => {
    if (!machine || !ready || busy || blocked) return;
    setDoing("form");
    setError(null);
    try {
      const projectId =
        way === "clone"
          ? await folders.withFolder(folder => source.cloneProject!(machine.id, { folder, remote: target!.url, name: cloneName }))
          : found
            ? await source.addDiscovered!(machine.id, found.candidate)
            : await folders.withFolder(folder => source.addFolder!(machine.id, folder));
      await whenListed(source, machine.id, projectId);
      onAdded(machine.id, projectId);
    } catch (reason) {
      const code = (reason as { code?: string } | null)?.code;
      const lost = way === "clone" && (code === "timeout" || code === "disconnected");
      setError({
        text: lost
          ? "还没有收到克隆的结果。如果它完成了，仓库会自动出现在这台机器上。"
          : directoryError(reason, way === "clone" ? "克隆失败，请重试。" : "添加失败，请重试。"),
        ...(code === "auth_required" && target?.url.startsWith("https:") ? { ssh: cloneUrls(target.repository).ssh } : {}),
      });
      setDoing(null);
    }
  };

  const here = folders.names.at(-1);
  const caption = blocked
    ? blocked
    : way === "clone"
      ? target && cloneName
        ? `会克隆到 ${["主目录", ...folders.names, cloneName].join(" / ")}`
        : null
      : found
        ? found.remote ?? "没有远程地址，只在这台机器上。"
        : folders.canAdd && here
          ? `会添加 ${here}`
          : null;

  return (
    <div
      className="bosun-modal-backdrop"
      data-testid="add-repository-dialog"
      onMouseDown={e => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <form
        ref={dialog}
        className="bosun-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-repository-title"
        onSubmit={e => {
          e.preventDefault();
          e.stopPropagation();
          void submit();
        }}
      >
        <header className="bosun-modal__head">
          <h2 id="add-repository-title" className="bosun-modal__title">
            {repository ? "克隆仓库" : "添加仓库"}
          </h2>
          <button type="button" className="bosun-modal__close" aria-label="关闭" onClick={close} disabled={busy}>
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </header>

        <div className="bosun-modal__body">
          <div className="bosun-form-field">
            <span className="bosun-form-field__label">机器</span>
            <ChoiceSelect
              fullWidth
              align="start"
              ariaLabel="机器"
              testId="add-repository-machine"
              value={machineId}
              disabled={busy}
              emptyLabel="没有机器"
              options={machines.map(m => ({
                value: m.id,
                label: isMachineOffline(m, connected) ? `${m.name}（离线）` : m.name,
                disabled: !m.online,
              }))}
              onChange={id => {
                setMachineId(id);
                setPicked(null);
                setError(null);
              }}
            />
          </div>

          {clones && !repository && !blocked && (
            <SegmentedControl<Way>
              role="radiogroup"
              label="添加方式"
              fullWidth
              equal
              testId="add-repository-way"
              value={way}
              onChange={next => {
                setWay(next);
                setError(null);
              }}
              items={[
                { id: "folder", label: "已有目录", testId: "add-repository-way:folder" },
                { id: "clone", label: "克隆仓库", testId: "add-repository-way:clone" },
              ]}
            />
          )}

          {way === "clone" && !blocked && (
            <>
              <div className="bosun-form-field">
                <div className="bosun-new-project__context-head">
                  <label className="bosun-form-field__label" htmlFor="add-repository-address">
                    仓库地址
                  </label>
                  {!repository && elsewhere.length > 0 && (
                    <ChoiceSelect
                      ariaLabel="从其他机器选择"
                      testId="add-repository-known"
                      value=""
                      disabled={busy}
                      options={elsewhere.map(remote => ({ value: remote, label: remote }))}
                      onChange={remote => setAddress(cloneUrls(remote).https)}
                      trigger={<span>从其他机器选择</span>}
                      triggerClassName="bosun-ghost-select"
                    />
                  )}
                </div>
                <input
                  id="add-repository-address"
                  className="field"
                  data-testid="add-repository-address"
                  inputMode="url"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="https://github.com/owner/repo.git"
                  value={address}
                  disabled={busy}
                  onChange={e => setAddress(e.target.value)}
                />
                {address.trim() && !target && (
                  <span className="bosun-new-project__caption">填写不带密码的 https 或 ssh 地址。</span>
                )}
              </div>
              <label className="bosun-form-field">
                <span className="bosun-form-field__label">目录名</span>
                <input
                  className="field"
                  data-testid="add-repository-name"
                  placeholder={target?.name ?? "repo"}
                  value={name}
                  disabled={busy}
                  onChange={e => setName(e.target.value)}
                />
              </label>
            </>
          )}

          {!blocked && (
            <div className="bosun-form-field" role="group" aria-label={way === "clone" ? "放在哪个文件夹" : "选择目录"}>
              <div className="bosun-folders__head">
                <span className="bosun-form-field__label">{way === "clone" ? "放在哪个文件夹" : "选择目录"}</span>
                {chooses && (
                  <ActionButton
                    type="button"
                    className="btn btn--secondary btn--sm"
                    data-testid="choose-local-folder"
                    disabled={busy}
                    onClick={() => add(() => chooses(machine!.id), chooserError)}
                  >
                    在本机选择
                  </ActionButton>
                )}
              </div>
              <FolderPicker
                folders={folders}
                disabled={busy}
                onAdd={() => void submit()}
                shortcut={name => {
                  const candidate = candidateAt(name);
                  return candidate && !folders.loading ? (
                    <button
                      type="button"
                      className="bosun-folders__add"
                      data-testid={`folder-add:${name}`}
                      aria-label={`添加 ${name}`}
                      disabled={busy}
                      onClick={() => void add(() => source.addDiscovered!(machineId, candidate), reason => directoryError(reason, "添加失败，请重试。"))}
                    >
                      添加
                    </button>
                  ) : null;
                }}
              >
                {suggested.length > 0 && (
                  <>
                    <li className="bosun-folders__group">最近用过</li>
                    {suggested.map(d => (
                      <li key={d.candidate}>
                        <button
                          type="button"
                          className="bosun-folders__row"
                          data-testid={`discovered:${d.name}`}
                          aria-pressed={picked === d.candidate}
                          disabled={busy}
                          onClick={() => setPicked(picked === d.candidate ? null : d.candidate)}
                        >
                          {d.remote ? (
                            <FolderGit2 size={16} strokeWidth={1.8} aria-hidden="true" />
                          ) : (
                            <Folder size={16} strokeWidth={1.8} aria-hidden="true" />
                          )}
                          <span className="bosun-folders__two">
                            <span className="truncate">{d.name}</span>
                            <small className="truncate">{sameName(d.name) ? d.path : (d.remote ?? "只在这台机器上")}</small>
                          </span>
                          {picked === d.candidate && <Check size={16} strokeWidth={2} aria-hidden="true" />}
                        </button>
                      </li>
                    ))}
                    <li className="bosun-folders__group">全部文件夹</li>
                  </>
                )}
              </FolderPicker>
            </div>
          )}

          {(error || caption) && (
            <p className="bosun-new-project__caption" role={error ? "alert" : "status"} data-testid="add-repository-caption">
              {error?.text ?? caption}
              {error?.ssh && (
                <button
                  type="button"
                  className="bosun-inline-action"
                  onClick={() => {
                    setAddress(error.ssh!);
                    setError(null);
                  }}
                >
                  改用 SSH 地址
                </button>
              )}
            </p>
          )}
        </div>

        <footer className="bosun-modal__foot">
          <button type="button" className="btn btn--secondary" onClick={close} disabled={busy}>
            取消
          </button>
          <ActionButton
            type="submit"
            className="btn btn--primary"
            data-testid="add-repository-submit"
            busy={doing === "form"}
            disabled={busy || !ready || Boolean(blocked)}
          >
            {way === "clone" ? (doing === "form" ? "正在克隆…" : "克隆") : doing === "form" ? "正在添加…" : "添加"}
          </ActionButton>
        </footer>
      </form>
    </div>
  );
}
