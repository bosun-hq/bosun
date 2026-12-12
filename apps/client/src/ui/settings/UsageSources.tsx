import { signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type { Machine } from "../../data/types";
import { runtimeNames } from "../../data/runtime-registry";
import type { Store } from "../../store";
import { Button } from "../kit";
import { SecretField } from "../enrollment/parts";
import { Choice, Section } from "./parts";
import type { UsageSourceReport } from "@bosun/protocol";

const labels: Record<string,string> = { used: "已用", limit: "上限", reset: "重置", tokens: "Tokens", balance: "余额" };

export function UsageReading(props: { report: UsageSourceReport }) {
  return <View class="gap-1">
    <Text class="text-sm text-title">{props.report.host} · {props.report.runtime === "all" ? "所有运行时" : props.report.runtime}</Text>
    <Text class="text-xs text-description">{Object.entries(props.report.values).map(([k,v]) => labels[k] + " " + (k === "reset" ? new Date(v < 1e12 ? v * 1000 : v).toLocaleString() : v)).join(" · ") || "等待用量数据"}</Text>
    <If when={props.report.error}><Text class="text-xs text-danger">{props.report.error}</Text></If>
  </View>;
}

export function UsageSources(props: { machine: Machine; store: Store }) {
  const editing = signal<"relay" | "http" | null>(null);
  const url = signal(""), endpoint = signal(""), header = signal("Authorization"), key = signal(""), runtime = signal("all");
  const fields = signal<Record<string,string>>({});
  const busy = signal(false), error = signal("");
  const start = (kind: "relay" | "http") => {
    key.set(""); url.set(""); endpoint.set(""); header.set("Authorization"); runtime.set("all"); error.set("");
    fields.set(kind === "relay" ? { balance: "balance" } : { used: "used", limit: "limit" }); editing.set(kind);
  };
  const save = async () => {
    if (busy()) return;
    busy.set(true); error.set("");
    try {
      const base = new URL(url());
      const target = editing() === "relay" ? new URL(endpoint(), base) : base;
      if (target.origin !== base.origin || editing() === "relay" && !endpoint().trim()) throw new Error();
      await props.store.source.commandActions!.addUsageSource!(props.machine.id, { url: target.href, header: header(), key: editing() === "relay" && header().toLowerCase() === "authorization" && key() && !key().includes(" ") ? `Bearer ${key()}` : key(),
        runtime: runtime(), fields: Object.fromEntries(Object.entries(fields()).filter(([,v]) => v.trim())) });
      key.set(""); editing.set(null);
    } catch { error.set("未能保存，请检查地址、字段映射和机器连接。"); }
    finally { busy.set(false); }
  };
  return <Section title="用量数据提供方">
    <If when={props.machine.machineSettings?.usageSources?.length} else={<Text class="text-sm text-description">未配置用量来源。</Text>}>
      <Each of={props.machine.machineSettings?.usageSources ?? []}>{r => <UsageReading report={r()} />}</Each>
    </If>
    <If when={!editing()} else={<View class="gap-2 py-2">
      <Input testID="usage-source-url" accessibilityLabel="地址" placeholder={editing() === "relay" ? "中转站基础地址" : "HTTPS JSON 地址"} value={url()} onChange={({value}) => url.set(value)} />
      <If when={editing() === "relay"}><Input accessibilityLabel="用量接口路径" placeholder="用量或余额接口路径" value={endpoint()} onChange={({value}) => endpoint.set(value)} /></If>
      <Choice id="usage-source-runtime" label="关联运行时" value={runtime()} onChange={v => runtime.set(v)}
        options={[{value:"all",label:"所有运行时"}, ...(props.machine.runtimes ?? []).map(rt => ({value:rt.id,label:runtimeNames[rt.id]}))]} />
      <Input accessibilityLabel="请求头名称" value={header()} onChange={({value}) => header.set(value)} />
      <SecretField id="usage-source-key" label="请求头的值（可选）" masked value={key()} set={v => key.set(v)} disabled={busy()} submit={() => void save()} />
      <Each of={Object.entries(labels)}>{pair => <Input accessibilityLabel={pair()[1] + "字段路径"} placeholder={pair()[1] + "字段路径，如 data." + pair()[0]}
        value={fields()[pair()[0]] ?? ""} onChange={({value}) => fields.set({...fields(), [pair()[0]]: value})} />}</Each>
      <Text class="text-xs text-danger">{error()}</Text>
      <Button label="保存来源" disabled={busy()} onPress={() => void save()} />
      <Button label="取消" disabled={busy()} onPress={() => { key.set(""); editing.set(null); }} />
    </View>}>
      <View class="flex-row gap-2 py-2">
        <Button label="添加中转站" disabled={!props.machine.online} onPress={() => start("relay")} />
        <Button label="添加 HTTP 来源" disabled={!props.machine.online} onPress={() => start("http")} />
      </View>
    </If>
  </Section>;
}
