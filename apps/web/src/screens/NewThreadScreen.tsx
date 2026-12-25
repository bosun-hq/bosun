import React, { useMemo, useState } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, Folder, GitBranch, Laptop, Link2 } from "lucide-react";
import {
  buildProjectHomes,
  defaultMachine,
  isMachineOffline,
  lastMachineOf,
  projectRemote,
  runtimeCatalogs,
  type BosunDataSource,
  type Machine,
  type ModelChoice,
  type PendingAttachment,
  type PermissionMode,
  type ProjectHome,
  type ThreadId,
  type WorkspaceMode,
} from "@bosun/client-core";
import { AddRepositoryDialog, canAddRepository, canCloneOn } from "../components/AddRepositoryDialog.tsx";
import { MobileComposer } from "../components/MobileComposer.tsx";
import { SegmentedControl } from "../components/Primitives.tsx";
import { ChoiceSheet } from "../components/Sheets.tsx";
import { linkableThreads, LinkThreadsDialog } from "../components/ThreadLinks.tsx";
import { rememberModel, startingModel } from "../state/last-model.ts";

/** The first line of what the user asked for names the Thread. */
export function threadTitle(text: string, attachments: readonly PendingAttachment[] = []): string {
  const line = text.trim().split("\n")[0]!.trim() || attachments[0]?.name || "新线程";
  return [...line].slice(0, 48).join("");
}

/** What was written for a thread that exists now, but did not get it. */
export interface UnsentStart {
  threadId: ThreadId;
  text: string;
  attachments: PendingAttachment[];
  message: string;
}

/** Reads an error of `createThread`: the thread can be there although its first message or a file failed. */
export function unsentStart(err: unknown, text: string, attachments: PendingAttachment[] = []): UnsentStart | null {
  const threadId = (err as { threadId?: unknown } | null)?.threadId;
  if (typeof threadId !== "string" || !threadId) return null;
  const message = err instanceof Error && err.message ? err.message : "线程已经建好，但第一条消息没有发送成功。内容还在输入框里，可以重新发送。";
  return { threadId, text, attachments, message };
}

/** Where a draft will go. It stays there until the user picks something else. */
interface Destination {
  machine: Machine;
  projectId?: string;
  projectName?: string;
  /** Started without a repository, so that one that shows up later does not take the draft. */
  scratch?: boolean;
}

const WORKSPACE_OPTIONS: { id: WorkspaceMode; label: string }[] = [
  { id: "worktree", label: "新工作树" },
  { id: "main", label: "主目录" },
  { id: "scratch", label: "临时对话" },
];

/**
 * Unified NewThread screen matching original `apps/client/src/ui/NewThread.tsx` (desktop centered
 * 600px composer with project/machine & workspace rail directly beneath) and
 * `apps/client/src/ui/mobile/NewThreadScreen.tsx` (compact mobile layout with non-overlapping bottom composer).
 */
export function NewThreadScreen({
  source,
  project,
  home,
  startIn,
  startOn,
  tabs,
  desktop = false,
  draft,
  onDraftChange,
  attachments,
  onAttachmentsChange,
  focusRequest = 0,
  onBack,
  onCreateState,
  onCreated,
  onCreatedUnsent,
  onOpenMachineSettings,
  onOpenConnectMachine,
}: {
  source: BosunDataSource;
  /** Starts the main chat of this project instead of a separate session. */
  project?: ProjectHome;
  /** Opens the new session as a Thread of this project. */
  home?: ProjectHome;
  /** The project that is selected first. The user can pick another one. */
  startIn?: ProjectHome;
  /** The machine that is selected first, instead of the one used last. */
  startOn?: string;
  tabs?: React.ReactNode;
  desktop?: boolean;
  draft?: string;
  onDraftChange?: (next: string) => void;
  attachments?: PendingAttachment[];
  onAttachmentsChange?: React.Dispatch<React.SetStateAction<PendingAttachment[]>>;
  focusRequest?: number;
  onBack: () => void;
  onCreateState?: (state: "creating" | "failed" | "done") => void;
  onCreated: (threadId: ThreadId) => void;
  /** The thread is there, but what was written for it is not. */
  onCreatedUnsent?: (unsent: UnsentStart) => void;
  onOpenMachineSettings: (machineId?: string) => void;
  onOpenConnectMachine?: () => void;
}) {
  const allMachines = source.machines();
  const allThreads = source.threads();
  const allHomes = useMemo(() => buildProjectHomes(allMachines, allThreads), [allMachines, allThreads]);
  const homes = allHomes.list;
  const [pickedKey, setPickedKey] = useState(startIn?.key);
  // Follows the project over all machines, so that one without its repository can offer to clone it.
  const picked = project || home ? undefined : homes.find(h => h.key === pickedKey);
  const homeOf = (machineId: string | undefined, id: string | undefined) =>
    homes.find(h => h.members.some(x => x.machineId === machineId && x.projectId === id));
  const scope = project ?? home ?? picked;
  const members = useMemo(() => scope?.members ?? [], [scope]);
  const machines = useMemo(
    () =>
      // A project without a directory runs anywhere.
      members.length === 0
        ? allMachines
        : allMachines.map(m => ({
            ...m,
            projects: m.projects.filter(p => members.some(x => x.machineId === m.id && x.projectId === p.id)),
          })),
    [allMachines, members],
  );
  const chatId = scope?.chat?.id;
  const lastUsed = useMemo(() => {
    const threads = source.threads();
    const own = new Set(
      threads
        .filter(
          t =>
            (chatId && (t.id === chatId || t.homeThreadId === chatId)) ||
            members.some(x => x.machineId === t.location.machineId && x.projectId === t.location.projectId),
        )
        .map(t => t.id),
    );
    return lastMachineOf(threads, id => own.has(id));
  }, [source, source.threads(), chatId, members]);
  const [selectedMachineId, setSelectedMachineId] = useState<string | null>(startOn ?? null);
  const [kept, setKept] = useState<Destination | null>(null);
  const machineGone = Boolean(kept && !machines.some(m => m.id === kept.machine.id));
  const activeMachine = useMemo(() => {
    if (kept) return machines.find(m => m.id === kept.machine.id) ?? { ...kept.machine, online: false };
    if (selectedMachineId) {
      const explicit = machines.find(m => m.id === selectedMachineId);
      if (explicit) return explicit;
    }
    return defaultMachine(members, machines, lastUsed) ?? null;
  }, [machines, members, lastUsed, selectedMachineId, kept]);
  const [projectId, setProjectId] = useState<string>(activeMachine?.projects[0]?.id ?? "");
  const [pickedMode, setWorkspaceMode] = useState<WorkspaceMode | null>(null);
  /** Nothing to pick: a machine without a repository starts a session outside of one. */
  const noRepository = Boolean(!scope && activeMachine && activeMachine.projects.length === 0 && !kept?.projectId);
  const workspaceMode: WorkspaceMode = noRepository
    ? "scratch"
    : pickedMode ?? (project ? "main" : kept?.scratch || scope?.members.length === 0 ? "scratch" : "worktree");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("auto_edit");

  const catalogs = useMemo(() => runtimeCatalogs(activeMachine), [activeMachine]);
  const [customChoice, setCustomChoice] = useState<ModelChoice | null>(null);
  const effectiveChoice = useMemo(() => {
    if (customChoice && catalogs.some(c => c.runtimeId === customChoice.runtimeId)) {
      return customChoice;
    }
    return startingModel(catalogs);
  }, [customChoice, catalogs]);
  const pickModel = (choice: ModelChoice) => {
    setCustomChoice(choice);
    rememberModel(choice);
  };

  const [machineSheetOpen, setMachineSheetOpen] = useState(false);
  const [projectSheetOpen, setProjectSheetOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [linksOpen, setLinksOpen] = useState(false);
  const [pickedLinks, setPickedLinks] = useState<readonly ThreadId[]>([]);

  const connection = source.connection();
  const hasMachines = machines.length > 0 && activeMachine !== null;
  const zeroMachineLabel =
    connection === "connecting" || connection === "reconnecting"
      ? "正在同步机器…"
      : connection === "offline" || connection === "needs_recovery"
        ? "中继离线 · 连接机器"
        : "连接机器";
  const hasProjects = Boolean(activeMachine && activeMachine.projects.length > 0);
  const activeProject = kept?.projectId
    ? activeMachine?.projects.find(p => p.id === kept.projectId)
    : (activeMachine?.projects.find(p => p.id === projectId) ?? activeMachine?.projects[0]);
  // Machines go away and lists change while the user writes. The draft must not end up in another repository.
  const written = Boolean(draft?.trim() || (attachments && attachments.length > 0));
  if (written && activeMachine && (!kept || (!kept.projectId && !kept.scratch && activeProject))) {
    setKept({
      machine: activeMachine,
      ...(activeProject ? { projectId: activeProject.id, projectName: activeProject.name } : noRepository ? { scratch: true } : {}),
    });
  } else if (!written && kept) {
    setKept(null);
  }
  // Never silently downgrade a project workspace request to scratch; require an explicit project or explicit scratch opt-in.
  const hasTarget = Boolean(activeMachine && (workspaceMode === "scratch" || activeProject));
  const ownHome = home ?? (picked && picked.members.length === 0 ? picked : undefined)
    ?? (workspaceMode === "scratch" || project ? undefined : picked ?? homeOf(activeMachine?.id, activeProject?.id));
  const inProject = Boolean(ownHome?.chat && activeMachine?.supportsProjectContext);
  const linkable = inProject && activeMachine?.supportsThreadLinks ? linkableThreads(source, allHomes, ownHome) : [];
  // Another project can be picked after them.
  const links = pickedLinks.filter(id => linkable.some(t => t.id === id));
  const chatUnsupported = Boolean(project && activeMachine && !activeMachine.supportsProjectChat);
  const machineOffline = isMachineOffline(activeMachine ?? undefined, connection === "connected");
  const canStart = Boolean(activeMachine && effectiveChoice && hasTarget && !chatUnsupported && !machineOffline && !machineGone);
  const projectGone = Boolean(kept?.projectId && hasProjects && !activeProject && workspaceMode !== "scratch");
  const missingRepository = Boolean(activeMachine && members.length > 0 && !hasProjects && workspaceMode !== "scratch");
  const remote = projectRemote(members, allMachines);

  const activeRuntimeId = effectiveChoice?.runtimeId ?? "claude";
  const isNativeProfileRuntime = effectiveChoice?.runtimeId === "agy";
  const machineCap = activeMachine?.permissionCaps?.[activeRuntimeId] ?? activeMachine?.permissionCap;
  const modeRank = (m: PermissionMode) =>
    m === "read_only" ? 0 : m === "approval_required" ? 1 : m === "auto_edit" ? 2 : 3;
  const effectivePermissionMode: PermissionMode = isNativeProfileRuntime
    ? "approval_required"
    : machineCap && modeRank(permissionMode) > modeRank(machineCap)
      ? machineCap
      : permissionMode;

  const handleCreate = async (text: string, attachments: PendingAttachment[]) => {
    if (!activeMachine || !effectiveChoice) return;
    if (workspaceMode !== "scratch" && !activeProject) return;
    onCreateState?.("creating");
    rememberModel(effectiveChoice);
    const id = await source.createThread({
      machineId: activeMachine.id,
      ...(workspaceMode !== "scratch" && activeProject ? { projectId: activeProject.id } : {}),
      workspaceMode,
      runtimeId: effectiveChoice.runtimeId,
      ...(effectiveChoice.model ? { model: effectiveChoice.model } : {}),
      ...(effectiveChoice.effort ? { effort: effectiveChoice.effort } : {}),
      ...(effectiveChoice.fast !== undefined ? { fast: effectiveChoice.fast } : {}),
      permissionMode: effectivePermissionMode,
      ...(project ? { role: "project" as const, title: project.name } : {}),
      ...(inProject ? { home: ownHome!.chat!.id, title: threadTitle(text, attachments) } : {}),
      ...(links.length > 0 ? { links } : {}),
      text,
      attachments,
    }).catch((err: unknown) => {
      const unsent = onCreatedUnsent ? unsentStart(err, text, attachments) : null;
      if (!unsent) {
        onCreateState?.("failed");
        throw err;
      }
      onCreateState?.("done");
      onCreatedUnsent!(unsent);
      return null;
    });
    if (id === null) return;
    onCreateState?.("done");
    onCreated(id);
  };

  const desktopTitle = project
    ? `想在 ${project.name} 里推进什么？`
    : ownHome || (workspaceMode !== "scratch" && activeProject)
      ? `要在 ${ownHome?.name ?? activeProject!.name} 里做什么？`
      : "想做什么？";

  const selectable = (home ? activeMachine : allMachines.find(m => m.id === activeMachine?.id))?.projects ?? [];
  const projectName = activeProject?.name ?? (projectGone ? kept?.projectName : missingRepository ? scope?.name : undefined);

  const canAdd = Boolean(
    activeMachine?.online &&
      connection === "connected" &&
      (missingRepository ? remote && canCloneOn(source, activeMachine) : !hasProjects && (noRepository || workspaceMode !== "scratch") && canAddRepository(source)),
  );
  const machineNote = !activeMachine
    ? null
    : machineGone
      ? `${activeMachine.name} 已经不在账号里，请换一台机器。`
    : machineOffline
      ? `${activeMachine.name} 离线，上线后才能开始。也可以换一台机器。`
      : projectGone
        ? `${activeMachine.name} 上已经没有 ${kept!.projectName}，请换一个项目。`
      : missingRepository
        ? remote
          ? canAdd
            ? `${activeMachine.name} 上还没有这个仓库。`
            : `${activeMachine.name} 上还没有这个仓库，请换一台机器。`
          : `这个目录没有远程地址，只在 ${allMachines.find(m => m.id === members[0]?.machineId)?.name ?? "另一台机器"} 上。`
        : null;
  const machineHint = (machineNote || canAdd) && (
    <div className="bosun-new-thread__machine-note" data-testid="new-thread-machine-note">
      {machineNote && <span role="status">{machineNote}</span>}
      {canAdd && (
        <button type="button" className="btn btn--secondary btn--sm" data-testid="new-thread-add-repository" onClick={() => setAdding(true)}>
          {missingRepository ? "克隆到这台机器" : "添加仓库"}
        </button>
      )}
    </div>
  );

  const contextNote = chatUnsupported
    ? `${activeMachine!.name} 上的 Bosun 版本还不支持项目对话，升级后才能发送。`
    : inProject
    ? "会带上项目的目标、规则和决定，不带其他线程的对话。"
    : home?.chat && activeMachine
      ? `${activeMachine.name} 上的 Bosun 版本还不支持项目上下文，这个线程不会带上它。`
      : null;

  const handleOpenConnectMachine = () => {
    if (onOpenConnectMachine) {
      onOpenConnectMachine();
    } else {
      onOpenMachineSettings();
    }
  };

  const sheets = (
    <>
      {hasMachines && (
        <ChoiceSheet
          open={machineSheetOpen}
          title="选择机器"
          selected={activeMachine.id}
          choices={machines.map(m => ({
            id: m.id,
            label: m.name,
            subtitle: `${m.isLocal ? "本机 · " : ""}${m.os} · ${m.online ? "在线" : "离线"}${members.length > 0 && m.projects.length === 0 ? " · 没有这个仓库" : ""}`,
          }))}
          onSelect={id => {
            setKept(null);
            setSelectedMachineId(id);
            if (!scope && workspaceMode !== "scratch") setPickedKey(homeOf(activeMachine.id, activeProject?.id)?.key);
            const next = machines.find(m => m.id === id);
            setProjectId(next?.projects[0]?.id ?? "");
          }}
          onClose={() => setMachineSheetOpen(false)}
        />
      )}

      {activeMachine && selectable.length > 0 && (
        <ChoiceSheet
          open={projectSheetOpen}
          title="选择项目"
          selected={activeProject?.id ?? ""}
          choices={selectable.map(p => ({
            id: p.id,
            label: p.name,
            subtitle: p.path || p.branch,
          }))}
          onSelect={id => {
            setKept(null);
            setProjectId(id);
            // The machine is part of what the user sees and confirms here.
            setSelectedMachineId(activeMachine.id);
            if (!home) setPickedKey(homeOf(activeMachine.id, id)?.key);
          }}
          onClose={() => setProjectSheetOpen(false)}
        />
      )}

      {linksOpen && (
        <LinkThreadsDialog
          source={source}
          choices={linkable}
          linked={new Set(links)}
          onChange={(id, on) => setPickedLinks(prev => (on ? [...prev, id] : prev.filter(other => other !== id)))}
          onClose={() => setLinksOpen(false)}
        />
      )}

      {adding && activeMachine && (
        <AddRepositoryDialog
          source={source}
          machineId={activeMachine.id}
          {...(missingRepository && remote ? { repository: remote } : {})}
          onClose={() => setAdding(false)}
          onAdded={(machineId, id) => {
            setKept(null);
            setSelectedMachineId(machineId);
            setProjectId(id);
            setAdding(false);
          }}
        />
      )}
    </>
  );

  // Desktop layout: exact port of `apps/client/src/ui/NewThread.tsx:460-560, 723-770`
  if (desktop) {
    return (
      <>
      {tabs}
      <div className="bosun-new-thread-desktop" data-testid={project ? "project-start" : "new-thread-screen"}>
        <div className="bosun-new-thread-desktop__col">
          {home && (
            <button type="button" className="btn btn--ghost btn--sm bosun-new-thread-desktop__back" data-testid="new-thread-back" onClick={onBack}>
              <ArrowLeft size={16} strokeWidth={1.8} aria-hidden="true" />
              <span>返回</span>
            </button>
          )}
          <h1 className="bosun-new-thread-desktop__title">{desktopTitle}</h1>
          {contextNote && <p className="bosun-new-thread__context">{contextNote}</p>}

          <div className="bosun-new-thread-desktop__composer">
            <MobileComposer
              machine={activeMachine}
              modelChoice={effectiveChoice}
              permissionMode={effectivePermissionMode}
              {...(machineCap ? { permissionCeiling: machineCap } : {})}
              nativeProfileLocked={isNativeProfileRuntime}
              desktop
              tallInput
              autoFocusOnMount
              focusRequest={focusRequest}
              attachIcon="paperclip"
              sendsFiles={Boolean(source.sendsFiles)}
              submitLabel="发送"
              submitDisabled={!canStart}
              {...(draft !== undefined ? { draft } : {})}
              {...(onDraftChange ? { onDraftChange } : {})}
              {...(attachments !== undefined ? { attachments } : {})}
              {...(onAttachmentsChange ? { onAttachmentsChange } : {})}
              onModelChange={pickModel}
              onModeChange={setPermissionMode}
              onSend={handleCreate}
              {...(activeMachine
                ? { onOpenMachineSettings: () => onOpenMachineSettings(activeMachine.id) }
                : {})}
            />
          </div>

          {/* Machine / project pills + workspace segmented rail directly under composer card */}
          <div className="bosun-new-thread-desktop__controls">
            <div className="bosun-new-thread-desktop__row">
              {hasMachines ? (
                <>
                  <button
                    type="button"
                    className="bosun-new-thread-pill"
                    data-testid="new-thread-machine-btn"
                    onClick={() => setMachineSheetOpen(true)}
                  >
                    <span
                      className="status-dot"
                      style={{ background: activeMachine.online ? "var(--success)" : "var(--helper)" }}
                    />
                    <Laptop size={13} strokeWidth={1.8} />
                    <span>{activeMachine.name}</span>
                    {activeMachine.isLocal && (
                      <span
                        data-testid="new-thread-local-machine-tag"
                        style={{
                          fontSize: 11,
                          lineHeight: "16px",
                          padding: "0 5px",
                          borderRadius: 999,
                          background: "var(--fill-weak)",
                          color: "var(--description)",
                          flexShrink: 0,
                        }}
                      >
                        本机
                      </span>
                    )}
                    <ChevronDown size={12} strokeWidth={1.8} style={{ color: "var(--helper)" }} />
                  </button>

                  {project ? null : noRepository ? (
                    <span className="bosun-new-thread-pill bosun-new-thread-pill--static" data-testid="new-thread-scratch-only">
                      临时对话
                    </span>
                  ) : hasProjects || (missingRepository && !home) ? (
                    <>
                      {workspaceMode !== "scratch" && projectName && (
                        <button
                          type="button"
                          className="bosun-new-thread-pill"
                          data-testid="new-thread-project-btn"
                          onClick={() => setProjectSheetOpen(true)}
                        >
                          <Folder size={13} strokeWidth={1.8} />
                          <span>{projectName}</span>
                          <ChevronDown size={12} strokeWidth={1.8} style={{ color: "var(--helper)" }} />
                        </button>
                      )}

                      <SegmentedControl<WorkspaceMode>
                        role="radiogroup"
                        size="xs"
                        label="工作区"
                        testId="workspace-mode-segments"
                        value={workspaceMode}
                        onChange={setWorkspaceMode}
                        items={WORKSPACE_OPTIONS.map(opt => ({
                          id: opt.id,
                          label: opt.label,
                          testId: `new-thread-workspace:${opt.id}`,
                          ...(opt.id === "worktree" ? { leading: <GitBranch size={12} strokeWidth={1.8} /> } : {}),
                        }))}
                      />
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        aria-pressed={workspaceMode === "scratch"}
                        data-testid="new-thread-workspace:scratch"
                        className={`bosun-new-thread-pill${workspaceMode === "scratch" ? " bosun-new-thread-pill--active" : ""}`}
                        onClick={() =>
                          setWorkspaceMode(workspaceMode === "scratch" ? "worktree" : "scratch")
                        }
                      >
                        <span>{workspaceMode === "scratch" ? "临时对话" : "使用临时对话"}</span>
                      </button>
                      {workspaceMode !== "scratch" && !missingRepository && (
                        <span
                          data-testid="new-thread-no-projects-hint"
                          className="bosun-new-thread-desktop__hint"
                        >
                          暂未登记项目
                        </span>
                      )}
                    </>
                  )}

                  {linkable.length > 0 && (
                    <button type="button" className="bosun-new-thread-pill" data-testid="new-thread-links-btn" onClick={() => setLinksOpen(true)}>
                      <Link2 size={13} strokeWidth={1.8} />
                      <span>{links.length > 0 ? `关联 ${links.length} 个线程` : "关联线程"}</span>
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  className="bosun-new-thread-pill"
                  data-testid="new-thread-machine-btn"
                  onClick={handleOpenConnectMachine}
                >
                  <span
                    className={`status-dot${connection === "connecting" || connection === "reconnecting" ? " status-dot--pulse" : ""}`}
                    style={{
                      background:
                        connection === "connecting" || connection === "reconnecting"
                          ? "var(--ring)"
                          : connection === "offline" || connection === "needs_recovery"
                            ? "var(--warning)"
                            : "var(--helper)",
                    }}
                  />
                  <Laptop size={13} strokeWidth={1.8} />
                  <span>{zeroMachineLabel}</span>
                  <ChevronRight size={12} strokeWidth={1.8} style={{ color: "var(--helper)" }} />
                </button>
              )}
            </div>

            {machineHint}

            {isNativeProfileRuntime && (
              <div
                data-testid="agy-native-profile-notice"
                className="bosun-new-thread-desktop__notice"
              >
                当前运行时已应用原生配置 <span className="mono">agy_native_default</span> · 生效模式：需确认（approval_required）。哪些操作需要批准由 Antigravity 自己决定，修改文件也可能不经询问。
              </div>
            )}
          </div>
        </div>
        {sheets}
      </div>
      </>
    );
  }

  // Mobile layout (`< 900px`): compact selectors above, shared non-overlapping composer anchored at bottom
  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }} data-testid={project ? "project-start" : "new-thread-screen"}>
      <header className="top-header" style={{ paddingLeft: 6 }}>
        <button type="button" className="btn--icon" aria-label="返回" onClick={onBack}>
          <ArrowLeft size={20} strokeWidth={1.8} />
        </button>
        <h1 className="top-header__title truncate">{project ? project.name : home ? `${home.name} · 新线程` : "新建对话"}</h1>
      </header>
      {tabs}

      <div className="scroll-body" style={{ padding: "20px 16px" }}>
        <div style={{ maxWidth: 600, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 20, fontWeight: 600, color: "var(--title)" }}>
              {desktopTitle}
            </h2>
            {contextNote && <p className="bosun-new-thread__context">{contextNote}</p>}
            {isNativeProfileRuntime && (
              <div
                data-testid="agy-native-profile-notice"
                style={{
                  marginTop: 10,
                  padding: "8px 10px",
                  borderRadius: 10,
                  fontSize: 12.5,
                  color: "var(--info-fg)",
                  background: "var(--info-bg)",
                  border: "1px solid var(--info-border)",
                }}
              >
                当前运行时已应用原生配置 <span className="mono">agy_native_default</span> · 生效模式：需确认（approval_required）。哪些操作需要批准由 Antigravity 自己决定，修改文件也可能不经询问。
              </div>
            )}
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            {hasMachines ? (
              <>
                <button
                  type="button"
                  className="trigger-pill"
                  style={{ minHeight: 44, padding: "0 12px" }}
                  data-testid="new-thread-machine-btn"
                  onClick={() => setMachineSheetOpen(true)}
                >
                  <span
                    className="status-dot"
                    style={{ background: activeMachine.online ? "var(--success)" : "var(--helper)" }}
                  />
                  <Laptop size={14} strokeWidth={1.8} />
                  <span>{activeMachine.name}</span>
                  {activeMachine.isLocal && (
                    <span
                      data-testid="new-thread-local-machine-tag"
                      style={{
                        fontSize: 11,
                        lineHeight: "16px",
                        padding: "0 5px",
                        borderRadius: 999,
                        background: "var(--fill-weak)",
                        color: "var(--description)",
                        flexShrink: 0,
                      }}
                    >
                      本机
                    </span>
                  )}
                  <ChevronDown size={13} strokeWidth={1.8} />
                </button>

                {project ? null : noRepository ? (
                  <span className="trigger-pill trigger-pill--static" style={{ minHeight: 44, padding: "0 12px" }} data-testid="new-thread-scratch-only">
                    临时对话
                  </span>
                ) : hasProjects || (missingRepository && !home) ? (
                  workspaceMode !== "scratch" && projectName && (
                    <button
                      type="button"
                      className="trigger-pill"
                      style={{ minHeight: 44, padding: "0 12px" }}
                      data-testid="new-thread-project-btn"
                      onClick={() => setProjectSheetOpen(true)}
                    >
                      <Folder size={14} strokeWidth={1.8} />
                      <span>{projectName}</span>
                      <ChevronDown size={13} strokeWidth={1.8} />
                    </button>
                  )
                ) : (
                  <button
                    type="button"
                    aria-pressed={workspaceMode === "scratch"}
                    data-testid="new-thread-workspace:scratch"
                    className={`trigger-pill${workspaceMode === "scratch" ? " trigger-pill--active" : ""}`}
                    style={{ minHeight: 44, padding: "0 12px" }}
                    onClick={() =>
                      setWorkspaceMode(workspaceMode === "scratch" ? "worktree" : "scratch")
                    }
                  >
                    <span>{workspaceMode === "scratch" ? "临时对话" : "使用临时对话"}</span>
                  </button>
                )}
                {linkable.length > 0 && (
                  <button
                    type="button"
                    className="trigger-pill"
                    style={{ minHeight: 44, padding: "0 12px" }}
                    data-testid="new-thread-links-btn"
                    onClick={() => setLinksOpen(true)}
                  >
                    <Link2 size={14} strokeWidth={1.8} />
                    <span>{links.length > 0 ? `关联 ${links.length} 个线程` : "关联线程"}</span>
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                className="trigger-pill"
                style={{ minHeight: 44, padding: "0 12px" }}
                data-testid="new-thread-machine-btn"
                onClick={handleOpenConnectMachine}
              >
                <span
                  className={`status-dot${connection === "connecting" || connection === "reconnecting" ? " status-dot--pulse" : ""}`}
                  style={{
                    background:
                      connection === "connecting" || connection === "reconnecting"
                        ? "var(--ring)"
                        : connection === "offline" || connection === "needs_recovery"
                          ? "var(--warning)"
                          : "var(--helper)",
                  }}
                />
                <Laptop size={14} strokeWidth={1.8} />
                <span>{zeroMachineLabel}</span>
                <ChevronRight size={13} strokeWidth={1.8} />
              </button>
            )}
          </div>

          {machineHint}

          {!project && hasMachines && (hasProjects || (missingRepository && !home)) && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span style={{ fontSize: 12.5, color: "var(--description)", fontWeight: 500 }}>工作区模式</span>
              <SegmentedControl
                label="工作区模式"
                fullWidth
                touch
                testId="workspace-mode-segments"
                value={workspaceMode}
                onChange={setWorkspaceMode}
                items={WORKSPACE_OPTIONS}
              />
            </div>
          )}

          {hasMachines && !hasProjects && !missingRepository && workspaceMode !== "scratch" && (
            <span
              data-testid="new-thread-no-projects-hint"
              style={{ fontSize: 12.5, color: "var(--description)" }}
            >
              该机器暂未登记项目
            </span>
          )}
        </div>
      </div>

      <MobileComposer
        machine={activeMachine}
        modelChoice={effectiveChoice}
        permissionMode={effectivePermissionMode}
        {...(machineCap ? { permissionCeiling: machineCap } : {})}
        nativeProfileLocked={isNativeProfileRuntime}
        desktop={false}
        sendsFiles={Boolean(source.sendsFiles)}
        autoFocusOnMount
        focusRequest={focusRequest}
        submitLabel="发送"
        submitDisabled={!canStart}
        {...(draft !== undefined ? { draft } : {})}
        {...(onDraftChange ? { onDraftChange } : {})}
        {...(attachments !== undefined ? { attachments } : {})}
        {...(onAttachmentsChange ? { onAttachmentsChange } : {})}
        onModelChange={pickModel}
        onModeChange={setPermissionMode}
        onSend={handleCreate}
        {...(activeMachine
          ? { onOpenMachineSettings: () => onOpenMachineSettings(activeMachine.id) }
          : {})}
      />

      {sheets}
    </div>
  );
}
