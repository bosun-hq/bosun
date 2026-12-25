import React, { useEffect, useState } from "react";
import {
  PERMISSION_MODE_META,
  TASK_POLICY_TEXT,
  taskPolicyCap,
  taskPolicyProjects,
  taskPolicySources,
  type BosunDataSource,
  type Machine,
  type PermissionMode,
  type TaskPolicyDecision,
  type TaskPolicyEdit,
} from "@bosun/client-core";
import { ChoiceSelect, type ChoiceOption } from "./FormControls.tsx";
import { Toggle } from "./kit.tsx";

const DECISIONS = (["accept", "ask", "reject"] as const).map(value => ({ value, label: TASK_POLICY_TEXT[value] }));
const MODES = (["read_only", "approval_required", "auto_edit", "full_access"] as const)
  .map(value => ({ value, label: PERMISSION_MODE_META[value].label }));
const PROJECT_SCOPES: readonly ChoiceOption<"all" | "some">[] = [
  { value: "all", label: "只限已登记项目" },
  { value: "some", label: "只用选中的项目" },
];

const OWN_TASKS: Readonly<Record<TaskPolicyDecision, { rule: string; detail: string }>> = {
  accept: { rule: "直接运行", detail: "Agent 在自己的项目里派任务不会问你，派到别的项目会先问。想每次都问，把默认重新选成“先问我”。" },
  ask: { rule: "先问我", detail: "这台机器上的 Agent 每次派任务都会先问你，跟随默认。" },
  reject: { rule: "拒绝", detail: "这台机器上的 Agent 不能在本机派任务，跟随默认。" },
};

type Row = { key: string; label: string; detail?: React.ReactNode; control: React.ReactNode };

/** One settings section. The phone and the desktop settings each have their own look. */
function Section({ title, note, rows, phone, testId }: { title: string; note?: React.ReactNode; rows: Row[]; phone: boolean; testId: string }) {
  const body = rows.map((row, i) => (
    <div key={row.key} className={phone ? "settings-row" : `bosun-setting-row${i === rows.length - 1 ? " bosun-setting-row--last" : ""}`}>
      <div className="bosun-setting-row__info">
        <div className="bosun-setting-row__label">{row.label}</div>
        {row.detail && <div className="bosun-setting-row__detail">{row.detail}</div>}
      </div>
      <div className="bosun-setting-row__control">{row.control}</div>
    </div>
  ));
  return phone ? (
    <section data-testid={testId}>
      <div className="section-label"><span>{title}</span></div>
      <div className="settings-group">{body}</div>
      {note && <div style={{ margin: "8px 4px 0" }}>{note}</div>}
    </section>
  ) : (
    <section className="bosun-settings-section" data-testid={testId}>
      <div className="bosun-settings-section__head"><h2 className="bosun-settings-section__title">{title}</h2></div>
      <div>{body}</div>
      {note}
    </section>
  );
}

/** Runs one change at a time and keeps the reason when it fails. */
function useChange(machine: Machine) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [machine.id, machine.online]);
  const change = async (run: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "没有保存成功，请重试。");
    } finally {
      setBusy(false);
    }
  };
  const note = error ? (
    <div role="alert" className="bosun-setting-row__detail" style={{ color: "var(--danger)" }}>{error}</div>
  ) : !machine.online ? (
    <div className="bosun-setting-row__detail">“{machine.name}”不在线，等它上线后才能修改。</div>
  ) : null;
  return { disabled: busy || !machine.online, change, note };
}

function TaskPermissions({ source, machine, phone }: { source: BosunDataSource; machine: Machine; phone: boolean }) {
  const { disabled, change, note } = useChange(machine);
  const policy = machine.taskPolicy!;
  const cap = taskPolicyCap(policy);
  const { decision, projects } = policy.default;
  const scope = taskPolicyProjects(policy, machine);
  const edit = (next: TaskPolicyEdit) => change(() => source.setTaskPolicy!(machine.id, next));

  const describe = (rule: TaskPolicyDecision) =>
    rule === "reject" ? "不接受它的任务" : `${rule === "accept" ? "直接运行它的任务" : "每个任务都先问我"}；${scope}；最高${PERMISSION_MODE_META[cap].label}`;

  const rows: Row[] = [
    {
      key: "trust",
      label: "信任同账号机器（一键自动接单）",
      detail: decision === "accept" ? "已开启：同账号机器派发自动接单" : "未开启：新任务需手动确认",
      control: (
        <Toggle testId="task-policy-trust" label="信任同账号机器（一键自动接单）" checked={decision === "accept"} disabled={disabled}
          onChange={on => edit({ default: { decision: on ? "accept" : "ask" } })} />
      ),
    },
    {
      key: "default",
      label: "接受其他机器派来的任务",
      detail: "没有单独设置的机器都按这个来。",
      control: (
        <ChoiceSelect<TaskPolicyDecision> ariaLabel="默认怎样处理其他机器的任务" testId="task-policy-default" disabled={disabled}
          value={decision} options={DECISIONS} onChange={next => edit({ default: { decision: next } })} />
      ),
    },
    ...(machine.ownTaskDecision ? [{
      key: "own",
      label: "这台机器自己的任务",
      detail: OWN_TASKS[machine.ownTaskDecision].detail,
      control: <span className="badge badge--neutral" data-testid="task-policy-own">{OWN_TASKS[machine.ownTaskDecision].rule}</span>,
    }] : []),
    {
      key: "cap",
      label: "子任务最高运行模式",
      detail: "实际模式取调用方当前模式和这个上限中更严的一个。",
      control: (
        <ChoiceSelect<PermissionMode> ariaLabel="其他机器的任务最高能用的权限" testId="task-policy-cap" disabled={disabled}
          value={cap} options={MODES} onChange={next => next !== cap && edit({ cap: next })} />
      ),
    },
    {
      key: "projects",
      label: "允许的工作目录",
      detail: <>已登记 {machine.projects.length} 个项目。也可以在机器上运行 <code>bosun project add</code>。</>,
      control: (
        <ChoiceSelect<"all" | "some"> ariaLabel="其他机器的任务能用哪些项目" testId="task-policy-projects" disabled={disabled}
          value={projects === "all" ? "all" : "some"} options={PROJECT_SCOPES}
          onChange={next => next !== (projects === "all" ? "all" : "some") &&
            edit({ default: { projects: next === "all" ? "all" : machine.projects.map(p => p.id) } })} />
      ),
    },
    ...(projects === "all" ? [] : machine.projects.map((project): Row => {
      const allowed = projects.includes(project.id);
      return {
        key: `project:${project.id}`,
        label: project.name,
        ...(project.path ? { detail: project.path } : {}),
        control: (
          <Toggle label={`允许用“${project.name}”`} checked={allowed} disabled={disabled}
            onChange={() => edit({ default: { projects: allowed ? projects.filter(id => id !== project.id) : [...projects, project.id] } })} />
        ),
      };
    })),
  ];
  const peers = taskPolicySources(policy, machine.id, source.machines()).map((from): Row => ({
      key: from.id,
      label: from.name,
      detail: describe(from.decision ?? decision),
      control: (
        <ChoiceSelect<TaskPolicyDecision | "default"> ariaLabel={`怎样处理“${from.name}”的任务`} testId={`task-policy-peer:${from.id}`} disabled={disabled}
          value={from.decision ?? "default"}
          options={[
            // An older daemon can change a rule but not forget it.
            { value: "default", label: `默认（${TASK_POLICY_TEXT[decision]}）`, disabled: Boolean(from.decision) && !machine.supportsTaskPolicyReset },
            ...DECISIONS,
          ]}
          onChange={next => next !== (from.decision ?? "default") && edit({ peer: { source: from.id, decision: next } })} />
      ),
    }));
  return <>
    <Section title="接单权限" rows={rows} note={note} phone={phone} testId="machine-task-policy" />
    {peers.length > 0 && <Section title="自动接受来自" rows={peers} phone={phone} testId="machine-task-peers" />}
  </>;
}

function DevelopmentServersSetting({ source, machine, phone }: { source: BosunDataSource; machine: Machine; phone: boolean }) {
  const { disabled, change, note } = useChange(machine);
  const { enabled, locked } = machine.developmentPorts!;
  const unreachable = source.reachesDevelopmentServers === false;
  return (
    <Section
      title="开发服务"
      phone={phone}
      note={note}
      testId="machine-development-servers"
      rows={[{
        key: "ports",
        label: "在线程里列出开发服务",
        detail: unreachable
          ? "你用的 Bosun 服务器没有给出能用的实时连接，这里读不到开发服务。"
          : locked
            ? "由这台机器的环境变量 BOSUN_DEV_PORTS 打开，要在那里关闭。"
            : "你的其他设备能看到智能体启动的服务，读取它的首页，也能停止它。只包括监听 127.0.0.1 或 ::1 的服务。",
        control: (
          <Toggle label="在线程里列出开发服务" checked={enabled} disabled={disabled || Boolean(locked) || (unreachable && !enabled)}
            onChange={() => change(() => source.setDevelopmentPorts!(machine.id, !enabled))} />
        ),
      }]}
    />
  );
}

function TerminalsSetting({ source, machine, phone }: { source: BosunDataSource; machine: Machine; phone: boolean }) {
  const { disabled, change, note } = useChange(machine);
  const { mode, localOverride } = machine.terminalPolicy!;
  const allowed = mode === "account";
  return (
    <Section
      title="终端"
      phone={phone}
      note={note}
      testId="machine-terminals"
      rows={[{
        key: "terminals",
        label: "允许从客户端打开终端",
        detail: <>
          开启后，同一账号的客户端可以自动在这台机器所有已登记的项目里打开终端。
          {localOverride && <> 这台机器本机已设为{localOverride === "account" ? "允许" : "禁用"}，优先于这里的设置。</>}
        </>,
        control: (
          <Toggle label="允许从客户端打开终端" checked={allowed} disabled={disabled}
            onChange={() => change(() => source.setTerminalsAllowed!(machine.id, !allowed))} />
        ),
      }]}
    />
  );
}

/** What a machine allows other devices: tasks from other machines, the servers of its threads, and terminals. */
export function MachinePermissions({ source, machine, phone = false }: { source: BosunDataSource; machine: Machine; phone?: boolean }) {
  return (
    <>
      {machine.taskPolicy && source.setTaskPolicy && <TaskPermissions source={source} machine={machine} phone={phone} />}
      {machine.developmentPorts && source.setDevelopmentPorts && <DevelopmentServersSetting source={source} machine={machine} phone={phone} />}
      {machine.terminalPolicy && source.setTerminalsAllowed && <TerminalsSetting source={source} machine={machine} phone={phone} />}
    </>
  );
}
