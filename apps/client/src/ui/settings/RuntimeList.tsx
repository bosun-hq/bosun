import { Clipboard, computed, effect, signal, Text, View, windowSize, type JSX } from "nsh";
import { runtimeLimitIsCurrent, runtimeUpdateView, type RuntimeSummary } from "@bosun/identity";
import { runtimeById, type RuntimeId } from "../../data/runtime-registry";
import { runtimeNames, windowLabels } from "../../data/runtime-labels";
import { runtimeRowBlock } from "../../data/native-profiles";
import { signInCommands } from "../../data/sign-in-commands";
import { runtimeUpdateRow, updateAgo } from "../../data/runtime-updates";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";
import { Button, IconButton, RuntimeTile } from "../kit";
import { RuntimeUpdateLines } from "../RuntimeUpdate";
import { SignInTerminal, SignInSteps } from "../SignInSheet";
import { openExternalLink } from "../web-url";
import { measured } from "../measure";
import { resetText } from "./machine-model";
import { Section, Toggle } from "./parts";

type Context = { machine: Machine; store?: Store | undefined; leave?: (() => void) | undefined };
export const installed = (machine: Machine) => machine.installedRuntimes ?? machine.runtimes ?? [];
const disabled = (m: Machine, id: RuntimeId) => !!m.machineSettings?.runtimePreferences?.disabled.includes(id);
const login = (rt: RuntimeSummary) => rt.login === "logged_in" ? "已登录" : rt.login === "logged_out" ? "未登录" : "登录状态未知";
const accounts = (props: Context, rt: RuntimeSummary) => props.store?.limits?.accounts().filter(account =>
  account.runtime === runtimeNames[rt.id] && account.machines.includes(props.machine.id)) ?? [];
const newer = (rt: RuntimeSummary, now: number) => rt.update && runtimeUpdateView(rt.update, rt.id, now).update.status === "newer";
function rank(machine: Machine, runtime: RuntimeSummary) {
  if (disabled(machine, runtime.id)) return 2;
  return runtime.login === "logged_in" ? 0 : 1;
}

function clock() {
  const now = signal(Date.now());
  effect(() => {
    const timer = setInterval(() => now.set(Date.now()), 60000);
    return () => clearInterval(timer);
  });
  return now;
}

export function RuntimeRow(props: Context & { runtime: RuntimeSummary; selected: boolean; open: () => void; now: number }) {
  const rt = () => props.runtime;
  const name = () => runtimeNames[rt().id];
  const off = () => disabled(props.machine, rt().id);
  const status = () => {
    if (off()) return "已停用";
    const known = accounts(props, rt());
    const plan = rt().login === "logged_in" && known.length === 1 ? known[0]?.plan : undefined;
    return [login(rt()), plan].filter(Boolean).join(" · ");
  };
  const busy = signal(false);
  const failed = signal(false);
  const save = async (enabled: boolean) => {
    const prefs = props.machine.machineSettings?.runtimePreferences;
    const send = props.store?.source.commandActions?.setRuntimeEnabled;
    if (!prefs || !send || busy()) return;
    busy.set(true);
    failed.set(false);
    try { await send(props.machine.id, rt().id, enabled, prefs.revision); }
    catch { failed.set(true); }
    finally { busy.set(false); }
  };
  return <View class="rounded-xl px-2" classList={{ "bg-fill": props.selected }}>
    <View class="flex-row items-center gap-2">
      <View role="button" testID={`settings-runtime:${props.machine.id}:${rt().id}`}
        accessibilityState={{selected: props.selected}} accessibilityLabel={`${name()}，${rt().version ?? ""}，${status()}，详情`} onPress={props.open}
        class="min-h-[62px] min-w-0 flex-1 flex-row items-center gap-3 rounded-lg px-1 focus-visible:ring-2 focus-visible:ring-ring" classList={{ "opacity-50": off() }}>
        <RuntimeTile runtime={name()} size={30} brand />
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Text class="text-sm font-medium text-title">{name()}</Text>
            <If when={rt().version}><Text ref={measured(`row:runtime:${rt().id}:version`)} class="min-w-0 shrink truncate font-mono text-xs text-description">{rt().version}</Text></If>
            <If when={newer(rt(), props.now)}><Text class="rounded bg-fill px-1 text-xs text-primary">可更新</Text></If>
          </View>
          <Text ref={measured(`row:runtime:${rt().id}:login`)} class="truncate text-xs text-description">{status()}</Text>
        </View>
      </View>
      <If when={props.machine.machineSettings?.runtimePreferences && props.store?.source.commandActions?.setRuntimeEnabled}>
        <Toggle id={`runtime-enabled:${props.machine.id}:${rt().id}`} label={`启用 ${name()}`} value={!off()}
          disabled={busy() || !props.machine.online} onChange={save} />
      </If>
    </View>
    <If when={failed()}><Text class="text-xs text-danger">未能保存，请重试。</Text></If>
  </View>;
}

export function RuntimeDetail(props: Context & { runtime: RuntimeSummary; usage?: () => void; now?: () => number }) {
  const rt = () => props.runtime;
  const entry = () => runtimeById(rt().id);
  const now = props.now ?? clock();
  const billing = () => {
    const value = Object.entries(props.machine.runtimeBilling ?? {}).find(([id]) => id === rt().id)?.[1];
    return value && typeof value === "object" ? value : undefined;
  };
  const offer = computed(() => newer(rt(), now()) ? runtimeUpdateRow(rt(), now()) : undefined);
  const copiedCommand = signal("");
  const copyUpdate = async () => {
    const command = offer()?.command?.text;
    if (!command) return;
    try { await Clipboard.writeText(command); copiedCommand.set(command); }
    catch { copiedCommand.set(""); }
  };
  const updateSection = () => <Section title="更新">
      <If when={rt().version}><Text class="text-sm text-body">{`当前版本 ${rt().version}`}</Text></If>
      <If when={rt().update?.source && rt().update?.source !== "none"}><Text class="text-xs text-description">{`更新源 · ${rt().update?.source}`}</Text></If>
      <RuntimeUpdateLines id={rt().id} machine={props.machine} store={props.store} leave={props.leave} />
      <If when={entry()?.updates?.docs && rt().update?.hint !== "docs"}><Button label="查看厂商说明" compact variant="tertiary" onPress={() => openExternalLink(entry()!.updates!.docs!)} /></If>
    </Section>;
  const privacy = () => {
    const p = rt().privacy;
    return [[p?.sessionLogUpload, "会话日志上传"], [p?.telemetry, "遥测"]].flatMap(([on, label]) =>
      typeof on === "boolean" ? [String(label) + (on ? "已开启" : "已关闭")] : []).join("，");
  };
  const usage = () => {
    const store = props.store;
    if (!store) return;
    store.limits.usageMachine.set(props.machine.id);
    store.limits.usageRuntime.set(runtimeNames[rt().id]);
    store.limits.usageAccount.set(null);
    if (props.usage) props.usage();
    else { props.leave?.(); store.showUsageLimits(); }
  };
  return <View testID={`runtime-detail:${rt().id}`} class="min-w-0 gap-5 rounded-2xl border border-hairline bg-surface p-4">
    <View class="flex-row flex-wrap items-center gap-2">
      <RuntimeTile runtime={runtimeNames[rt().id]} size={36} brand />
      <Text role="header" class="text-lg font-semibold text-title">{runtimeNames[rt().id]}</Text>
      <Text class="font-mono text-xs text-description">{rt().version}</Text>
      <If when={entry()?.experimental}><Text class="text-xs text-description">实验性</Text></If>
      <If when={offer()?.command}><Button label={copiedCommand() === offer()?.command?.text ? "已复制" : "复制更新命令"} compact variant="secondary" onPress={copyUpdate} /></If>
      <If when={offer()?.docs && !offer()?.command}><Button label="更新说明" compact variant="secondary" onPress={() => openExternalLink(offer()!.docs!)} /></If>
    </View>
    <Section title="状态">
      <Text class="text-sm text-body">{[disabled(props.machine, rt().id) && "已停用", login(rt()), rt().accountCount !== null && `${rt().accountCount} 个账号`].filter(Boolean).join(" · ")}</Text>
      <If when={billing()}><Text class="text-xs text-description">{billing()?.mode === "api_key" ? "凭据设置 · API 密钥" : "凭据设置 · 订阅"}</Text></If>
      <Each of={accounts(props, rt())}>{account => <Text class="text-xs text-description">{[account().label, account().plan].filter(Boolean).join(" · ")}</Text>}</Each>
      <If when={rt().healthy !== undefined}><Text class="text-xs text-description">{rt().healthy ? "可用" : "不可用"}</Text></If>
      <If when={runtimeRowBlock(rt().id, rt(), props.machine.name)}>{reason => <Text class="text-xs text-warning-fg">{reason()}</Text>}</If>
      <Each of={rt().limits.filter(item => item.remaining !== null && runtimeLimitIsCurrent(item, now()))}>{item =>
        <View class="gap-1.5 pt-2">
          <Text class="text-xs text-description">{`${windowLabels[item().window]} · 剩余 ${Math.round(item().remaining! * 100)}%${item().resetAt ? "，" + resetText(item().resetAt!, now()) : ""}`}</Text>
          <View ref={measured(`desk:settings-rt-track:${rt().id}:${item().window}`)} class="h-1 overflow-hidden rounded-full bg-fill">
            <View ref={measured(`desk:settings-rt-fill:${rt().id}:${item().window}`)} class="h-1 rounded-full bg-primary"
              style={{width: `${Math.round(Math.max(0, Math.min(1, item().remaining!)) * 100)}%`}} />
          </View>
        </View>}</Each>
    </Section>
    <If when={signInCommands(rt().id).length}><Section title="登录"><SignInSteps machineName={props.machine.name} runtime={rt().id} touch={!!props.usage} />
      <If when={props.leave && props.store}><SignInTerminal machine={props.machine} store={props.store!} leave={props.leave!} /></If>
    </Section></If>
    <If when={privacy() || entry()?.profile}><Section title="隐私与执行配置">
      <If when={privacy()}><Text class="text-sm text-body">{privacy()}</Text></If>
      <If when={entry()?.profile}>{profile => <Text class="text-sm leading-5 text-description">{profile().summary ?? profile().statement(props.machine.name, rt().relaysQuestions).join("\n")}</Text>}</If>
    </Section></If>
    <If when={rt().version || rt().update || entry()?.updates?.docs}>{updateSection()}</If>
    <If when={props.store}><Section title="用量"><Button label="查看用量" compact variant="secondary" onPress={usage} /></Section></If>
  </View>;
}

export function RuntimeRows(props: Context & { header?: JSX.Element; push?: (id: RuntimeId) => void }) {
  const now = clock();
  const selected = signal<RuntimeId | undefined>(undefined);
  const rows = computed(() => [...installed(props.machine)].sort((a, b) => rank(props.machine, a) - rank(props.machine, b) ||
    (runtimeById(a.id)?.settings.rank ?? 99) - (runtimeById(b.id)?.settings.rank ?? 99)));
  const current = computed(() => rows().find(row => row.id === selected()) ?? rows()[0]);
  const updates = () => rows().filter(row => newer(row, now()));
  const lastCheck = signal<{machine: string; at: number} | undefined>(undefined);
  const checked = () => Math.max(lastCheck()?.machine === props.machine.id ? lastCheck()!.at : 0, ...rows().map(rt => rt.update?.checkedAt ?? 0));
  const all = signal(false);
  const refreshing = signal(false);
  const failed = signal(false);
  const refresh = async () => {
    const check = props.store?.source.commandActions?.refreshRuntimes;
    const id = props.machine.id;
    if (!check || refreshing()) return;
    refreshing.set(true);
    try {
      await check(id);
      lastCheck.set({machine: id, at: Date.now()});
      await props.store?.reloadMachines();
      failed.set(false);
    } catch { failed.set(true); }
    finally { refreshing.set(false); }
  };
  const side = () => !props.push && windowSize().width >= 900;
  return <View class="gap-3">
    <View class="flex-row flex-wrap items-center justify-end gap-2">
      <If when={props.header}><View class="flex-1 items-start">{props.header}</View></If>
      <If when={updates().length}><Button label={all() ? "返回智能体" : "全部更新"} compact variant="secondary" onPress={() => all.set(!all())} /></If>
      <If when={checked()} else={<Text class="text-xs text-description">尚无检查时间</Text>}><Text class="text-xs text-description">{`检查时间：${updateAgo(checked(), now())}`}</Text></If>
      <If when={props.store?.source.commandActions?.refreshRuntimes}><IconButton icon="refresh" label="刷新运行时信息" disabled={refreshing() || !props.machine.online} onPress={refresh} /></If>
      <If when={failed()}><Text class="text-xs text-danger">刷新失败，请重试。</Text></If>
    </View>
    <If when={all() && updates().length}><Section title="可用更新"><Each of={updates()}>{rt => <View class="gap-1 py-2">
      <Text class="text-sm font-medium text-title">{runtimeNames[rt().id]}</Text>
      <RuntimeUpdateLines id={rt().id} machine={props.machine} store={props.store} leave={props.leave} />
    </View>}</Each></Section></If>
    <If when={!all() || !updates().length}><View class="gap-4" classList={{"flex-row": side(), "items-start": side()}}>
      <View class="gap-1 rounded-2xl border border-hairline bg-surface p-1.5" style={side() ? {width: 296} : {}}>
        <Each of={rows()} key={rt => rt.id}>{rt => <RuntimeRow machine={props.machine} store={props.store} runtime={rt()} now={now()} selected={!props.push && current()?.id === rt().id}
          open={() => props.push ? props.push(rt().id) : selected.set(rt().id)} />}</Each>
        <If when={!rows().length}><Text class="p-3 text-sm text-description">未检测到已安装的智能体</Text></If>
      </View>
      <If when={props.push ? undefined : current()}>{rt => <View class="min-w-0" classList={{"flex-1":side()}}>
        <RuntimeDetail machine={props.machine} store={props.store} leave={props.leave} runtime={rt()} now={now} />
      </View>}</If>
    </View></If>
  </View>;
}
