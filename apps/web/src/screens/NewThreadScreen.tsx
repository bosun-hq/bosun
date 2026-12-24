import React, { useEffect, useMemo, useState } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, Folder, GitBranch, Laptop, X } from "lucide-react";
import {
  buildModelChoice,
  runtimeCatalogs,
  type BosunDataSource,
  type ModelChoice,
  type PendingAttachment,
  type PermissionMode,
  type ThreadId,
  type WorkspaceMode,
} from "@bosun/client-core";
import { MobileComposer } from "../components/MobileComposer.tsx";
import { BottomSheet, SegmentedControl } from "../components/Primitives.tsx";
import { ChoiceSheet } from "../components/Sheets.tsx";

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
  desktop = false,
  draft,
  onDraftChange,
  attachments,
  onAttachmentsChange,
  focusRequest = 0,
  onBack,
  onCreated,
  onOpenMachineSettings,
}: {
  source: BosunDataSource;
  desktop?: boolean;
  draft?: string;
  onDraftChange?: (next: string) => void;
  attachments?: PendingAttachment[];
  onAttachmentsChange?: React.Dispatch<React.SetStateAction<PendingAttachment[]>>;
  focusRequest?: number;
  onBack: () => void;
  onCreated: (threadId: ThreadId) => void;
  onOpenMachineSettings: (machineId?: string) => void;
}) {
  const machines = source.machines();
  const [machineId, setMachineId] = useState<string>(machines[0]?.id ?? "");
  const activeMachine = useMemo(
    () => machines.find(m => m.id === machineId) ?? machines[0] ?? null,
    [machines, machineId],
  );
  const [projectId, setProjectId] = useState<string>(activeMachine?.projects[0]?.id ?? "");
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>("worktree");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("auto_edit");

  const catalogs = useMemo(() => runtimeCatalogs(activeMachine), [activeMachine]);
  const [customChoice, setCustomChoice] = useState<ModelChoice | null>(null);
  const effectiveChoice = useMemo(() => {
    if (customChoice && catalogs.some(c => c.runtimeId === customChoice.runtimeId)) {
      return customChoice;
    }
    return catalogs[0] ? buildModelChoice(catalogs[0]) : null;
  }, [customChoice, catalogs]);

  const [machineSheetOpen, setMachineSheetOpen] = useState(false);
  const [projectSheetOpen, setProjectSheetOpen] = useState(false);
  const [connectGuideOpen, setConnectGuideOpen] = useState(false);

  const connection = source.connection();
  const hasMachines = machines.length > 0 && activeMachine !== null;
  const zeroMachineLabel =
    connection === "connecting" || connection === "reconnecting"
      ? "正在同步机器…"
      : connection === "offline" || connection === "needs_recovery"
        ? "中继离线 · 连接机器"
        : "连接机器";
  const hasProjects = Boolean(activeMachine && activeMachine.projects.length > 0);
  const activeProject = activeMachine?.projects.find(p => p.id === projectId) ?? activeMachine?.projects[0];
  // Never silently downgrade a project workspace request to scratch; require an explicit project or explicit scratch opt-in.
  const hasTarget = Boolean(activeMachine && (workspaceMode === "scratch" || activeProject));
  const canStart = Boolean(activeMachine && effectiveChoice && hasTarget);

  useEffect(() => {
    if (hasMachines && connectGuideOpen) setConnectGuideOpen(false);
  }, [hasMachines, connectGuideOpen]);

  useEffect(() => {
    if (!desktop || !connectGuideOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setConnectGuideOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [desktop, connectGuideOpen]);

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
    const id = await source.createThread({
      machineId: activeMachine.id,
      ...(workspaceMode !== "scratch" && activeProject ? { projectId: activeProject.id } : {}),
      workspaceMode,
      runtimeId: effectiveChoice.runtimeId,
      ...(effectiveChoice.model ? { model: effectiveChoice.model } : {}),
      ...(effectiveChoice.effort ? { effort: effectiveChoice.effort } : {}),
      ...(effectiveChoice.fast !== undefined ? { fast: effectiveChoice.fast } : {}),
      permissionMode: effectivePermissionMode,
      text,
      attachments,
    });
    onCreated(id);
  };

  const desktopTitle =
    workspaceMode !== "scratch" && activeProject
      ? `要在 ${activeProject.name} 里做什么？`
      : "想做什么？";

  const guideBody = (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: "var(--description)" }}>
        已登录的客户端不会自动成为执行任务的机器；每台运行 Agent 的 Mac 或 Linux 机器需要单独配对加入。
      </p>
      <ol className="bosun-connect-guide__steps">
        <li>在目标机器上安装并登录支持的编码运行时，再安装 Bosun 守护进程与 CLI。</li>
        <li>
          在目标机器终端运行 <code className="mono">bosun join</code>，并在客户端批准这台机器加入账号。
        </li>
        <li>
          配对后可在目标机器运行 <code className="mono">bosun status</code> 查看守护进程和检测到的运行时。
        </li>
      </ol>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 2 }}>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          data-testid="connect-machine-open-settings"
          onClick={() => {
            setConnectGuideOpen(false);
            onOpenMachineSettings();
          }}
        >
          查看机器设置
        </button>
        <button
          type="button"
          className="btn btn--primary btn--sm"
          data-testid="connect-machine-guide-close"
          onClick={() => setConnectGuideOpen(false)}
        >
          知道了
        </button>
      </div>
    </div>
  );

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
            subtitle: `${m.os} · ${m.online ? "在线" : "离线"}`,
          }))}
          onSelect={id => {
            setMachineId(id);
            const next = machines.find(m => m.id === id);
            setProjectId(next?.projects[0]?.id ?? "");
          }}
          onClose={() => setMachineSheetOpen(false)}
        />
      )}

      {hasProjects && activeMachine && (
        <ChoiceSheet
          open={projectSheetOpen}
          title="选择项目"
          selected={activeProject?.id ?? ""}
          choices={activeMachine.projects.map(p => ({
            id: p.id,
            label: p.name,
            subtitle: p.path || p.branch,
          }))}
          onSelect={id => setProjectId(id)}
          onClose={() => setProjectSheetOpen(false)}
        />
      )}

      {!hasMachines && desktop && connectGuideOpen && (
        <div className="bosun-dialog-backdrop" onClick={() => setConnectGuideOpen(false)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label="连接机器"
            data-testid="connect-machine-guide"
            className="bosun-dialog"
            onClick={e => e.stopPropagation()}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "var(--title)" }}>连接机器</h3>
              <button
                type="button"
                className="bosun-icon-btn"
                aria-label="关闭"
                onClick={() => setConnectGuideOpen(false)}
              >
                <X size={15} strokeWidth={1.8} />
              </button>
            </div>
            {guideBody}
          </div>
        </div>
      )}

      {!hasMachines && !desktop && (
        <BottomSheet
          open={connectGuideOpen}
          title="连接机器"
          onClose={() => setConnectGuideOpen(false)}
          testId="connect-machine-guide"
        >
          {guideBody}
        </BottomSheet>
      )}
    </>
  );

  // Desktop layout: exact port of `apps/client/src/ui/NewThread.tsx:460-560, 723-770`
  if (desktop) {
    return (
      <div className="bosun-new-thread-desktop" data-testid="new-thread-screen">
        <div className="bosun-new-thread-desktop__col">
          <h1 className="bosun-new-thread-desktop__title">{desktopTitle}</h1>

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
              submitLabel="发送"
              submitDisabled={!canStart}
              {...(draft !== undefined ? { draft } : {})}
              {...(onDraftChange ? { onDraftChange } : {})}
              {...(attachments !== undefined ? { attachments } : {})}
              {...(onAttachmentsChange ? { onAttachmentsChange } : {})}
              onModelChange={setCustomChoice}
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
                    <ChevronDown size={12} strokeWidth={1.8} style={{ color: "var(--helper)" }} />
                  </button>

                  {hasProjects ? (
                    <>
                      {workspaceMode !== "scratch" && activeProject && (
                        <button
                          type="button"
                          className="bosun-new-thread-pill"
                          data-testid="new-thread-project-btn"
                          onClick={() => setProjectSheetOpen(true)}
                        >
                          <Folder size={13} strokeWidth={1.8} />
                          <span>{activeProject.name}</span>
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
                          setWorkspaceMode(prev => (prev === "scratch" ? "worktree" : "scratch"))
                        }
                      >
                        <span>{workspaceMode === "scratch" ? "临时对话" : "使用临时对话"}</span>
                      </button>
                      {workspaceMode !== "scratch" && (
                        <span
                          data-testid="new-thread-no-projects-hint"
                          className="bosun-new-thread-desktop__hint"
                        >
                          暂未登记项目
                        </span>
                      )}
                    </>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  className="bosun-new-thread-pill"
                  data-testid="new-thread-machine-btn"
                  aria-expanded={connectGuideOpen}
                  onClick={() => setConnectGuideOpen(true)}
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

            {isNativeProfileRuntime && (
              <div
                data-testid="agy-native-profile-notice"
                className="bosun-new-thread-desktop__notice"
              >
                当前运行时已应用原生配置 <span className="mono">agy_native_default</span> · 生效模式：需确认（approval_required）
              </div>
            )}
          </div>
        </div>
        {sheets}
      </div>
    );
  }

  // Mobile layout (`< 900px`): compact selectors above, shared non-overlapping composer anchored at bottom
  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }} data-testid="new-thread-screen">
      <header className="top-header" style={{ paddingLeft: 6 }}>
        <button type="button" className="btn--icon" aria-label="返回" onClick={onBack}>
          <ArrowLeft size={20} strokeWidth={1.8} />
        </button>
        <h1 className="top-header__title">新建对话</h1>
      </header>

      <div className="scroll-body" style={{ padding: "20px 16px" }}>
        <div style={{ maxWidth: 600, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 20, fontWeight: 600, color: "var(--title)" }}>
              {desktopTitle}
            </h2>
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
                当前运行时已应用原生配置 <span className="mono">agy_native_default</span> · 生效模式：需确认（approval_required）
              </div>
            )}
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            {hasMachines ? (
              <>
                <button
                  type="button"
                  className="trigger-pill"
                  style={{ minHeight: 40, padding: "0 12px" }}
                  data-testid="new-thread-machine-btn"
                  onClick={() => setMachineSheetOpen(true)}
                >
                  <span
                    className="status-dot"
                    style={{ background: activeMachine.online ? "var(--success)" : "var(--helper)" }}
                  />
                  <Laptop size={14} strokeWidth={1.8} />
                  <span>{activeMachine.name}</span>
                  <ChevronDown size={13} strokeWidth={1.8} />
                </button>

                {hasProjects ? (
                  workspaceMode !== "scratch" && activeProject && (
                    <button
                      type="button"
                      className="trigger-pill"
                      style={{ minHeight: 40, padding: "0 12px" }}
                      data-testid="new-thread-project-btn"
                      onClick={() => setProjectSheetOpen(true)}
                    >
                      <Folder size={14} strokeWidth={1.8} />
                      <span>{activeProject.name}</span>
                      <ChevronDown size={13} strokeWidth={1.8} />
                    </button>
                  )
                ) : (
                  <button
                    type="button"
                    aria-pressed={workspaceMode === "scratch"}
                    data-testid="new-thread-workspace:scratch"
                    className={`trigger-pill${workspaceMode === "scratch" ? " trigger-pill--active" : ""}`}
                    style={{ minHeight: 40, padding: "0 12px" }}
                    onClick={() =>
                      setWorkspaceMode(prev => (prev === "scratch" ? "worktree" : "scratch"))
                    }
                  >
                    <span>{workspaceMode === "scratch" ? "临时对话" : "使用临时对话"}</span>
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                className="trigger-pill"
                style={{ minHeight: 40, padding: "0 12px" }}
                data-testid="new-thread-machine-btn"
                aria-expanded={connectGuideOpen}
                onClick={() => setConnectGuideOpen(true)}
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

          {hasMachines && hasProjects && (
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

          {hasMachines && !hasProjects && workspaceMode !== "scratch" && (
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
        autoFocusOnMount
        focusRequest={focusRequest}
        submitLabel="发送"
        submitDisabled={!canStart}
        {...(draft !== undefined ? { draft } : {})}
        {...(onDraftChange ? { onDraftChange } : {})}
        {...(attachments !== undefined ? { attachments } : {})}
        {...(onAttachmentsChange ? { onAttachmentsChange } : {})}
        onModelChange={setCustomChoice}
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
