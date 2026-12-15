// Multi-machine task orchestration modal opened from 任务 (TaskBoard & OrchestrationMap).
// Lets the user choose a lead coordinator machine/project/runtime, configure 1..4 cross-machine worker steps
// (with optional peer collaboration), and start a verified lead thread via `store.startProjectThread`.
import { computed, effect, signal, Text, token, untracked, View } from "nsh";
import { Input } from "nsh/base";
import type { ProfileId } from "@bosun/protocol";
import type { NewThread } from "../commands/types";
import { machineName } from "../data/machine-name";
import { projectLabel } from "../projects/label";
import { newThreadMode } from "../data/modePicker";
import { consentSheet, machineRelaysQuestions, profileOffer, type ProfileConsentSheet } from "../data/native-profiles";
import { MODE_LABEL } from "../data/permissions";
import type { Project } from "../data/projects";
import { runtimeById, VISIBLE_RUNTIMES, type ClientRuntime } from "../data/runtime-registry";
import type { Machine } from "../data/types";
import { runnableRuntimes } from "../models";
import type { Store } from "../store";
import { imeComposing } from "./ime";
import { Badge, Button, Dot, Icon } from "./kit";
import { RuntimeLogo } from "./RuntimeLogo";
import { Bullets, Modal } from "./settings/AccountPage";
import { Choice, SettingRow, Toggle } from "./settings/parts";

export const MAX_ORCHESTRATION_WORKERS = 4;

export type OrchestrationWorkerSpec = {
  /** Stable key for `spawn_tasks` `clientKey` / `peers` references (defaults to `worker_1`, `worker_2`, ...). */
  key?: string;
  machineId: string;
  machineName: string;
  runtimeId: string;
  runtimeLabel: string;
  projectId: string;
  projectName: string;
  prompt: string;
};

export type OrchestrationPlan = {
  goal: string;
  lead: {
    machineId: string;
    machineName: string;
    runtimeId: string;
    runtimeLabel: string;
    projectId: string;
    projectName: string;
  };
  workers: readonly OrchestrationWorkerSpec[];
  peersEnabled: boolean;
};

/** Online machines with known presence that have at least one registered project. */
export function orchestratableMachines(machines: readonly Machine[], projects: readonly Project[]): Machine[] {
  const withProject = new Set(projects.map((project) => project.machineId));
  return machines.filter((machine) => machine.online && machine.presenceUnknown !== true && withProject.has(machine.id));
}

/** Visible runtimes runnable on `machine`, narrowed by `project.runtimes` when present. */
export function availableRuntimesForMachine(machine: Machine | undefined, project?: Project): ClientRuntime[] {
  if (!machine) return [];
  const runnable = runnableRuntimes(machine)
    .map((row) => runtimeById(row.id))
    .filter((rt): rt is ClientRuntime => !!rt);
  if (runnable.length > 0) {
    if (project && project.runtimes.length > 0) {
      const narrowed = runnable.filter((rt) => project.runtimes.includes(rt.label));
      if (narrowed.length > 0) return narrowed;
    }
    return runnable;
  }
  if (machine.runtimes == null && project && project.runtimes.length > 0) {
    return VISIBLE_RUNTIMES.filter((rt) => project.runtimes.includes(rt.label));
  }
  return [];
}

function routeNames(route: OrchestrationPlan["lead"]) {
  return {
    machine: machineName({ id: route.machineId, name: route.machineName }),
    project: projectLabel({ machineId: route.machineId, project: route.projectName, path: "" }, []) || "未命名项目",
  };
}

// Only the worker's spawn arguments need the exact wire values. Display names can repeat.
function spawnArgument(key: "target" | "project" | "runtime", value: string): string {
  return `(${key}: \`${value}\`)`;
}

/**
 * Pure prompt builder for the lead coordinator thread.
 * Instructs the lead agent to dispatch every configured worker using Bosun's `spawn_tasks` / `spawn_task` tools
 * with exact target machine IDs, project IDs, runtime IDs, prompts, and optional `peers` links.
 */
export function buildOrchestrationPrompt(plan: OrchestrationPlan): string {
  const lead = routeNames(plan.lead);
  const goal = plan.goal.trim();
  const firstLine = goal.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "多机协同任务";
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
    `你是本次多机协同编排的主控 Agent（运行在 ${lead.machine} · 项目 ${lead.project} · 运行时 ${plan.lead.runtimeLabel}）。`,
    "",
    "## 总体目标",
    goal || firstLine,
    "",
    "## 编排执行要求",
    workers.length > 1
      ? `请立即调用 Bosun 的 \`${toolName}\` 工具一次性批量派发以下 ${workers.length} 个子任务，严格使用下列 \`target\`、\`project\`、\`runtime\` 和 \`clientKey\` 参数，不要自行改写机器或项目 ID。`
      : `请立即调用 Bosun 的 \`${toolName}\` 工具（或 \`spawn_tasks\`）派发以下子任务，严格使用下列 \`target\`、\`project\` 和 \`runtime\` 参数，不要自行改写机器或项目 ID。`,
    ...(enablePeers
      ? ["已开启跨机互联协作（`peers`）：请在 `spawn_tasks` 中为每个子任务传入对应的 `peers` 数组，以便各子任务在执行期间直接互通进展与接口约定。"]
      : []),
    "",
    "## 跨机子任务清单",
  ];

  workers.forEach((worker, index) => {
    const peerKeys = enablePeers ? workers.filter((other) => other.key !== worker.key).map((other) => other.key) : [];
    lines.push(`${index + 1}. clientKey: \`${worker.key}\``);
    const names = routeNames(worker);
    lines.push(`   - 目标机器: ${names.machine} ${spawnArgument("target", worker.machineId)}`);
    lines.push(`   - 目标项目: ${names.project} ${spawnArgument("project", worker.projectId)}`);
    lines.push(`   - 目标运行时: ${worker.runtimeLabel} ${spawnArgument("runtime", worker.runtimeId)}`);
    if (enablePeers) {
      lines.push(`   - 互联协作 peers: [${peerKeys.map((key) => `\`${key}\``).join(", ")}]`);
    }
    lines.push(`   - 任务指令: ${worker.prompt}`);
  });

  lines.push("");
  lines.push("## 汇总交付");
  lines.push("派发完成后等待全部子任务结束，汇总各机器的产出与验证结果，并给出清晰的最终结论。");
  return lines.join("\n");
}

type WorkerDraft = {
  id: number;
  machineId: string;
  runtimeId: string;
  projectId: string;
  prompt: string;
};

type ConsentState = {
  profile: ProfileId;
  sheet: ProfileConsentSheet;
  key: string;
};

export function TaskOrchestrator(props: {
  store: Store;
  projects: () => readonly Project[];
  close: () => void;
}) {
  const s = props.store;
  const allProjects = props.projects;
  const onlineMachines = computed(() => s.machines().filter((machine) => machine.online && machine.presenceUnknown !== true));
  const eligibleMachines = computed(() => orchestratableMachines(s.machines(), allProjects()));

  const projectsFor = (machineId: string) => allProjects().filter((project) => project.machineId === machineId);
  const runtimesFor = (machineId: string, projectId: string) => {
    const machine = s.machine(machineId) ?? undefined;
    const project = projectsFor(machineId).find((item) => item.id === projectId);
    return availableRuntimesForMachine(machine, project);
  };

  const pickWorkerMachine = (leadId: string, slotIndex: number): string => {
    const eligible = eligibleMachines();
    if (eligible.length > 0) {
      const rotated = [
        ...eligible.filter((machine) => machine.id !== leadId),
        ...eligible.filter((machine) => machine.id === leadId),
      ];
      return rotated[slotIndex % rotated.length]!.id;
    }
    const online = onlineMachines();
    if (online.length === 0) return "";
    const rotatedOnline = [
      ...online.filter((machine) => machine.id !== leadId),
      ...online.filter((machine) => machine.id === leadId),
    ];
    return rotatedOnline[slotIndex % rotatedOnline.length]!.id;
  };

  let nextWorkerId = 1;
  const makeWorker = (leadId: string, slotIndex: number): WorkerDraft => {
    const machineId = pickWorkerMachine(leadId, slotIndex);
    const projectId = projectsFor(machineId)[0]?.id ?? "";
    const runtimeId = runtimesFor(machineId, projectId)[0]?.id ?? "";
    return { id: nextWorkerId++, machineId, runtimeId, projectId, prompt: "" };
  };

  const initialLeadMachine = eligibleMachines()[0]?.id ?? "";
  const initialLeadProject = initialLeadMachine ? projectsFor(initialLeadMachine)[0]?.id ?? "" : "";
  const initialLeadRuntime = initialLeadMachine ? runtimesFor(initialLeadMachine, initialLeadProject)[0]?.id ?? "" : "";

  const goal = signal("");
  const leadMachineId = signal(initialLeadMachine);
  const leadProjectId = signal(initialLeadProject);
  const leadRuntimeId = signal(initialLeadRuntime);
  const workers = signal<WorkerDraft[]>([makeWorker(initialLeadMachine, 0)]);
  const peersManual = signal<boolean | null>(null);
  const submitting = signal(false);
  const error = signal<string | null>(null);
  const consent = signal<ConsentState | null>(null);

  const peersEnabled = () => workers().length >= 2 && (peersManual() ?? true);

  // Keep selections valid when machine/project discovery arrives or changes while the modal is open.
  effect(() => {
    const eligible = eligibleMachines();
    const currentLead = untracked(leadMachineId);
    let nextLead = currentLead;
    if (!eligible.some((machine) => machine.id === currentLead)) {
      nextLead = eligible[0]?.id ?? "";
      leadMachineId.set(nextLead);
    }
    const leadProjects = projectsFor(nextLead);
    const currentProject = untracked(leadProjectId);
    const nextProject = leadProjects.some((project) => project.id === currentProject)
      ? currentProject
      : (leadProjects[0]?.id ?? "");
    if (nextProject !== currentProject) leadProjectId.set(nextProject);

    const leadRuntimes = runtimesFor(nextLead, nextProject);
    const currentRuntime = untracked(leadRuntimeId);
    const nextRuntime = leadRuntimes.some((rt) => rt.id === currentRuntime)
      ? currentRuntime
      : (leadRuntimes[0]?.id ?? "");
    if (nextRuntime !== currentRuntime) leadRuntimeId.set(nextRuntime);
  });

  effect(() => {
    const online = onlineMachines();
    const list = untracked(workers);
    let changed = false;
    const updated = list.map((worker, index) => {
      let { machineId, projectId, runtimeId } = worker;
      if (!online.some((machine) => machine.id === machineId)) {
        machineId = pickWorkerMachine(untracked(leadMachineId), index);
        changed = true;
      }
      const mProjects = projectsFor(machineId);
      if (!mProjects.some((project) => project.id === projectId)) {
        projectId = mProjects[0]?.id ?? "";
        changed = true;
      }
      const mRuntimes = runtimesFor(machineId, projectId);
      if (!mRuntimes.some((rt) => rt.id === runtimeId)) {
        runtimeId = mRuntimes[0]?.id ?? "";
        changed = true;
      }
      return { ...worker, machineId, projectId, runtimeId };
    });
    if (changed) workers.set(updated);
  });

  const leadMachine = () => eligibleMachines().find((machine) => machine.id === leadMachineId());
  const leadProjects = () => projectsFor(leadMachineId());
  const leadProject = () => leadProjects().find((project) => project.id === leadProjectId());
  const leadRuntimes = () => runtimesFor(leadMachineId(), leadProjectId());
  const leadRuntime = () => leadRuntimes().find((rt) => rt.id === leadRuntimeId());

  const consentKey = () => JSON.stringify([leadMachineId(), leadProjectId(), leadRuntimeId()]);
  effect(() => {
    const open = consent();
    if (open && open.key !== consentKey()) untracked(() => consent.set(null));
  });

  const setLeadMachine = (machineId: string) => {
    leadMachineId.set(machineId);
    const projectId = projectsFor(machineId)[0]?.id ?? "";
    leadProjectId.set(projectId);
    const available = runtimesFor(machineId, projectId);
    if (!available.some((rt) => rt.id === leadRuntimeId())) {
      leadRuntimeId.set(available[0]?.id ?? "");
    }
    error.set(null);
  };

  const setLeadProject = (projectId: string) => {
    leadProjectId.set(projectId);
    const available = runtimesFor(leadMachineId(), projectId);
    if (!available.some((rt) => rt.id === leadRuntimeId())) {
      leadRuntimeId.set(available[0]?.id ?? "");
    }
    error.set(null);
  };

  const updateWorker = (id: number, patch: Partial<WorkerDraft>) => {
    workers.set(workers().map((worker) => {
      if (worker.id !== id) return worker;
      const next = { ...worker, ...patch };
      if (patch.machineId !== undefined && patch.machineId !== worker.machineId) {
        const mProjects = projectsFor(patch.machineId);
        next.projectId = mProjects[0]?.id ?? "";
        const mRuntimes = runtimesFor(patch.machineId, next.projectId);
        if (!mRuntimes.some((rt) => rt.id === next.runtimeId)) {
          next.runtimeId = mRuntimes[0]?.id ?? "";
        }
      } else if (patch.projectId !== undefined && patch.projectId !== worker.projectId) {
        const mRuntimes = runtimesFor(next.machineId, patch.projectId);
        if (!mRuntimes.some((rt) => rt.id === next.runtimeId)) {
          next.runtimeId = mRuntimes[0]?.id ?? "";
        }
      }
      return next;
    }));
    error.set(null);
  };

  const addWorker = () => {
    const current = workers();
    if (current.length >= MAX_ORCHESTRATION_WORKERS) return;
    workers.set([...current, makeWorker(leadMachineId(), current.length)]);
    error.set(null);
  };

  const removeWorker = (id: number) => {
    const current = workers();
    if (current.length <= 1) return;
    workers.set(current.filter((worker) => worker.id !== id));
    error.set(null);
  };

  const blockedReason = (): string | null => {
    if (s.source.readOnly) return "当前为只读状态，无法发起跨机编排。";
    if (s.connection() !== "connected") return "当前已离线，重新连接后可发起编排。";
    if (eligibleMachines().length === 0) return "暂无在线且已登记项目的机器，请先在设置中连接机器并登记项目。";
    if (!s.canStartThread()) return "当前会话不支持创建新线程。";
    return null;
  };

  const workerIssue = (worker: WorkerDraft): string | null => {
    const machine = onlineMachines().find((item) => item.id === worker.machineId);
    if (!machine) return "请选择一台在线目标机器。";
    if (projectsFor(worker.machineId).length === 0) return `${machine.name} 尚未登记项目，无法作为执行目标。`;
    if (!worker.projectId) return "请选择目标项目。";
    if (runtimesFor(worker.machineId, worker.projectId).length === 0) return `${machine.name} 当前没有可用的运行时。`;
    if (!worker.runtimeId) return "请选择目标运行时。";
    return null;
  };

  const canSubmit = () => {
    if (submitting() || blockedReason()) return false;
    if (!leadMachine() || !leadProject() || !leadRuntime()) return false;
    if (!goal().trim()) return false;
    const list = workers();
    if (list.length === 0) return false;
    return list.every((worker) => !workerIssue(worker) && worker.prompt.trim().length > 0);
  };

  const validationHint = (): string | null => {
    const blocked = blockedReason();
    if (blocked) return blocked;
    if (!leadMachine() || !leadProject()) return "请选择主控机器和项目。";
    if (!leadRuntime()) return `${leadMachine()!.name} 当前没有可用的运行时。`;
    if (!goal().trim()) return "请输入编排总体目标。";
    const list = workers();
    const badWorkerIndex = list.findIndex((worker) => workerIssue(worker) !== null);
    if (badWorkerIndex >= 0) return `子任务 ${badWorkerIndex + 1}：${workerIssue(list[badWorkerIndex]!)}`;
    const emptyPromptIndex = list.findIndex((worker) => worker.prompt.trim().length === 0);
    if (emptyPromptIndex >= 0) return `请输入子任务 ${emptyPromptIndex + 1} 的任务指令。`;
    return null;
  };

  const isDirty = () => !submitting() && (goal().trim().length > 0 || workers().some((worker) => worker.prompt.trim().length > 0));

  const startOrchestration = async (profile?: ProfileId) => {
    if (!canSubmit()) return;
    const lead = leadMachine()!;
    const project = leadProject()!;
    const runtime = leadRuntime()!;
    const offer = profileOffer(lead, runtime.id);
    if (offer && (!offer.offered || profile !== offer.profile)) {
      if (!offer.offered) {
        error.set(offer.reason);
        return;
      }
      consent.set({
        profile: offer.profile,
        key: consentKey(),
        sheet: consentSheet(
          offer.profile,
          lead.name,
          { kind: "create", project: project.name },
          machineRelaysQuestions(lead, offer.profile),
        ),
      });
      return;
    }

    const plan: OrchestrationPlan = {
      goal: goal().trim(),
      lead: {
        machineId: lead.id,
        machineName: lead.name,
        runtimeId: runtime.id,
        runtimeLabel: runtime.label,
        projectId: project.id,
        projectName: project.name,
      },
      workers: workers().map((worker, index) => {
        const machine = onlineMachines().find((item) => item.id === worker.machineId)!;
        const workerProject = projectsFor(worker.machineId).find((item) => item.id === worker.projectId)!;
        const workerRuntime = runtimesFor(worker.machineId, worker.projectId).find((item) => item.id === worker.runtimeId)!;
        return {
          key: `worker_${index + 1}`,
          machineId: machine.id,
          machineName: machine.name,
          runtimeId: workerRuntime.id,
          runtimeLabel: workerRuntime.label,
          projectId: workerProject.id,
          projectName: workerProject.name,
          prompt: worker.prompt.trim(),
        };
      }),
      peersEnabled: peersEnabled(),
    };

    const prompt = buildOrchestrationPrompt(plan);
    const rtRow = lead.runtimes?.find((row) => row.id === runtime.id);
    const defaultModel = rtRow?.models?.find((model) => model.default)?.id ?? rtRow?.models?.[0]?.id;
    const startMode = newThreadMode(s.permissionCaps(lead.id, runtime.label));
    const input: NewThread = {
      machineId: lead.id,
      runtime: runtime.id,
      projectId: project.id,
      workspace: "shared",
      ...(profile !== undefined && { profile }),
      ...(defaultModel && { model: defaultModel }),
    };

    submitting.set(true);
    error.set(null);
    try {
      const started = s.startProjectThread(input, prompt, {
        machineId: lead.id,
        runtime: runtime.label,
        project: project.name,
        projectId: project.id,
        path: project.path ?? "",
        branch: project.branch ?? "",
        model: defaultModel ?? "默认模型",
        mode: startMode ? MODE_LABEL[startMode] : "需审批",
      });
      // `startProjectThread` switches to the new thread synchronously on valid input; close the builder modal right away.
      if (s.view() === "thread") {
        props.close();
        void started.catch(() => undefined);
        return;
      }
      await started;
      props.close();
    } catch {
      error.set("未能启动跨机编排，请检查机器连接与权限后重试。");
    } finally {
      submitting.set(false);
    }
  };

  return (
    <>
      <Modal
        id="task-orchestrator-modal"
        title="编排跨机任务"
        width={680}
        height={740}
        constrainHeight
        close={props.close}
        closeID="orchestrator-close"
        dismissable={!submitting()}
        dirty={isDirty}
        discardTitle="放弃当前编排配置？"
        footer={(request) => (
          <View class="gap-2 border-t border-hairline pt-3">
            <If when={error() || validationHint()}>
              {(hint) => (
                <Text
                  testID={error() ? "orchestrator-error" : "orchestrator-hint"}
                  class={`text-xs leading-4 ${error() ? "text-danger" : "text-description"}`}
                >
                  {hint()}
                </Text>
              )}
            </If>
            <View class="flex-row items-center justify-end gap-2">
              <Button testID="orchestrator-cancel" label="取消" variant="tertiary" disabled={submitting()} onPress={request} />
              <Button
                testID="orchestrator-start"
                label={submitting() ? "正在启动…" : "开始编排"}
                variant="primary"
                busy={submitting()}
                disabled={!canSubmit()}
                onPress={() => void startOrchestration()}
              />
            </View>
          </View>
        )}
      >
        <If when={blockedReason()}>
          {(reason) => (
            <View testID="orchestrator-blocked" class="rounded-xl border border-warning-border bg-warning-bg/30 px-3.5 py-2.5">
              <Text class="text-xs leading-5 text-warning-fg">{reason()}</Text>
            </View>
          )}
        </If>

        <If when={!blockedReason() && eligibleMachines().length === 1}>
          <View testID="orchestrator-single-machine-hint" class="rounded-xl border border-hairline bg-fill-weak px-3.5 py-2">
            <Text class="text-xs leading-4 text-description">
              当前仅 1 台机器在线，子任务将在该机器上并行执行；更多机器上线后可直接跨机派发。
            </Text>
          </View>
        </If>

        {/* Section 1: 编排目标 & 主控机器 */}
        <View testID="orchestrator-section-lead" class="gap-3 rounded-2xl border border-hairline bg-background/50 p-4">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-sm font-medium text-title">1. 编排目标与主控机器</Text>
            <If when={leadMachine() && leadRuntime()}>
              <View class="flex-row items-center gap-1.5 rounded-full bg-fill-weak px-2 py-0.5">
                <Dot color="bg-success" size={6} />
                <RuntimeLogo runtime={leadRuntime()!.label} size={12} />
                <Text class="text-xs text-subtitle">{`${leadMachine()!.name} · ${leadRuntime()!.label}`}</Text>
              </View>
            </If>
          </View>

          <View class="gap-1.5">
            <Text class="text-xs font-medium text-subtitle">编排目标</Text>
            <View class="rounded-xl border border-border bg-surface px-3 py-2">
              <Input
                testID="orchestrator-goal"
                accessibilityLabel="编排目标"
                multiline
                submitBehavior="newline"
                placeholder="描述本次跨机编排的总体目标，例如：并行改造后端接口与前端界面，最后汇总联调验证…"
                value={goal()}
                disabled={!!blockedReason() || submitting()}
                onChange={({ value }) => { goal.set(value); error.set(null); }}
                class="h-16 text-sm leading-[20px] text-body placeholder:text-helper"
              />
            </View>
          </View>

          <View class="flex-row gap-2">
            <View class="min-w-0 flex-1 gap-1">
              <Text class="text-xs text-description">主控机器</Text>
              <Choice
                id="orchestrator-lead-machine"
                label="主控机器"
                fullWidth
                value={leadMachineId()}
                empty="无可用机器"
                disabled={!!blockedReason() || submitting() || eligibleMachines().length === 0}
                options={eligibleMachines().map((machine) => ({ value: machine.id, label: machine.name }))}
                onChange={setLeadMachine}
              />
            </View>
            <View class="min-w-0 flex-1 gap-1">
              <Text class="text-xs text-description">主控运行时</Text>
              <Choice
                id="orchestrator-lead-runtime"
                label="主控运行时"
                fullWidth
                value={leadRuntimeId()}
                empty="无可用运行时"
                disabled={!!blockedReason() || submitting() || leadRuntimes().length === 0}
                options={leadRuntimes().map((rt) => ({ value: rt.id, label: rt.label }))}
                onChange={(value) => { leadRuntimeId.set(value); error.set(null); }}
              />
            </View>
            <View class="min-w-0 flex-1 gap-1">
              <Text class="text-xs text-description">主控项目</Text>
              <Choice
                id="orchestrator-lead-project"
                label="主控项目"
                fullWidth
                value={leadProjectId()}
                empty="无已登记项目"
                disabled={!!blockedReason() || submitting() || leadProjects().length === 0}
                options={leadProjects().map((project) => ({ value: project.id, label: project.name }))}
                onChange={setLeadProject}
              />
            </View>
          </View>
        </View>

        {/* Section 2: 跨机子任务步骤 */}
        <View testID="orchestrator-section-workers" class="gap-3">
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2">
              <Text class="text-sm font-medium text-title">2. 跨机子任务步骤</Text>
              <Badge testID="orchestrator-worker-count" text={`${workers().length}/${MAX_ORCHESTRATION_WORKERS}`} tone="neutral" />
            </View>
            <Button
              testID="orchestrator-add-worker"
              label="添加子任务"
              variant="secondary"
              compact
              leading={<Icon name="plus" size={13} color={token("title")} />}
              disabled={!!blockedReason() || submitting() || workers().length >= MAX_ORCHESTRATION_WORKERS}
              onPress={addWorker}
            />
          </View>

          <Each of={workers()} key={(worker) => worker.id}>
            {(worker, index) => {
              const targetMachine = () => onlineMachines().find((item) => item.id === worker().machineId);
              const targetProjects = () => projectsFor(worker().machineId);
              const targetRuntimes = () => runtimesFor(worker().machineId, worker().projectId);
              const targetRuntime = () => targetRuntimes().find((rt) => rt.id === worker().runtimeId);
              const crossMachine = () => !!leadMachine() && !!targetMachine() && leadMachine()!.id !== targetMachine()!.id;
              const issue = () => workerIssue(worker());
              return (
                <View testID={`orchestrator-worker:${index()}`} class="gap-2.5 rounded-2xl border border-hairline bg-background/50 p-3.5">
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="min-w-0 flex-1 flex-row items-center gap-2">
                      <Text class="text-xs font-semibold text-title">{`子任务 ${index() + 1}`}</Text>
                      <If when={targetMachine()}>
                        <View class="min-w-0 shrink flex-row items-center gap-1 rounded-full bg-fill-weak px-2 py-0.5">
                          <If when={targetRuntime()}>
                            <RuntimeLogo runtime={targetRuntime()!.label} size={11} />
                          </If>
                          <Text class="min-w-0 shrink truncate text-[11px] text-subtitle">
                            {crossMachine() ? `${leadMachine()!.name} → ${targetMachine()!.name}` : targetMachine()!.name}
                          </Text>
                        </View>
                      </If>
                    </View>
                    <If when={workers().length > 1}>
                      <Button
                        testID={`orchestrator-worker-remove:${index()}`}
                        label="移除"
                        variant="tertiary"
                        compact
                        disabled={submitting()}
                        onPress={() => removeWorker(worker().id)}
                      />
                    </If>
                  </View>

                  <View class="flex-row gap-2">
                    <View class="min-w-0 flex-1 gap-1">
                      <Text class="text-xs text-description">目标机器</Text>
                      <Choice
                        id={`orchestrator-worker-machine:${index()}`}
                        label={`子任务 ${index() + 1} 目标机器`}
                        fullWidth
                        value={worker().machineId}
                        empty="无在线机器"
                        disabled={!!blockedReason() || submitting() || onlineMachines().length === 0}
                        options={onlineMachines().map((machine) => ({ value: machine.id, label: machine.name }))}
                        onChange={(value) => updateWorker(worker().id, { machineId: value })}
                      />
                    </View>
                    <View class="min-w-0 flex-1 gap-1">
                      <Text class="text-xs text-description">目标运行时</Text>
                      <Choice
                        id={`orchestrator-worker-runtime:${index()}`}
                        label={`子任务 ${index() + 1} 目标运行时`}
                        fullWidth
                        value={worker().runtimeId}
                        empty="无可用运行时"
                        disabled={!!blockedReason() || submitting() || targetRuntimes().length === 0}
                        options={targetRuntimes().map((rt) => ({ value: rt.id, label: rt.label }))}
                        onChange={(value) => updateWorker(worker().id, { runtimeId: value })}
                      />
                    </View>
                    <View class="min-w-0 flex-1 gap-1">
                      <Text class="text-xs text-description">目标项目</Text>
                      <Choice
                        id={`orchestrator-worker-project:${index()}`}
                        label={`子任务 ${index() + 1} 目标项目`}
                        fullWidth
                        value={worker().projectId}
                        empty="无已登记项目"
                        disabled={!!blockedReason() || submitting() || targetProjects().length === 0}
                        options={targetProjects().map((project) => ({ value: project.id, label: project.name }))}
                        onChange={(value) => updateWorker(worker().id, { projectId: value })}
                      />
                    </View>
                  </View>

                  <View class="gap-1">
                    <Text class="text-xs text-description">任务指令</Text>
                    <View class="rounded-xl border border-border bg-surface px-3 py-2">
                      <Input
                        testID={`orchestrator-worker-prompt:${index()}`}
                        accessibilityLabel={`子任务 ${index() + 1} 指令`}
                        multiline
                        submitBehavior="newline"
                        placeholder="输入交给该机器执行的具体任务内容…"
                        value={worker().prompt}
                        disabled={!!blockedReason() || submitting()}
                        onChange={({ value }) => updateWorker(worker().id, { prompt: value })}
                        class="h-14 text-sm leading-[20px] text-body placeholder:text-helper"
                      />
                    </View>
                  </View>

                  <If when={issue()}>
                    {(msg) => <Text testID={`orchestrator-worker-issue:${index()}`} class="text-xs text-warning-fg">{msg()}</Text>}
                  </If>
                </View>
              );
            }}
          </Each>

          <View class="rounded-2xl border border-hairline bg-background/50 px-4 py-1">
            <SettingRow
              last
              dense
              label="允许子任务跨机互联协作 (peers)"
              detail={
                workers().length >= 2
                  ? (peersEnabled() ? "已开启：各子任务可通过 peers 相互同步中间结果与约定。" : "已关闭：各子任务独立向主控 Agent 汇报。")
                  : "添加 2 个及以上子任务后自动开启跨机互联协作。"
              }
            >
              <Toggle
                id="orchestrator-peers-toggle"
                label="允许子任务跨机互联协作 (peers)"
                value={peersEnabled()}
                disabled={!!blockedReason() || submitting() || workers().length < 2}
                onChange={(value) => peersManual.set(value)}
              />
            </SettingRow>
          </View>
        </View>
      </Modal>

      <If when={consent()}>
        {(open) => (
          <Modal
            id="orchestrator-profile-consent"
            title={open().sheet.title}
            close={() => consent.set(null)}
            height={560}
            constrainHeight
            footer={
              <View class="shrink-0 flex-row justify-end gap-2">
                <Button testID="orchestrator-profile-cancel" label={open().sheet.cancel} variant="tertiary" onPress={() => consent.set(null)} />
                <Button
                  testID="orchestrator-profile-confirm"
                  label={open().sheet.confirm}
                  variant="primary"
                  onPress={() => {
                    const shown = consent();
                    if (!shown || imeComposing() || shown.key !== consentKey()) return;
                    consent.set(null);
                    void startOrchestration(shown.profile);
                  }}
                />
              </View>
            }
          >
            <Text class="text-sm leading-[22px] text-body">{open().sheet.intro}</Text>
            <Bullets lines={open().sheet.lines} />
            <Text class="text-xs leading-5 text-description">{open().sheet.footer}</Text>
          </Modal>
        )}
      </If>
    </>
  );
}
