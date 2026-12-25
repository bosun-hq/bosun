import React, { useState } from "react";
import {
  compactNumber, runtimeMeta, updateAgo, VISIBLE_RUNTIMES, visibleMachineRuntimes,
  type BosunDataSource, type Machine, type MachineTools, type RuntimeId, type UsageChartStyle,
} from "@bosun/client-core";
import { ChoiceSelect } from "../components/FormControls.tsx";
import { Icon } from "../components/Icon.tsx";
import { Button, ErrorLine, Field, Modal, Toggle } from "../components/kit.tsx";
import { RuntimeLogo, RuntimeTile } from "../components/RuntimeLogo.tsx";
import { DesktopSegGroup } from "../screens/UsageTab.tsx";
import { usePreferences } from "../state/preferences.tsx";
import { Group } from "./phone-kit.tsx";
import { MachineTabs, reachable, Row, Section, useNow } from "./parts.tsx";
import "../styles/settings.css";

const CHART_STYLES: readonly { id: UsageChartStyle; label: string }[] = [
  { id: "swimlanes", label: "多 Agent 泳道" }, { id: "stacked", label: "交互堆叠细柱" }, { id: "cumulative_matrix", label: "累计与矩阵" },
];
type Report = NonNullable<Machine["usageSources"]>[number];

/** 用量与来源: which agents' usage may be read, where else figures come from, and how the charts look. */
export function UsageSourcesPage({ source, machineId, onSelectMachine }: {
  source: BosunDataSource; machineId: string | undefined; onSelectMachine: (id: string) => void;
}) {
  const { usageChartStyle, setUsageChartStyle } = usePreferences();
  const tools = source.machineTools;
  const all = source.machines();
  const machines = all.filter(machine => machine.usageSources || visibleMachineRuntimes(machine).length > 0);
  const current = machines.find(machine => machine.id === machineId) ?? machines[0];
  const importing = tools ? all.filter(machine => machine.usageImport && machine.usageConsent?.allowedRuntimes.length) : [];
  return (
    <div data-testid="settings-usage-sources-page" className="bosun-settings-body">
      {tools && <UsageAccess machines={all} tools={tools} />}
      <Section title="显示偏好">
        <Row label="用量图表样式" last>
          <DesktopSegGroup label="用量图表样式" testId="chart-style-segments" value={usageChartStyle} options={CHART_STYLES} onChange={setUsageChartStyle} />
        </Row>
      </Section>
      {importing.length > 0 && (
        <Section title="历史用量">
          {importing.map((machine, index) => <HistoryImport key={machine.id} machine={machine} tools={tools!} last={index === importing.length - 1} />)}
        </Section>
      )}
      {current ? <>
        <MachineTabs id="usage-source-machine" machines={machines} value={current.id} onChange={onSelectMachine} />
        {tools && current.usageSources && <CustomSources key={current.id} machine={current} tools={tools} />}
        {visibleMachineRuntimes(current).length > 0 && (
          <Section title="运行时来源">
            {visibleMachineRuntimes(current).map(({ id }) => (
              <div key={id} className="set-source">
                <RuntimeTile runtime={id} size={24} />
                <b>{runtimeMeta(id).label}</b>
                <span>{current.name}</span>
              </div>
            ))}
          </Section>
        )}
      </> : <p className="set-empty">连接支持用量上报的机器后，可在这里管理来源。</p>}
    </div>
  );
}

/** The agents that some machine has, or all of them while none is known. */
export function usageAgents(machines: readonly Machine[]): RuntimeId[] {
  const found = new Set(machines.flatMap(machine => machine.runtimes.filter(rt => !machine.disabledRuntimes?.includes(rt.id)).map(rt => rt.id)));
  const listed = VISIBLE_RUNTIMES.filter(({ id }) => found.size === 0 || found.has(id));
  return listed.map(({ id }) => id);
}

/** One switch per agent, for every machine of the account. */
export function useUsageAccess(machines: readonly Machine[], tools: MachineTools) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const asked = machines.filter(machine => machine.usageConsent);
  const allows = (machine: Machine, id: RuntimeId) => machine.usageConsent!.decided && machine.usageConsent!.allowedRuntimes.includes(id);
  const allowed = (id: RuntimeId) => asked.some(machine => allows(machine, id));
  const set = async (id: RuntimeId, on: boolean) => {
    const targets = asked.filter(machine => allows(machine, id) !== on);
    const online = targets.filter(reachable);
    setSaving(true);
    setError(undefined);
    const results = await Promise.allSettled(online.map(machine => {
      const others = (machine.usageConsent!.allowedRuntimes as RuntimeId[]).filter(entry => entry !== id);
      return tools.setUsageConsent(machine.id, on ? [...others, id] : others);
    }));
    setSaving(false);
    const missed = targets.filter(machine => !reachable(machine)).map(machine => machine.name);
    if (results.some(result => result.status === "rejected")) setError("未能保存权限设置，请重试。");
    else if (missed.length > 0) setError(`${missed.join("、")} 离线，没有改动。等它上线后再改一次。`);
  };
  return { saving, error, allowed, set, available: asked.length > 0 };
}

export const USAGE_ACCESS_TEXT = "允许 Bosun 从本机全局读取所选 Agent 的会话历史与登录信息，用于统计费用、token 与额度。关闭后立即停止读取并隐藏对应数据。";

/** The same switches on a phone's own page. */
export function PhoneUsageAccess({ machines, tools }: { machines: readonly Machine[]; tools: MachineTools }) {
  const access = useUsageAccess(machines, tools);
  return <>
    <Group label="Agent 用量访问权限" note={access.available ? USAGE_ACCESS_TEXT : "连接上报用量权限的机器后，可在这里修改。"}>
      {usageAgents(machines).map(id => (
        <div key={id} className="settings-row settings-row--icon">
          <RuntimeLogo runtime={id} size={24} />
          <span className="settings-runtime"><b>{runtimeMeta(id).label}</b><span>会话历史与登录信息</span></span>
          <Toggle testId={`settings-usage-consent-toggle:${id}`} label={runtimeMeta(id).label} checked={access.allowed(id)}
            disabled={access.saving || !access.available} onChange={on => void access.set(id, on)} />
        </div>
      ))}
    </Group>
    {access.error && <ErrorLine testId="settings-usage-consent-error">{access.error}</ErrorLine>}
  </>;
}

function UsageAccess({ machines, tools }: { machines: readonly Machine[]; tools: MachineTools }) {
  const access = useUsageAccess(machines, tools);
  return (
    <Section title="Agent 用量访问权限">
      <div data-testid="settings-usage-consent">
        <p className="set-note">{USAGE_ACCESS_TEXT}</p>
        {usageAgents(machines).map(id => (
          <div key={id} className="set-agent" data-testid={`settings-usage-consent-row:${id}`}>
            <RuntimeTile runtime={id} size={28} />
            <div><b>{runtimeMeta(id).label}</b><span>会话历史与登录信息</span></div>
            <Toggle testId={`settings-usage-consent-toggle:${id}`} label={runtimeMeta(id).label} checked={access.allowed(id)}
              disabled={access.saving || !access.available} onChange={on => void access.set(id, on)} />
          </div>
        ))}
        {!access.available && <p className="set-note">连接上报用量权限的机器后，可在这里修改。</p>}
        {access.error && <ErrorLine testId="settings-usage-consent-error">{access.error}</ErrorLine>}
      </div>
    </Section>
  );
}

function HistoryImport({ machine, tools, last }: { machine: Machine; tools: MachineTools; last: boolean }) {
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const running = machine.usageImport === "running";
  const start = async () => {
    setSending(true);
    setFailed(false);
    await tools.importUsageHistory(machine.id).catch(() => setFailed(true));
    setSending(false);
  };
  const detail = !reachable(machine) ? "等待这台机器上线后可导入。"
    : running ? "正在后台导入历史用量，可以离开此页。"
    : failed || machine.usageImport === "failed" ? "历史用量导入失败，可重试。"
    : machine.usageImport === "complete" ? "上次导入已完成。再次导入可更新历史统计。"
    : "读取所选机器上已启用 Agent 的本地历史用量。";
  return (
    <Row label={machine.name} detail={detail} last={last}>
      <Button testId={`usage-import-start:${machine.id}`} label="导入历史用量" busyLabel="导入中…" busy={sending || running} compact
        disabled={!reachable(machine)} onClick={() => void start()} />
    </Row>
  );
}

const FIGURES: Readonly<Record<string, string>> = { balance: "余额", used: "已用", limit: "上限", tokens: "Tokens", reset: "重置" };

function reading(report: Report, now: number): string {
  const money = report.values.balance !== undefined;
  const parts = Object.entries(report.values).map(([name, value]) => {
    const shown = name === "reset" ? new Date(value < 1e12 ? value * 1000 : value).toLocaleString()
      : money && name !== "tokens" ? `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : compactNumber(value);
    return `${FIGURES[name] ?? name} ${shown}`;
  });
  if (report.at) parts.push(`${updateAgo(report.at, now)}刷新`);
  return parts.join(" · ") || "等待用量数据";
}

function CustomSources({ machine, tools }: { machine: Machine; tools: MachineTools }) {
  const [adding, setAdding] = useState(false);
  const now = useNow();
  const reports = machine.usageSources ?? [];
  return (
    <Section title="自定义来源" action={(
      <Button testId="usage-source-add" label="添加来源" compact disabled={!reachable(machine) || reports.length >= 16} onClick={() => setAdding(true)} />
    )}>
      {reports.length === 0 && <p className="set-note">还没有添加用量来源。</p>}
      {reports.map(report => <SourceRow key={report.id} machine={machine} tools={tools} report={report} now={now} />)}
      {adding && <AddSource machine={machine} tools={tools} onClose={() => setAdding(false)} />}
    </Section>
  );
}

function SourceRow({ machine, tools, report, now }: { machine: Machine; tools: MachineTools; report: Report; now: number }) {
  const [busy, setBusy] = useState<"refresh" | "remove">();
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (action: "refresh" | "remove") => {
    setBusy(action);
    setError(undefined);
    try {
      await (action === "refresh" ? tools.refreshUsageSource(machine.id, report.id) : tools.removeUsageSource(machine.id, report.id));
      setRemoving(false);
    } catch { setError(action === "refresh" ? "刷新失败，请重试。" : "移除失败，请重试。"); }
    finally { setBusy(undefined); }
  };
  const off = !reachable(machine) || busy !== undefined;
  return (
    <div className="set-source" data-testid={`usage-source:${report.id}`}>
      <div className="set-source__text">
        <b>{report.host}<em>{report.runtime === "all" ? "所有运行时" : runtimeMeta(report.runtime as RuntimeId).label}</em></b>
        <span>{reading(report, now)}</span>
        {!removing && (error || report.error) && <ErrorLine>{error || report.error}</ErrorLine>}
      </div>
      {machine.managesUsageSources && <>
        <Button testId={`usage-source-refresh:${report.id}`} label="刷新" variant="tertiary" compact busy={busy === "refresh"} disabled={off} onClick={() => void run("refresh")} />
        <Button testId={`usage-source-remove:${report.id}`} label="移除" variant="tertiary" compact disabled={off} onClick={() => { setError(undefined); setRemoving(true); }} />
      </>}
      {removing && (
        <Modal id="usage-source-remove-dialog" title="移除用量来源？" onClose={() => setRemoving(false)} busy={busy === "remove"}
          footer={request => <>
            <Button testId="usage-source-remove-cancel" label="取消" variant="tertiary" disabled={busy === "remove"} onClick={request} />
            <Button testId="usage-source-remove-confirm" label="移除" busyLabel="正在移除…" variant="danger" busy={busy === "remove"} disabled={off} onClick={() => void run("remove")} />
          </>}>
          <p>{`将从 ${machine.name} 移除 ${report.host} 及已保存的密钥。`}</p>
          {error && <ErrorLine>{error}</ErrorLine>}
        </Modal>
      )}
    </div>
  );
}

type Kind = "relay" | "http";
type Mapping = Readonly<Record<string, string>>;
const DEFAULT_FIELDS: Readonly<Record<Kind, Mapping>> = { relay: { balance: "balance" }, http: { used: "used", limit: "limit" } };
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

/** Undefined for an address that would send the key in the clear, or that carries one itself. */
function sourceUrl(text: string): string | undefined {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  const safe = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.includes(url.hostname));
  return safe && !url.username && !url.password && !url.hash ? url.href : undefined;
}

function AddSource({ machine, tools, onClose }: { machine: Machine; tools: MachineTools; onClose: () => void }) {
  const [kind, setKind] = useState<Kind>("relay");
  const [url, setUrl] = useState("");
  const [header, setHeader] = useState("Authorization");
  const [key, setKey] = useState("");
  const [runtime, setRuntime] = useState("all");
  const [fields, setFields] = useState(DEFAULT_FIELDS);
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const mapping = Object.entries(fields[kind]).map(([name, path]) => [name, path.trim()]).filter(([, path]) => path);
  const ready = reachable(machine) && url.trim() !== "" && mapping.length > 0;
  const save = async () => {
    if (!ready || busy) return;
    const address = sourceUrl(url.trim());
    setFailed(!address);
    if (!address) return;
    setBusy(true);
    const name = header.trim() || "Authorization";
    const bearer = kind === "relay" && name.toLowerCase() === "authorization" && key !== "" && !key.includes(" ");
    try {
      await tools.addUsageSource(machine.id, { url: address, header: name, key: bearer ? `Bearer ${key}` : key, runtime, fields: Object.fromEntries(mapping) });
      onClose();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  const field = { disabled: busy, onSubmit: () => void save() };
  return (
    <Modal id="usage-source-dialog" title="添加用量来源" onClose={onClose} busy={busy} discardTitle="放弃添加用量来源？"
      dirty={key !== "" || url !== "" || header !== "Authorization" || fields !== DEFAULT_FIELDS}
      footer={request => <>
        <Button testId="usage-source-cancel" label="取消" variant="tertiary" disabled={busy} onClick={request} />
        <Button testId="usage-source-save" label="保存来源" busyLabel="正在保存…" variant="primary" busy={busy} disabled={!ready} onClick={() => void save()} />
      </>}>
      <DesktopSegGroup label="来源类型" testId="usage-source-kind" value={kind} onChange={next => { setKind(next); setFailed(false); }}
        options={[{ id: "relay", label: "中转站", disabled: busy }, { id: "http", label: "HTTP JSON", disabled: busy }]} />
      <Field {...field} id="usage-source-url" label="接口地址" type="url" placeholder="https://example.com/api/usage" value={url} onChange={setUrl} autoFocus />
      <div className="kit-field">
        <span>关联运行时</span>
        <ChoiceSelect ariaLabel="关联运行时" testId="usage-source-runtime" fullWidth value={runtime} onChange={setRuntime} disabled={busy}
          options={[{ value: "all", label: "所有运行时" }, ...visibleMachineRuntimes(machine).map(({ id }) => ({ value: id as string, label: runtimeMeta(id).label }))]} />
      </div>
      <Field {...field} id="usage-source-key" label="API Key（可选）" masked placeholder={kind === "relay" ? "自动添加 Bearer 前缀" : "请求头的完整值"} value={key} onChange={setKey} />
      <button type="button" className="set-fold" data-testid="usage-source-advanced" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
        <Icon name={advanced ? "chevron-down" : "chevron-right"} size={14} />高级字段映射（可选）
      </button>
      {advanced && <>
        <Field {...field} id="usage-source-header" label="请求头名称" value={header} onChange={setHeader} />
        {Object.entries(FIGURES).map(([name, label]) => (
          <Field {...field} key={name} id={`usage-source-field:${name}`} label={`${label}字段路径`} placeholder={`如 data.${name}`} value={fields[kind][name] ?? ""}
            onChange={path => setFields({ ...fields, [kind]: { ...fields[kind], [name]: path } })} />
        ))}
      </>}
      {failed && <ErrorLine testId="usage-source-error">未能保存，请检查 HTTPS 地址、字段映射和机器连接。</ErrorLine>}
    </Modal>
  );
}
