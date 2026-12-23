import React, { useEffect, useMemo, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import {
  runtimeMeta,
  strictestMode,
  visibleMachineRuntimes,
  type BosunDataSource,
  type Machine,
  type PermissionMode,
  type ProjectInfo,
  type RuntimeId,
  type RuntimeLabel,
  type ThreadId,
} from "@bosun/client-core";
import { StatusDot } from "./Primitives.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";

export const MAX_ORCHESTRATION_WORKERS = 4;

export interface OrchestrationWorkerSpec {
  key?: string;
  machineId: string;
  machineName: string;
  runtimeId: RuntimeId;
  runtimeLabel: RuntimeLabel;
  projectId: string;
  projectName: string;
  prompt: string;
}

export interface OrchestrationPlan {
  goal: string;
  lead: {
    machineId: string;
    machineName: string;
    runtimeId: RuntimeId;
    runtimeLabel: RuntimeLabel;
    projectId: string;
    projectName: string;
  };
  workers: readonly OrchestrationWorkerSpec[];
  peersEnabled: boolean;
}

/** Online machines that have at least one registered project (exact `TaskOrchestrator.tsx:53`). */
export function orchestratableMachines(machines: readonly Machine[]): Machine[] {
  return machines.filter(m => m.online && m.projects.length > 0);
}

/** Visible runnable runtimes on `machine` (`installed && enabled && logged_in && healthy`). */
export function availableRuntimesForMachine(
  machine: Machine | undefined,
): { id: RuntimeId; label: RuntimeLabel; defaultModel?: string }[] {
  if (!machine) return [];
  return visibleMachineRuntimes(machine).map(rt => {
    const meta = runtimeMeta(rt.id);
    const defaultModel = rt.models?.find(m => m.default)?.id ?? rt.models?.[0]?.id;
    return {
      id: rt.id,
      label: meta.label,
      ...(defaultModel ? { defaultModel } : {}),
    };
  });
}

function spawnArgument(key: "target" | "project" | "runtime", value: string): string {
  return `(${key}: \`${value}\`)`;
}

/**
 * Exact pure prompt builder ported from `apps/client/src/ui/TaskOrchestrator.tsx:94-142`.
 * Preserves coordinator/worker routing so the lead coordinator invokes `spawn_tasks`/`spawn_task`
 * with exact target machine/project/runtime IDs instead of bypassing coordinator routing.
 */
export function buildOrchestrationPrompt(plan: OrchestrationPlan): string {
  const goal = plan.goal.trim();
  const firstLine = goal.split(/\r?\n/).find(line => line.trim().length > 0)?.trim() ?? "多机协同任务";
  const workers = plan.workers.map((worker, index) => ({
    ...worker,
    key: worker.key?.trim() || `worker_${index + 1}`,
    prompt: worker.prompt.trim(),
  }));
  const enablePeers = plan.peersEnabled && workers.length > 1;
  const toolName = workers.length > 1 ? "spawn_tasks" : "spawn_task";

  const lines: string[] = [
    `跨机编排：${firstLine}`,
    "",
    `你是本次多机协同编排的主控 Agent（运行在 ${plan.lead.machineName} · 项目 ${plan.lead.projectName} · 运行时 ${plan.lead.runtimeLabel}）。`,
    "",
    "## 总体目标",
    goal || firstLine,
    "",
    "## 编排执行要求",
    workers.length > 1
      ? `请立即调用 Bosun 的 \`${toolName}\` 工具一次性批量派发以下 ${workers.length} 个子任务，严格使用下列 \`target\`、\`project\`、\`runtime\` 和 \`clientKey\` 参数，不要自行改写机器或项目 ID。`
      : `请立即调用 Bosun 的 \`${toolName}\` 工具（或 \`spawn_tasks\`）派发以下子任务，严格使用下列 \`target\`、\`project\` 和 \`runtime\` 参数，不要自行改写机器或项目 ID。`,
    ...(enablePeers
      ? [
          "已开启跨机互联协作（`peers`）：请在 `spawn_tasks` 中为每个子任务传入对应的 `peers` 数组，以便各子任务在执行期间直接互通进展与接口约定。",
        ]
      : []),
    "",
    "## 跨机子任务清单",
  ];

  workers.forEach((worker, index) => {
    const peerKeys = enablePeers
      ? workers.filter(other => other.key !== worker.key).map(other => other.key)
      : [];
    lines.push(`${index + 1}. clientKey: \`${worker.key}\``);
    lines.push(`   - 目标机器: ${worker.machineName} ${spawnArgument("target", worker.machineId)}`);
    lines.push(`   - 目标项目: ${worker.projectName} ${spawnArgument("project", worker.projectId)}`);
    lines.push(`   - 目标运行时: ${worker.runtimeLabel} ${spawnArgument("runtime", worker.runtimeId)}`);
    if (enablePeers) {
      lines.push(`   - 互联协作 peers: [${peerKeys.map(key => `\`${key}\``).join(", ")}]`);
    }
    lines.push(`   - 任务指令: ${worker.prompt}`);
  });

  lines.push("");
  lines.push("## 汇总交付");
  lines.push("派发完成后等待全部子任务结束，汇总各机器的产出与验证结果，并给出清晰的最终结论。");
  return lines.join("\n");
}

interface WorkerDraft {
  id: number;
  machineId: string;
  runtimeId: string;
  projectId: string;
  prompt: string;
}

export function TaskOrchestratorModal({
  source,
  onClose,
  onCreated,
}: {
  source: BosunDataSource;
  onClose: () => void;
  onCreated: (threadId: ThreadId) => void;
}) {
  const [sourceRev, setSourceRev] = useState(0);
  // React to live machine/project/runtime inventory updates while modal is open
  useEffect(() => {
    return source.subscribe(() => setSourceRev(v => v + 1));
  }, [source]);
  void sourceRev;

  const machines = source.machines();
  const onlineMachines = machines.filter(m => m.online);
  const eligibleMachines = orchestratableMachines(machines);

  const projectsFor = (machineId: string): ProjectInfo[] =>
    machines.find(m => m.id === machineId)?.projects ?? [];
  const runtimesFor = (machineId: string) =>
    availableRuntimesForMachine(machines.find(m => m.id === machineId));

  const pickWorkerMachine = (leadId: string, slotIndex: number): string => {
    const pool = eligibleMachines.length > 0 ? eligibleMachines : onlineMachines;
    if (pool.length === 0) return "";
    const rotated = [...pool.filter(m => m.id !== leadId), ...pool.filter(m => m.id === leadId)];
    return rotated[slotIndex % rotated.length]?.id ?? "";
  };

  const nextIdRef = useRef(1);
  const makeWorker = (leadId: string, slotIndex: number): WorkerDraft => {
    const machineId = pickWorkerMachine(leadId, slotIndex);
    const projectId = projectsFor(machineId)[0]?.id ?? "";
    const runtimeId = runtimesFor(machineId)[0]?.id ?? "";
    return { id: nextIdRef.current++, machineId, runtimeId, projectId, prompt: "" };
  };

  const initialLeadId = eligibleMachines[0]?.id ?? "";
  const [goal, setGoal] = useState("");
  const [leadMachineId, setLeadMachineId] = useState(initialLeadId);
  const [leadProjectId, setLeadProjectId] = useState(() => projectsFor(initialLeadId)[0]?.id ?? "");
  const [leadRuntimeId, setLeadRuntimeId] = useState(() => runtimesFor(initialLeadId)[0]?.id ?? "");
  const [workers, setWorkers] = useState<WorkerDraft[]>(() => [makeWorker(initialLeadId, 0)]);
  const [peersManual, setPeersManual] = useState<boolean | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [profileConsentKey, setProfileConsentKey] = useState<string | null>(null);

  const currentConsentKey = JSON.stringify([leadMachineId, leadProjectId, leadRuntimeId]);
  const profileConsentOpen = profileConsentKey !== null && profileConsentKey === currentConsentKey;

  const peersEnabled = workers.length >= 2 && (peersManual ?? true);
  const leadMachine = eligibleMachines.find(m => m.id === leadMachineId);
  const leadProjects = projectsFor(leadMachineId);
  const leadProject = leadProjects.find(p => p.id === leadProjectId);
  const leadRuntimes = runtimesFor(leadMachineId);
  const leadRuntime = leadRuntimes.find(r => r.id === leadRuntimeId);

  // Invalidate any open profile consent if lead selection changed
  useEffect(() => {
    if (profileConsentKey !== null && profileConsentKey !== currentConsentKey) {
      setProfileConsentKey(null);
    }
  }, [profileConsentKey, currentConsentKey]);

  const isDirty =
    !submitting && (goal.trim().length > 0 || workers.some(w => w.prompt.trim().length > 0));

  const requestClose = () => {
    if (submitting) return;
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (profileConsentOpen) {
          setProfileConsentKey(null);
        } else if (confirmDiscard) {
          setConfirmDiscard(false);
        } else {
          requestClose();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [profileConsentOpen, confirmDiscard, isDirty, submitting]);

  const blockedReason: string | null =
    source.connection() !== "connected"
      ? "当前已离线，重新连接后可发起编排。"
      : eligibleMachines.length === 0
        ? "暂无在线且已登记项目的机器，请先在设置中连接机器并登记项目。"
        : null;

  const workerIssue = (worker: WorkerDraft): string | null => {
    const machine = onlineMachines.find(m => m.id === worker.machineId);
    if (!machine) return "所选目标机器当前离线或不可用，请重新选择在线机器。";
    const mProjects = projectsFor(worker.machineId);
    if (mProjects.length === 0) return `${machine.name} 尚未登记项目，无法作为执行目标。`;
    if (!worker.projectId || !mProjects.some(p => p.id === worker.projectId)) {
      return `所选项目不在 ${machine.name} 的已登记项目列表中，请重新选择。`;
    }
    const mRuntimes = runtimesFor(worker.machineId);
    if (mRuntimes.length === 0) return `${machine.name} 当前没有可用的运行时。`;
    if (!worker.runtimeId || !mRuntimes.some(r => r.id === worker.runtimeId)) {
      return `所选运行时在 ${machine.name} 上当前不可用，请重新选择。`;
    }
    return null;
  };

  const canSubmit =
    !submitting &&
    !blockedReason &&
    Boolean(leadMachine && leadProject && leadRuntime) &&
    goal.trim().length > 0 &&
    workers.length > 0 &&
    workers.every(w => !workerIssue(w) && w.prompt.trim().length > 0);

  const validationHint: string | null = (() => {
    if (blockedReason) return blockedReason;
    if (!leadMachine || !leadProject) return "请选择主控机器和项目。";
    if (!leadRuntime) return `${leadMachine.name} 当前没有可用的运行时。`;
    if (!goal.trim()) return "请输入编排总体目标。";
    const badIdx = workers.findIndex(w => workerIssue(w) !== null);
    if (badIdx >= 0) return `子任务 ${badIdx + 1}：${workerIssue(workers[badIdx]!)}`;
    const emptyIdx = workers.findIndex(w => w.prompt.trim().length === 0);
    if (emptyIdx >= 0) return `请输入子任务 ${emptyIdx + 1} 的任务指令。`;
    return null;
  })();

  const handleLeadMachineChange = (nextId: string) => {
    setLeadMachineId(nextId);
    const nextProjects = projectsFor(nextId);
    setLeadProjectId(nextProjects[0]?.id ?? "");
    const nextRuntimes = runtimesFor(nextId);
    if (!nextRuntimes.some(r => r.id === leadRuntimeId)) {
      setLeadRuntimeId(nextRuntimes[0]?.id ?? "");
    }
    setProfileConsentKey(null);
    setError(null);
  };

  const updateWorker = (id: number, patch: Partial<WorkerDraft>) => {
    setWorkers(prev =>
      prev.map(w => {
        if (w.id !== id) return w;
        const next = { ...w, ...patch };
        if (patch.machineId !== undefined && patch.machineId !== w.machineId) {
          const mProjects = projectsFor(patch.machineId);
          next.projectId = mProjects[0]?.id ?? "";
          const mRuntimes = runtimesFor(patch.machineId);
          if (!mRuntimes.some(r => r.id === next.runtimeId)) {
            next.runtimeId = mRuntimes[0]?.id ?? "";
          }
        }
        return next;
      }),
    );
    setError(null);
  };

  const addWorker = () => {
    if (workers.length >= MAX_ORCHESTRATION_WORKERS) return;
    setWorkers(prev => [...prev, makeWorker(leadMachineId, prev.length)]);
    setError(null);
  };

  const removeWorker = (id: number) => {
    if (workers.length <= 1) return;
    setWorkers(prev => prev.filter(w => w.id !== id));
    setError(null);
  };

  const executeStart = async (confirmedConsentKey: string | null) => {
    if (submitting) return;
    if (source.connection() !== "connected") {
      setError("当前已离线，重新连接后可发起编排。");
      return;
    }

    // Re-validate against live source inventory without non-null assertions or silent rerouting.
    const liveMachines = source.machines();
    const liveLead = orchestratableMachines(liveMachines).find(m => m.id === leadMachineId);
    if (!liveLead) {
      setError("所选主控机器已离线或不可用，请重新选择主控机器。");
      return;
    }
    const liveLeadProject = liveLead.projects.find(p => p.id === leadProjectId);
    if (!liveLeadProject) {
      setError("所选主控项目已不可用，请重新选择主控项目。");
      return;
    }
    const liveLeadRuntime = availableRuntimesForMachine(liveLead).find(r => r.id === leadRuntimeId);
    if (!liveLeadRuntime) {
      setError(`${liveLead.name} 上所选主控运行时当前不可用，请重新选择。`);
      return;
    }
    if (!goal.trim() || workers.length === 0) {
      setError("请填写编排总体目标与至少 1 个子任务。");
      return;
    }

    const resolvedWorkers: OrchestrationWorkerSpec[] = [];
    for (let idx = 0; idx < workers.length; idx++) {
      const w = workers[idx]!;
      const targetMachine = liveMachines.find(m => m.id === w.machineId && m.online);
      if (!targetMachine) {
        setError(`子任务 ${idx + 1} 的目标机器当前离线或不可用，请重新选择。`);
        return;
      }
      const targetProject = targetMachine.projects.find(p => p.id === w.projectId);
      if (!targetProject) {
        setError(`子任务 ${idx + 1} 的目标项目不在 ${targetMachine.name} 已登记列表中，请重新选择。`);
        return;
      }
      const targetRuntime = availableRuntimesForMachine(targetMachine).find(r => r.id === w.runtimeId);
      if (!targetRuntime) {
        setError(`子任务 ${idx + 1} 的目标运行时在 ${targetMachine.name} 上当前不可用，请重新选择。`);
        return;
      }
      if (!w.prompt.trim()) {
        setError(`请输入子任务 ${idx + 1} 的任务指令。`);
        return;
      }
      resolvedWorkers.push({
        key: `worker_${idx + 1}`,
        machineId: targetMachine.id,
        machineName: targetMachine.name,
        runtimeId: targetRuntime.id,
        runtimeLabel: targetRuntime.label,
        projectId: targetProject.id,
        projectName: targetProject.name,
        prompt: w.prompt.trim(),
      });
    }

    const submissionConsentKey = JSON.stringify([liveLead.id, liveLeadProject.id, liveLeadRuntime.id]);
    // Antigravity (`agy`) uses `agy_native_default` profile -> require explicit consent bound to current lead tuple.
    if (liveLeadRuntime.id === "agy" && confirmedConsentKey !== submissionConsentKey) {
      setProfileConsentKey(submissionConsentKey);
      return;
    }

    const plan: OrchestrationPlan = {
      goal: goal.trim(),
      lead: {
        machineId: liveLead.id,
        machineName: liveLead.name,
        runtimeId: liveLeadRuntime.id,
        runtimeLabel: liveLeadRuntime.label,
        projectId: liveLeadProject.id,
        projectName: liveLeadProject.name,
      },
      workers: resolvedWorkers,
      peersEnabled: resolvedWorkers.length >= 2 && (peersManual ?? true),
    };

    const prompt = buildOrchestrationPrompt(plan);
    const machineCap =
      liveLead.permissionCaps?.[liveLeadRuntime.id] ?? liveLead.permissionCap ?? "full_access";
    const permissionMode: PermissionMode =
      liveLeadRuntime.id === "agy"
        ? strictestMode("approval_required", machineCap)
        : strictestMode("auto_edit", machineCap);

    setSubmitting(true);
    setError(null);
    try {
      const threadId = await source.createThread({
        machineId: liveLead.id,
        projectId: liveLeadProject.id,
        workspaceMode: "main",
        runtimeId: liveLeadRuntime.id,
        ...(liveLeadRuntime.defaultModel ? { model: liveLeadRuntime.defaultModel } : {}),
        permissionMode,
        text: prompt,
      });
      onClose();
      onCreated(threadId);
    } catch {
      setError("未能启动跨机编排，请检查机器连接与权限后重试。");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="bosun-dialog-backdrop" data-testid="task-orchestrator-modal">
        <div
          role="dialog"
          aria-modal="true"
          aria-label="编排跨机任务"
          className="bosun-orchestrator-panel"
          onClick={e => e.stopPropagation()}
        >
          {confirmDiscard ? (
            <div data-testid="orchestrator-discard-confirm" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 500, color: "var(--title)" }}>
                放弃当前编排配置？
              </h2>
              <p style={{ margin: 0, fontSize: 13.5, color: "var(--description)", lineHeight: 1.5 }}>
                关闭后会丢失已填写的编排目标和子任务指令。
              </p>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => setConfirmDiscard(false)}
                >
                  继续编辑
                </button>
                <button
                  type="button"
                  className="btn btn--danger btn--sm"
                  data-testid="orchestrator-discard-yes"
                  onClick={onClose}
                >
                  放弃并关闭
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* Header */}
              <div className="bosun-orchestrator-panel__head">
                <h2 style={{ margin: 0, fontSize: 18, fontWeight: 500, color: "var(--title)", flex: 1 }}>
                  编排跨机任务
                </h2>
                <button
                  type="button"
                  data-testid="orchestrator-close"
                  aria-label="关闭"
                  disabled={submitting}
                  className="bosun-chrome-icon-btn"
                  onClick={requestClose}
                >
                  <X size={16} strokeWidth={1.8} />
                </button>
              </div>

              {/* Scrollable Body */}
              <div className="scroll-body bosun-orchestrator-panel__body">
                {blockedReason && (
                  <div data-testid="orchestrator-blocked" className="bosun-orch-banner bosun-orch-banner--warn">
                    {blockedReason}
                  </div>
                )}

                {!blockedReason && eligibleMachines.length === 1 && (
                  <div data-testid="orchestrator-single-machine-hint" className="bosun-orch-banner">
                    当前仅 1 台机器在线，子任务将在该机器上并行执行；更多机器上线后可直接跨机派发。
                  </div>
                )}

                {/* Section 1: 编排目标与主控机器 */}
                <section data-testid="orchestrator-section-lead" className="bosun-orch-card">
                  <div className="bosun-orch-card__head">
                    <span className="bosun-orch-card__title">1. 编排目标与主控机器</span>
                    {leadMachine && leadRuntime && (
                      <span className="bosun-orch-pill">
                        <StatusDot tone="success" />
                        <RuntimeLogo runtime={leadRuntime.label} size={12} />
                        <span>{`${leadMachine.name} · ${leadRuntime.label}`}</span>
                      </span>
                    )}
                  </div>

                  <label className="bosun-orch-field">
                    <span className="bosun-orch-label">编排目标</span>
                    <textarea
                      data-testid="orchestrator-goal"
                      aria-label="编排目标"
                      rows={3}
                      placeholder="描述本次跨机编排的总体目标，例如：并行改造后端接口与前端界面，最后汇总联调验证…"
                      value={goal}
                      disabled={Boolean(blockedReason) || submitting}
                      onChange={e => {
                        setGoal(e.target.value);
                        setError(null);
                      }}
                      className="bosun-orch-textarea"
                    />
                  </label>

                  <div className="bosun-orch-grid3">
                    <label className="bosun-orch-field">
                      <span className="bosun-orch-sublabel">主控机器</span>
                      <select
                        data-testid="orchestrator-lead-machine"
                        aria-label="主控机器"
                        className="bosun-settings-select bosun-settings-select--full"
                        value={leadMachineId}
                        disabled={Boolean(blockedReason) || submitting || eligibleMachines.length === 0}
                        onChange={e => handleLeadMachineChange(e.target.value)}
                      >
                        {eligibleMachines.length === 0 ? (
                          <option value="">无可用机器</option>
                        ) : (
                          eligibleMachines.map(m => (
                            <option key={m.id} value={m.id}>
                              {m.name}
                            </option>
                          ))
                        )}
                      </select>
                    </label>

                    <label className="bosun-orch-field">
                      <span className="bosun-orch-sublabel">主控运行时</span>
                      <select
                        data-testid="orchestrator-lead-runtime"
                        aria-label="主控运行时"
                        className="bosun-settings-select bosun-settings-select--full"
                        value={leadRuntimeId}
                        disabled={Boolean(blockedReason) || submitting || leadRuntimes.length === 0}
                        onChange={e => {
                          setLeadRuntimeId(e.target.value);
                          setProfileConsentKey(null);
                          setError(null);
                        }}
                      >
                        {leadRuntimes.length === 0 ? (
                          <option value="">无可用运行时</option>
                        ) : (
                          leadRuntimes.map(rt => (
                            <option key={rt.id} value={rt.id}>
                              {rt.label}
                            </option>
                          ))
                        )}
                      </select>
                    </label>

                    <label className="bosun-orch-field">
                      <span className="bosun-orch-sublabel">主控项目</span>
                      <select
                        data-testid="orchestrator-lead-project"
                        aria-label="主控项目"
                        className="bosun-settings-select bosun-settings-select--full"
                        value={leadProjectId}
                        disabled={Boolean(blockedReason) || submitting || leadProjects.length === 0}
                        onChange={e => {
                          setLeadProjectId(e.target.value);
                          setError(null);
                        }}
                      >
                        {leadProjects.length === 0 ? (
                          <option value="">无已登记项目</option>
                        ) : (
                          leadProjects.map(p => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))
                        )}
                      </select>
                    </label>
                  </div>
                </section>

                {/* Section 2: 跨机子任务步骤 */}
                <section data-testid="orchestrator-section-workers" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div className="bosun-orch-card__head">
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <span className="bosun-orch-card__title">2. 跨机子任务步骤</span>
                      <span data-testid="orchestrator-worker-count" className="badge badge--neutral tabular">
                        {workers.length}/{MAX_ORCHESTRATION_WORKERS}
                      </span>
                    </div>
                    <button
                      type="button"
                      data-testid="orchestrator-add-worker"
                      className="btn btn--secondary btn--sm"
                      style={{ minHeight: 30, padding: "0 10px" }}
                      disabled={Boolean(blockedReason) || submitting || workers.length >= MAX_ORCHESTRATION_WORKERS}
                      onClick={addWorker}
                    >
                      <Plus size={13} strokeWidth={2} />
                      <span>添加子任务</span>
                    </button>
                  </div>

                  {workers.map((worker, idx) => {
                    const targetMachine = onlineMachines.find(m => m.id === worker.machineId);
                    const targetProjects = projectsFor(worker.machineId);
                    const targetRuntimes = runtimesFor(worker.machineId);
                    const targetRuntime = targetRuntimes.find(r => r.id === worker.runtimeId);
                    const crossMachine = Boolean(leadMachine && targetMachine && leadMachine.id !== targetMachine.id);
                    const issue = workerIssue(worker);

                    return (
                      <div key={worker.id} data-testid={`orchestrator-worker:${idx}`} className="bosun-orch-card">
                        <div className="bosun-orch-card__head">
                          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                            <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--title)" }}>
                              子任务 {idx + 1}
                            </span>
                            {targetMachine && (
                              <span className="bosun-orch-pill">
                                {targetRuntime && <RuntimeLogo runtime={targetRuntime.label} size={11} />}
                                <span className="truncate">
                                  {crossMachine
                                    ? `${leadMachine!.name} → ${targetMachine.name}`
                                    : targetMachine.name}
                                </span>
                              </span>
                            )}
                          </div>
                          {workers.length > 1 && (
                            <button
                              type="button"
                              data-testid={`orchestrator-worker-remove:${idx}`}
                              className="btn btn--ghost btn--sm"
                              style={{ minHeight: 26, padding: "0 8px", fontSize: 12 }}
                              disabled={submitting}
                              onClick={() => removeWorker(worker.id)}
                            >
                              移除
                            </button>
                          )}
                        </div>

                        <div className="bosun-orch-grid3">
                          <label className="bosun-orch-field">
                            <span className="bosun-orch-sublabel">目标机器</span>
                            <select
                              data-testid={`orchestrator-worker-machine:${idx}`}
                              aria-label={`子任务 ${idx + 1} 目标机器`}
                              className="bosun-settings-select bosun-settings-select--full"
                              value={worker.machineId}
                              disabled={Boolean(blockedReason) || submitting || onlineMachines.length === 0}
                              onChange={e => updateWorker(worker.id, { machineId: e.target.value })}
                            >
                              {onlineMachines.length === 0 ? (
                                <option value="">无在线机器</option>
                              ) : (
                                onlineMachines.map(m => (
                                  <option key={m.id} value={m.id}>
                                    {m.name}
                                  </option>
                                ))
                              )}
                            </select>
                          </label>

                          <label className="bosun-orch-field">
                            <span className="bosun-orch-sublabel">目标运行时</span>
                            <select
                              data-testid={`orchestrator-worker-runtime:${idx}`}
                              aria-label={`子任务 ${idx + 1} 目标运行时`}
                              className="bosun-settings-select bosun-settings-select--full"
                              value={worker.runtimeId}
                              disabled={Boolean(blockedReason) || submitting || targetRuntimes.length === 0}
                              onChange={e => updateWorker(worker.id, { runtimeId: e.target.value })}
                            >
                              {targetRuntimes.length === 0 ? (
                                <option value="">无可用运行时</option>
                              ) : (
                                targetRuntimes.map(rt => (
                                  <option key={rt.id} value={rt.id}>
                                    {rt.label}
                                  </option>
                                ))
                              )}
                            </select>
                          </label>

                          <label className="bosun-orch-field">
                            <span className="bosun-orch-sublabel">目标项目</span>
                            <select
                              data-testid={`orchestrator-worker-project:${idx}`}
                              aria-label={`子任务 ${idx + 1} 目标项目`}
                              className="bosun-settings-select bosun-settings-select--full"
                              value={worker.projectId}
                              disabled={Boolean(blockedReason) || submitting || targetProjects.length === 0}
                              onChange={e => updateWorker(worker.id, { projectId: e.target.value })}
                            >
                              {targetProjects.length === 0 ? (
                                <option value="">无已登记项目</option>
                              ) : (
                                targetProjects.map(p => (
                                  <option key={p.id} value={p.id}>
                                    {p.name}
                                  </option>
                                ))
                              )}
                            </select>
                          </label>
                        </div>

                        <label className="bosun-orch-field">
                          <span className="bosun-orch-sublabel">任务指令</span>
                          <textarea
                            data-testid={`orchestrator-worker-prompt:${idx}`}
                            aria-label={`子任务 ${idx + 1} 指令`}
                            rows={2}
                            placeholder="输入交给该机器执行的具体任务内容…"
                            value={worker.prompt}
                            disabled={Boolean(blockedReason) || submitting}
                            onChange={e => updateWorker(worker.id, { prompt: e.target.value })}
                            className="bosun-orch-textarea bosun-orch-textarea--sm"
                          />
                        </label>

                        {issue && (
                          <div data-testid={`orchestrator-worker-issue:${idx}`} style={{ fontSize: 12, color: "var(--warning-fg)" }}>
                            {issue}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  <div className="bosun-orch-peers-row">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 13.5, fontWeight: 500, color: "var(--title)" }}>
                        允许子任务跨机互联协作 (peers)
                      </div>
                      <div style={{ fontSize: 12, color: "var(--description)", marginTop: 2 }}>
                        {workers.length >= 2
                          ? peersEnabled
                            ? "已开启：各子任务可通过 peers 相互同步中间结果与约定。"
                            : "已关闭：各子任务独立向主控 Agent 汇报。"
                          : "添加 2 个及以上子任务后自动开启跨机互联协作。"}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={peersEnabled}
                      aria-label="允许子任务跨机互联协作 (peers)"
                      data-testid="orchestrator-peers-toggle"
                      disabled={Boolean(blockedReason) || submitting || workers.length < 2}
                      className={`bosun-switch${peersEnabled ? " bosun-switch--on" : ""}`}
                      onClick={() => setPeersManual(!peersEnabled)}
                    >
                      <span className="bosun-switch__thumb" />
                    </button>
                  </div>
                </section>
              </div>

              {/* Footer */}
              <div className="bosun-orchestrator-panel__foot">
                {(error || validationHint) && (
                  <div
                    data-testid={error ? "orchestrator-error" : "orchestrator-hint"}
                    style={{
                      fontSize: 12,
                      lineHeight: 1.4,
                      color: error ? "var(--danger)" : "var(--description)",
                    }}
                  >
                    {error ?? validationHint}
                  </div>
                )}
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <button
                    type="button"
                    data-testid="orchestrator-cancel"
                    className="btn btn--ghost btn--sm"
                    disabled={submitting}
                    onClick={requestClose}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    data-testid="orchestrator-start"
                    className="btn btn--primary btn--sm"
                    disabled={!canSubmit}
                    onClick={() => void executeStart(null)}
                  >
                    {submitting ? "正在启动…" : "开始编排"}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Native profile consent dialog when lead runtime is Antigravity (`agy_native_default`) */}
      {profileConsentOpen && leadMachine && leadProject && (
        <div className="bosun-dialog-backdrop" style={{ zIndex: 90 }}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label="确认使用原生配置启动主控线程"
            data-testid="orchestrator-profile-consent"
            className="bosun-dialog"
            onClick={e => e.stopPropagation()}
          >
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "var(--title)" }}>
              使用 Antigravity 原生配置启动主控线程
            </h3>
            <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.6, color: "var(--body)" }}>
              将在 <strong>{leadMachine.name}</strong> 的项目 <strong>{leadProject.name}</strong> 中以受控原生配置{" "}
              <code className="mono">agy_native_default</code> 启动主控线程：
            </p>
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.6, color: "var(--subtitle)" }}>
              <li>主控线程固定以「需审批（approval_required）」模式运行。</li>
              <li>子任务派发与越界操作均需经过验证后执行。</li>
            </ul>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
              <button
                type="button"
                data-testid="orchestrator-profile-cancel"
                className="btn btn--ghost btn--sm"
                onClick={() => setProfileConsentKey(null)}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="orchestrator-profile-confirm"
                className="btn btn--primary btn--sm"
                onClick={() => {
                  const key = profileConsentKey;
                  setProfileConsentKey(null);
                  void executeStart(key);
                }}
              >
                确认并开始编排
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
