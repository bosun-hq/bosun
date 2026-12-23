import React, { useMemo, useState } from "react";
import { ArrowLeft, ChevronDown, Folder, GitBranch, Laptop } from "lucide-react";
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
import { SegmentedControl } from "../components/Primitives.tsx";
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
  onBack,
  onCreated,
  onOpenMachineSettings,
}: {
  source: BosunDataSource;
  desktop?: boolean;
  onBack: () => void;
  onCreated: (threadId: ThreadId) => void;
  onOpenMachineSettings: (machineId: string) => void;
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

  const activeProject = activeMachine?.projects.find(p => p.id === projectId) ?? activeMachine?.projects[0];
  const activeRuntimeId = effectiveChoice?.runtimeId ?? "claude";
  const isNativeProfileRuntime = activeRuntimeId === "agy";
  const machineCap = activeMachine?.permissionCaps?.[activeRuntimeId] ?? activeMachine?.permissionCap;
  const modeRank = (m: PermissionMode) =>
    m === "read_only" ? 0 : m === "approval_required" ? 1 : m === "auto_edit" ? 2 : 3;
  const effectivePermissionMode: PermissionMode = isNativeProfileRuntime
    ? "approval_required"
    : machineCap && modeRank(permissionMode) > modeRank(machineCap)
      ? machineCap
      : permissionMode;

  const handleCreate = async (text: string, attachments: PendingAttachment[]) => {
    if (!activeMachine) return;
    const id = await source.createThread({
      machineId: activeMachine.id,
      ...(workspaceMode !== "scratch" && activeProject ? { projectId: activeProject.id } : {}),
      workspaceMode,
      runtimeId: activeRuntimeId,
      ...(effectiveChoice?.model ? { model: effectiveChoice.model } : {}),
      ...(effectiveChoice?.effort ? { effort: effectiveChoice.effort } : {}),
      ...(effectiveChoice?.fast !== undefined ? { fast: effectiveChoice.fast } : {}),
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

  const sheets = (
    <>
      <ChoiceSheet
        open={machineSheetOpen}
        title="选择机器"
        selected={activeMachine?.id ?? ""}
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

      <ChoiceSheet
        open={projectSheetOpen}
        title="选择项目"
        selected={activeProject?.id ?? ""}
        choices={(activeMachine?.projects ?? []).map(p => ({
          id: p.id,
          label: p.name,
          subtitle: p.path || p.branch,
        }))}
        onSelect={id => setProjectId(id)}
        onClose={() => setProjectSheetOpen(false)}
      />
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
              attachIcon="paperclip"
              submitLabel="发送"
              onModelChange={setCustomChoice}
              onModeChange={setPermissionMode}
              onSend={handleCreate}
              onOpenMachineSettings={() => {
                if (activeMachine) onOpenMachineSettings(activeMachine.id);
              }}
            />
          </div>

          {/* Machine / project pills + workspace segmented rail directly under composer card */}
          <div className="bosun-new-thread-desktop__controls">
            <div className="bosun-new-thread-desktop__row">
              <button
                type="button"
                className="bosun-new-thread-pill"
                data-testid="new-thread-machine-btn"
                onClick={() => setMachineSheetOpen(true)}
              >
                <span
                  className="status-dot"
                  style={{ background: activeMachine?.online ? "var(--success)" : "var(--helper)" }}
                />
                <Laptop size={13} strokeWidth={1.8} />
                <span>{activeMachine?.name ?? "选择机器"}</span>
                <ChevronDown size={12} strokeWidth={1.8} style={{ color: "var(--helper)" }} />
              </button>

              {workspaceMode !== "scratch" && (
                <button
                  type="button"
                  className="bosun-new-thread-pill"
                  data-testid="new-thread-project-btn"
                  onClick={() => setProjectSheetOpen(true)}
                >
                  <Folder size={13} strokeWidth={1.8} />
                  <span>{activeProject?.name ?? "选择项目"}</span>
                  <ChevronDown size={12} strokeWidth={1.8} style={{ color: "var(--helper)" }} />
                </button>
              )}

              <div
                role="radiogroup"
                aria-label="工作区"
                data-testid="workspace-mode-segments"
                className="bosun-workspace-rail"
              >
                {WORKSPACE_OPTIONS.map(opt => {
                  const selected = workspaceMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-testid={`new-thread-workspace:${opt.id}`}
                      className={`bosun-workspace-rail__btn${selected ? " bosun-workspace-rail__btn--active" : ""}`}
                      onClick={() => setWorkspaceMode(opt.id)}
                    >
                      {opt.id === "worktree" && <GitBranch size={12} strokeWidth={1.8} />}
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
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

          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button
              type="button"
              className="trigger-pill"
              style={{ minHeight: 40, padding: "0 12px" }}
              data-testid="new-thread-machine-btn"
              onClick={() => setMachineSheetOpen(true)}
            >
              <span
                className="status-dot"
                style={{ background: activeMachine?.online ? "var(--success)" : "var(--helper)" }}
              />
              <Laptop size={14} strokeWidth={1.8} />
              <span>{activeMachine?.name ?? "选择机器"}</span>
              <ChevronDown size={13} strokeWidth={1.8} />
            </button>

            {workspaceMode !== "scratch" && (
              <button
                type="button"
                className="trigger-pill"
                style={{ minHeight: 40, padding: "0 12px" }}
                data-testid="new-thread-project-btn"
                onClick={() => setProjectSheetOpen(true)}
              >
                <Folder size={14} strokeWidth={1.8} />
                <span>{activeProject?.name ?? "选择项目"}</span>
                <ChevronDown size={13} strokeWidth={1.8} />
              </button>
            )}
          </div>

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
        </div>
      </div>

      <MobileComposer
        machine={activeMachine}
        modelChoice={effectiveChoice}
        permissionMode={effectivePermissionMode}
        {...(machineCap ? { permissionCeiling: machineCap } : {})}
        nativeProfileLocked={isNativeProfileRuntime}
        desktop={false}
        submitLabel="发送"
        onModelChange={setCustomChoice}
        onModeChange={setPermissionMode}
        onSend={handleCreate}
        onOpenMachineSettings={() => {
          if (activeMachine) onOpenMachineSettings(activeMachine.id);
        }}
      />

      {sheets}
    </div>
  );
}
