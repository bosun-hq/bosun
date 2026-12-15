import { cleanup, signal, Text, View } from "nsh";
import type { UsageSourceReport } from "@bosun/protocol";
import type { Machine } from "../../data/types";
import { runtimeById, runtimeNames } from "../../data/runtime-registry";
import { updateAgo } from "../../data/runtime-updates";
import { sourceBalance } from "../../data/usageModel";
import { chartStyle } from "../../data/chatSettings";
import { USAGE_CONSENT_COPY } from "../../data/usage-consent";
import { usageChartStyles } from "../../data/usageChartStyle";
import { visibleRuntimes } from "../../models";
import type { Store } from "../../store";
import { compactNumber } from "../charts/fish/scale";
import { SecretField } from "../enrollment/parts";
import { Button, Icon, ink, RuntimeTile } from "../kit";
import { holdModal } from "../modalGuard";
import { canImportHistory, HistoryImport } from "../usage/HistoryImport";
import { Modal } from "./AccountPage";
import { Choice, MachineTabs, Section, Segments, SettingRow, Toggle, Unavailable } from "./parts";

type Context = { machine: Machine; store: Store };
type Kind = "relay" | "http";
const labels: Record<string, string> = { balance: "余额", used: "已用", limit: "上限", tokens: "Tokens", reset: "重置" };
const defaults: Record<Kind, Record<string, string>> = { relay: { balance: "balance" }, http: { used: "used", limit: "limit" } };
const reachable = (machine: Machine) => machine.online && !machine.presenceUnknown;

function reading(report: UsageSourceReport, now: number) {
  const parts = Object.entries(report.values).map(([name, value]) => {
    const display = name === "reset" ? new Date(value < 1e12 ? value * 1000 : value).toLocaleString()
      : report.values.balance !== undefined && ["balance", "used", "limit"].includes(name)
        ? sourceBalance(value) : compactNumber(value);
    return `${labels[name] ?? name} ${display}`;
  });
  if (report.at) parts.push(`${updateAgo(report.at, now)}刷新`);
  return parts.join(" · ") || "等待用量数据";
}

function AddSource(props: Context & { close: () => void }) {
  const machineId = props.machine.id;
  const kind = signal<Kind>("relay");
  const url = signal(""), header = signal("Authorization"), key = signal(""), runtime = signal("all");
  const fields = signal(defaults);
  const advanced = signal(false), busy = signal(false), error = signal("");
  const options = () => [{ value: "all", label: "所有运行时" },
    ...visibleRuntimes(props.machine).map(rt => ({ value: rt.id, label: runtimeNames[rt.id] }))];
  const dirty = () => !!(key() || url() || header() !== "Authorization" || fields() !== defaults);
  const valid = () => machineId === props.machine.id && reachable(props.machine) && !!props.machine.machineSettings?.usageSources &&
    options().some(option => option.value === runtime()) && !!url().trim() && Object.values(fields()[kind()]).some(v => v.trim());
  cleanup(holdModal());
  cleanup(() => { key.set(""); url.set(""); });
  const save = async () => {
    const add = props.store.source.commandActions?.addUsageSource;
    if (!add || busy() || !valid()) return;
    error.set("");
    busy.set(true);
    try {
      const target = new URL(url().trim());
      if (!(target.protocol === "https:" || (target.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname))) ||
          target.username || target.password || target.hash) throw new Error();
      const name = header().trim() || "Authorization";
      const bearer = kind() === "relay" && name.toLowerCase() === "authorization" && key() && !key().includes(" ");
      const mapping = Object.entries(fields()[kind()]).filter(([, path]) => path.trim()).map(([id, path]) => [id, path.trim()]);
      await add(machineId, { url: target.href, header: name, key: bearer ? `Bearer ${key()}` : key(),
        runtime: runtime(), fields: Object.fromEntries(mapping) });
      key.set("");
      props.close();
      void props.store.reloadMachines().catch(() => {});
    } catch {
      error.set("未能保存，请检查 HTTPS 地址、字段映射和机器连接。");
    } finally { busy.set(false); }
  };
  return <Modal id="usage-source-dialog" title="添加用量来源" close={props.close} width={440} height={advanced() ? 840 : 504}
    dirty={dirty} dismissable={!busy()} discardTitle="放弃添加用量来源？"
    footer={request => (
      <View class="flex-row items-center justify-end gap-2">
        <Button testID="usage-source-cancel" label="取消" variant="tertiary" disabled={busy()} onPress={request} />
        <Button testID="usage-source-save" label="保存来源" variant="primary" disabled={busy() || !valid()} onPress={() => void save()} />
      </View>
    )}>
    <Segments id="usage-source-kind" label="来源类型" value={kind()} disabled={busy()}
      options={[{ value: "relay", label: "中转站" }, { value: "http", label: "HTTP JSON" }]}
      onChange={value => { kind.set(value); error.set(""); }} />
    <SecretField id="usage-source-url" label="接口地址" placeholder="https://example.com/api/usage" masked={false}
      value={url()} set={url.set} disabled={busy()} submit={() => void save()} />
    <View class="gap-1.5">
      <Text class="text-xs font-medium text-subtitle">关联运行时</Text>
      <Choice fullWidth id="usage-source-runtime" label="关联运行时" value={runtime()} options={options()} disabled={busy()}
        empty="请重新选择" onChange={runtime.set} />
    </View>
    <SecretField id="usage-source-key" label="API Key（可选）" placeholder={kind() === "relay" ? "自动添加 Bearer 前缀" : "请求头的完整值"}
      masked value={key()} set={key.set} disabled={busy()} submit={() => void save()} />
    <View testID="usage-source-advanced" role="button" accessibilityLabel="高级字段映射（可选）"
      class="h-8 flex-row items-center gap-1.5 rounded-lg hover:bg-fill-weak focus-visible:ring-2 focus-visible:ring-ring"
      onPress={() => advanced.update(v => !v)}>
      <Icon name={advanced() ? "chevronDown" : "chevronRight"} size={14} color={ink.description} />
      <Text class="text-[13px] font-medium text-subtitle">高级字段映射（可选）</Text>
    </View>
    <If when={advanced()}>
      <SecretField id="usage-source-header" label="请求头名称" value={header()} masked={false} set={header.set} disabled={busy()} submit={() => void save()} />
      <Each of={Object.keys(labels)}>{name =>
        <SecretField id={`usage-source-field:${name()}`} label={`${labels[name()]}字段路径`} placeholder={`如 data.${name()}`} masked={false}
          value={fields()[kind()][name()] ?? ""} disabled={busy()} submit={() => void save()}
          set={value => fields.update(current => ({ ...current, [kind()]: { ...current[kind()], [name()]: value } }))} />
      }</Each>
    </If>
    <If when={error()}><Text testID="usage-source-error" class="text-xs text-danger">{error()}</Text></If>
  </Modal>;
}

function SourceRow(props: Context & { report: UsageSourceReport; now: number }) {
  const { id, host } = props.report;
  const machine = props.machine.id;
  const commands = props.store.source.commandActions;
  const supported = () => props.machine.machineSettings?.usageSourceActions === true;
  const remove = signal(false), busy = signal(false), error = signal("");
  const enabled = () => !busy() && supported() && reachable(props.machine) && machine === props.machine.id &&
    props.machine.machineSettings?.usageSources?.some(row => row.id === id && row.host === host);
  const run = async (action: "refresh" | "remove") => {
    const send = action === "remove" ? commands?.removeUsageSource : commands?.refreshUsageSource;
    if (!send || !enabled() || (action === "remove" && !remove())) return;
    busy.set(true);
    error.set("");
    try {
      await send(machine, id);
      remove.set(false);
      await props.store.reloadMachines().catch(() => {});
    } catch { error.set(action === "remove" ? "移除失败，请重试。" : "刷新失败，请重试。"); }
    finally { busy.set(false); }
  };
  return <View testID={`usage-source:${id}`} class="flex-row flex-wrap items-center gap-2 border-b border-hairline py-[15px]">
    <View class="min-w-[170px] flex-1 gap-1">
      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="min-w-0 shrink truncate text-sm font-medium text-title">{props.report.host}</Text>
        <Text class="rounded-md bg-fill-weak px-1.5 py-0.5 text-[11.5px] text-description">
          {props.report.runtime === "all" ? "所有运行时" : runtimeById(props.report.runtime)?.label ?? "未知运行时"}
        </Text>
      </View>
      <Text class="text-[12.5px] tabular-nums leading-[18px] text-description">{reading(props.report, props.now)}</Text>
      <If when={props.report.error || error()}><Text class="text-[12.5px] text-danger">{error() || props.report.error}</Text></If>
    </View>
    <If when={supported()}>
      <View class="flex-row items-center gap-1">
        <If when={commands?.refreshUsageSource}>
          <Button testID={`usage-source-refresh:${id}`} label="刷新" variant="tertiary" compact disabled={!enabled()}
            onPress={() => void run("refresh")} />
        </If>
        <If when={commands?.removeUsageSource}>
          <Button testID={`usage-source-remove:${id}`} label="移除" variant="tertiary" compact disabled={!enabled()}
            onPress={() => { error.set(""); remove.set(true); }} />
        </If>
      </View>
    </If>
    <If when={remove()}>
      <Modal id="usage-source-remove-dialog" title="移除用量来源？" close={() => remove.set(false)} dismissable={!busy()}
        footer={request => (
          <View class="flex-row justify-end gap-2">
            <Button testID="usage-source-remove-cancel" label="取消" variant="tertiary" disabled={busy()} onPress={request} />
            <Button testID="usage-source-remove-confirm" label="移除" variant="danger" disabled={!enabled()} onPress={() => void run("remove")} />
          </View>
        )}>
        <Text class="text-sm leading-5 text-subtitle">{`将从 ${props.machine.name} 移除 ${host} 及已保存的密钥。`}</Text>
        <If when={error()}><Text class="text-sm text-danger">{error()}</Text></If>
      </Modal>
    </If>
  </View>;
}

/** Shared with the machine screen on phones. Only signed inventories expose the source manager. */
export function UsageSources(props: Context) {
  const adding = signal<string | null>(null);
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 60_000);
  cleanup(() => clearInterval(timer));
  const reports = () => props.machine.machineSettings?.usageSources ?? [];
  return <Section title="自定义来源" action={
    <If when={props.machine.machineSettings?.usageSources && props.store.source.commandActions?.addUsageSource}>
      <Button testID="usage-source-add" label="添加来源" compact disabled={!reachable(props.machine) || reports().length >= 16}
        onPress={() => adding.set(props.machine.id)} />
    </If>
  }>
    <If when={!reports().length}><Unavailable>还没有添加用量来源。</Unavailable></If>
    <Each of={reports()} key={row => `${props.machine.id}:${row.id}`}>{report =>
      <SourceRow machine={props.machine} store={props.store} report={report()} now={now()} />
    }</Each>
    <If when={adding() === props.machine.id}>
      <AddSource machine={props.machine} store={props.store} close={() => adding.set(null)} />
    </If>
  </Section>;
}

export function UsageSourcesPage(props: { store: Store; machine: string; selectMachine: (id: string) => void }) {
  const { state, actions } = props.store.preferences;
  const scope = actions?.hasAccount ? "account" : "device";
  const consent = props.store.usageConsent;
  const machines = () => props.store.machines().filter(m => m.machineSettings?.usageSources || visibleRuntimes(m).length);
  const current = () => machines().find(m => m.id === props.machine) ?? machines()[0];
  const importMachines = () => props.store.machines().filter(machine => canImportHistory(props.store, machine));
  return <View testID="settings-usage-sources-page" class="gap-8">
    <Section title={USAGE_CONSENT_COPY.settingsSectionTitle}>
      <View testID="settings-usage-consent" class="gap-1">
        <Text class="pb-1 text-[12.5px] leading-[18px] text-description">{USAGE_CONSENT_COPY.settingsSectionDescription}</Text>
        <Each of={consent.agents()} key={(agent) => agent.id}>
          {(agent, index) => (
            <View
              testID={`settings-usage-consent-row:${agent().id}`}
              class="min-h-[60px] flex-row items-center gap-3 py-3"
              classList={{ "border-b border-hairline": index() < consent.agents().length - 1 }}
            >
              <RuntimeTile runtime={agent().label} size={28} brand />
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium leading-5 text-title">{agent().label}</Text>
                <Text class="text-[12.5px] leading-[18px] text-description">{agent().subtitle}</Text>
              </View>
              <View class="shrink-0">
                <Toggle
                  id={`settings-usage-consent-toggle:${agent().id}`}
                  label={agent().label}
                  value={consent.isRuntimeAllowed(agent().id)}
                  disabled={consent.saving()}
                  onChange={(checked) => void consent.setRuntimeAllowed(agent().id, checked)}
                />
              </View>
            </View>
          )}
        </Each>
        <If when={consent.error()}>
          {(msg) => <Text testID="settings-usage-consent-error" class="pt-1 text-xs text-danger">{msg()}</Text>}
        </If>
      </View>
    </Section>
    <Section title="显示偏好">
      <SettingRow label="用量图表样式" last>
        <Segments id="usage-chart-style" label="用量图表样式" value={chartStyle(state().value)}
          options={usageChartStyles.map(style => ({ value: style.id, label: style.label }))}
          disabled={!actions || !state().ready[scope] || state().busy[scope]}
          onChange={usageChartStyle => void actions?.setUsageChartStyle(usageChartStyle)} />
      </SettingRow>
      <If when={state().error}><Text class="text-xs text-danger">无法读取或保存图表偏好，请重试。</Text></If>
    </Section>
    <If when={importMachines().length > 0}>
      <Section title="历史用量">
        <Each of={importMachines()} key={machine => machine.id}>
          {(machine, index) => <HistoryImport machine={machine()} store={props.store} last={index() === importMachines().length - 1} />}
        </Each>
      </Section>
    </If>
    <If when={current()} else={<Unavailable>连接支持用量上报的机器后，可在这里管理来源。</Unavailable>}>
      {machine => <>
        <If when={machines().length > 1}>
          <MachineTabs id="usage-source-machine" machines={machines()} value={machine().id} onChange={props.selectMachine} />
        </If>
        <If when={machine().machineSettings?.usageSources}>
          <UsageSources machine={machine()} store={props.store} />
        </If>
        <If when={visibleRuntimes(machine()).length}>
          <Section title="运行时来源">
            <Each of={visibleRuntimes(machine())}>{rt =>
              <View class="flex-row items-center gap-3 border-b border-hairline py-[15px]">
                <RuntimeTile runtime={runtimeNames[rt().id]} size={24} brand />
                <Text class="min-w-0 flex-1 text-sm font-medium text-title">{runtimeNames[rt().id]}</Text>
                <Text class="text-[12.5px] text-description">{machine().name}</Text>
              </View>
            }</Each>
          </Section>
        </If>
      </>}
    </If>
  </View>;
}
