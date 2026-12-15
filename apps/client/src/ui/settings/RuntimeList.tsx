import { batch, computed, effect, signal, Text, View, type JSX } from "nsh";
import { runtimeUpdateView, type RuntimeSummary } from "@bosun/identity";
import { runnableRuntimes, runtimeAuthenticated, visibleRuntimes } from "../../models";
import { extractRuntimeQuotaGroups } from "../../data/quota-view-model";
import { usageHistory } from "../../data/usage-history";
import { isVisibleRuntime, runtimeById, seriesOf, VISIBLE_RUNTIMES, type RuntimeId } from "../../data/runtime-registry";
import { runtimeLoginLabel, runtimeNames, windowLabels } from "../../data/runtime-labels";
import { runtimeRowBlock } from "../../data/native-profiles";
import { signInCommands } from "../../data/sign-in-commands";
import { runtimeUpdateRow, updateAgo } from "../../data/runtime-updates";
import type { Machine } from "../../data/types";
import type { Store } from "../../store";
import { Button, CopyButton, Dot, Icon, ink, RuntimeTile } from "../kit";
import { openRuntimeDocs, RuntimeUpdateLines } from "../RuntimeUpdate";
import { SignInTerminal, SignInSteps } from "../SignInSheet";
import { measured } from "../measure";
import { resetText } from "./machine-model";
import { Section, Toggle } from "./parts";

type Context = { machine: Machine; store?: Store | undefined; leave?: (() => void) | undefined };
export const installed = (machine: Machine) => (machine.installedRuntimes ?? machine.runtimes ?? []).filter(row => isVisibleRuntime(row.id));
const disabled = (m: Machine, id: RuntimeId) => !!m.machineSettings?.runtimePreferences?.disabled.includes(id);
const login = (rt: RuntimeSummary) => runtimeLoginLabel(rt) ?? "登录状态未知";
const accounts = (props: Context, rt: RuntimeSummary) => props.store?.limits?.accounts().filter(account =>
  account.runtime === runtimeNames[rt.id] && account.machines.includes(props.machine.id)) ?? [];
const newer = (rt: RuntimeSummary, now: number) => rt.update && runtimeUpdateView(rt.update, rt.id, now).update.status === "newer";
function rank(machine: Machine, runtime: RuntimeSummary) {
  if (disabled(machine, runtime.id)) return 2;
  return runtimeAuthenticated(runtime) ? 0 : 1;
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
  const ready = () => runnableRuntimes(props.machine).some(row => row.id === rt().id);
  const status = () => {
    if (off()) return "已停用";
    const known = accounts(props, rt());
    const plan = rt().login === "logged_in" && known.length === 1 ? known[0]?.plan : undefined;
    const windows = extractRuntimeQuotaGroups(props.machine, rt(), props.now)
      .flatMap(group => group.windows)
      .filter(w => w.remaining !== null);
    const tightest = windows.reduce<(typeof windows)[number] | undefined>((best, w) =>
      !best || (w.remaining ?? 1) < (best.remaining ?? 1) ? w : best, undefined);
    const quota = tightest ? `${windowLabels[tightest.window]} 剩余 ${tightest.percentText}` : undefined;
    return [login(rt()), plan, quota].filter(Boolean).join(" · ");
  };
  const busy = signal(false);
  const failed = signal(false);
  const save = async (enabled: boolean) => {
    const prefs = props.machine.machineSettings?.runtimePreferences;
    const send = props.store?.source.commandActions?.setRuntimeEnabled;
    if (!prefs || !send || busy() || !props.machine.online || props.machine.presenceUnknown) return;
    busy.set(true);
    failed.set(false);
    try { await send(props.machine.id, rt().id, enabled, prefs.revision); }
    catch { failed.set(true); }
    finally { busy.set(false); }
  };
  return <View class="py-1">
    <View class="flex-row items-center gap-2">
      <View role="button" testID={`settings-runtime:${props.machine.id}:${rt().id}`}
        accessibilityState={{selected: props.selected}} accessibilityLabel={[name(), rt().version, status(), "详情"].filter(Boolean).join("，")} onPress={props.open}
        class="min-h-[62px] min-w-0 flex-1 flex-row items-center gap-3 rounded-lg hover:bg-fill-weak focus-visible:ring-2 focus-visible:ring-ring" classList={{ "opacity-50": off() }}>
        <RuntimeTile runtime={name()} size={32} brand />
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Text class="text-sm font-medium text-title">{name()}</Text>
            <If when={rt().version}><Text ref={measured(`row:runtime:${rt().id}:version`)} class="min-w-0 shrink truncate font-mono text-xs tabular-nums text-description">{rt().version}</Text></If>
            <If when={newer(rt(), props.now)}><Text class="rounded bg-fill px-1 text-xs text-primary">可更新</Text></If>
          </View>
          <View class="flex-row items-center gap-1.5">
            <Dot color={ready() ? "bg-success" : off() ? "bg-fill-strong" : "bg-warning"} />
            <Text ref={measured(`row:runtime:${rt().id}:login`)} class="min-w-0 flex-1 truncate text-[12.5px] tabular-nums text-description">{status()}</Text>
          </View>
        </View>
        <Text class="shrink-0 text-[13px] font-medium text-subtitle">
          {props.selected ? "收起" : !runtimeAuthenticated(rt()) && signInCommands(rt().id).length ? "登录命令" : "详情"}
        </Text>
        <Icon name={props.selected ? "chevronDown" : "chevronRight"} size={14} color={ink.description} />
      </View>
      <If when={props.machine.machineSettings?.runtimePreferences && props.store?.source.commandActions?.setRuntimeEnabled}>
        <Toggle id={`runtime-enabled:${props.machine.id}:${rt().id}`} label={`启用 ${name()}`} value={!off()}
          disabled={busy() || !props.machine.online || props.machine.presenceUnknown} onChange={save} />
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
  const updateSection = () => <Section title="更新">
      <If when={rt().version}><Text class="text-sm text-body">{`当前版本 ${rt().version}`}</Text></If>
      <If when={rt().update?.source && rt().update?.source !== "none"}><Text class="text-xs text-description">{`更新源 · ${rt().update?.source}`}</Text></If>
      <RuntimeUpdateLines id={rt().id} machine={props.machine} store={props.store} leave={props.leave} />
      <If when={entry()?.updates?.docs && rt().update?.hint !== "docs"}><Button label="查看厂商说明" compact variant="tertiary" onPress={() => openRuntimeDocs(entry()!.updates!.docs!)} /></If>
    </Section>;
  const privacy = () => {
    const p = rt().privacy;
    return [[p?.sessionLogUpload, "会话日志上传"], [p?.telemetry, "遥测"]].flatMap(([on, label]) =>
      typeof on === "boolean" ? [String(label) + (on ? "已开启" : "已关闭")] : []).join("，");
  };
  // A key-only or signed-out runtime is absent from the live quota filter.
  // Opening that tab would silently widen the selection to every provider.
  // Re-evaluate on press, even if an hourly bucket expired while details stayed open.
  const usageAllowed = () => !props.store || props.store.usageConsent.isRuntimeAllowed(rt().id);
  const destination = () => {
    const { store, machine } = props;
    if (!store) return null;
    const id = rt().id;
    if (visibleRuntimes(machine).some(row => row.id === id)) return { tab: "limits" } as const;
    if (!usageAllowed() || !machine.usage?.history) return null;
    const filter = { machineId: machine.id, runtime: runtimeNames[id] };
    const now = store.limits.source.now();
    const ranges = [store.limits.usageRange(), "90d", "24h"] as const;
    const range = ranges.find(range => usageHistory([machine], filter, now, range)?.usage.length);
    return range ? { tab: "cost", range } as const : null;
  };
  const usage = () => {
    const store = props.store;
    const target = destination();
    if (!store || !target) return;
    batch(() => {
      store.limits.usageMachine.set(props.machine.id);
      store.limits.usageRuntime.set(runtimeNames[rt().id]);
      store.limits.usageAccount.set(null);
      store.limits.usageTab.set(target.tab);
      if (target.tab === "cost") store.limits.usageRange.set(target.range);
      if (props.usage) props.usage();
      else { props.leave?.(); store.view.set("usage"); }
    });
  };
  return <View testID={`runtime-detail:${rt().id}`} class="mb-3 min-w-0 gap-5 rounded-[12px] bg-fill-weak p-4">
    <View class="flex-row flex-wrap items-center gap-2">
      <RuntimeTile runtime={runtimeNames[rt().id]} size={36} brand />
      <Text role="header" class="text-lg font-semibold text-title">{runtimeNames[rt().id]}</Text>
      <Text class="font-mono text-xs tabular-nums text-description">{rt().version}</Text>
      <If when={entry()?.experimental}><Text class="text-xs text-description">实验性</Text></If>
      <If when={offer()?.command}>{command => <CopyButton label="复制更新命令" compact text={command().text} />}</If>
      <If when={offer()?.docs && !offer()?.command}><Button label="更新说明" compact variant="secondary" onPress={() => openRuntimeDocs(offer()!.docs!)} /></If>
    </View>
    <Section title="状态">
      <Text class="text-sm text-body">{[disabled(props.machine, rt().id) && "已停用", login(rt()), rt().accountCount !== null && `${rt().accountCount} 个账号`].filter(Boolean).join(" · ")}</Text>
      <If when={billing()}><Text class="text-xs text-description">{billing()?.mode === "api_key" ? "凭据设置 · API 密钥" : "凭据设置 · 订阅"}</Text></If>
      <Each of={usageAllowed() ? accounts(props, rt()) : []}>{account => <Text class="text-xs text-description">{[account().label, account().plan].filter(Boolean).join(" · ")}</Text>}</Each>
      <If when={rt().healthy !== undefined}><Text class="text-xs text-description">{rt().healthy ? "可用" : "不可用"}</Text></If>
      <If when={runtimeRowBlock(rt().id, rt(), props.machine.name)}>{reason => <Text class="text-xs text-warning-fg">{reason()}</Text>}</If>
      <Each of={usageAllowed() ? extractRuntimeQuotaGroups(props.machine, rt(), now()) : []} key={group => group.key}>{group =>
        <View class="gap-2 pt-2">
          <If when={group().label}><Text class="text-xs font-medium text-subtitle">{group().label}</Text></If>
          <Each of={group().windows.filter(w => w.remaining !== null || w.limited)} key={w => w.window}>{w =>
            <View class="gap-1.5">
              <Text class="text-xs tabular-nums text-description">
                {`${windowLabels[w().window]} · ${w().limited && w().remaining === null ? "已达上限" : `剩余 ${w().percentText}`}${w().notStarted ? " · 未开始" : w().resetAt ? "，" + resetText(w().resetAt!, now()) : ""}`}
              </Text>
              <If when={w().remaining !== null}>
                <View ref={measured(`desk:settings-rt-track:${rt().id}:${w().window}`)} class="h-1 overflow-hidden rounded-full bg-fill">
                  <View
                    ref={measured(`desk:settings-rt-fill:${rt().id}:${w().window}`)}
                    class={`h-1 rounded-full ${w().limited ? "bg-danger" : w().low ? "bg-warning" : seriesOf(runtimeNames[rt().id])?.dot ?? "bg-primary"}`}
                    style={{ width: `${Math.round(Math.max(0, Math.min(1, w().remaining!)) * 100)}%` }}
                  />
                </View>
              </If>
            </View>
          }</Each>
        </View>
      }</Each>
    </Section>
    <If when={signInCommands(rt().id).length}><Section title="登录"><SignInSteps machineName={props.machine.name} runtime={rt().id} touch={!!props.usage} />
      <If when={props.leave && props.store}><SignInTerminal machine={props.machine} store={props.store!} leave={props.leave!} /></If>
    </Section></If>
    <If when={privacy() || entry()?.profile}><Section title="隐私与执行配置">
      <If when={privacy()}><Text class="text-sm text-body">{privacy()}</Text></If>
      <If when={entry()?.profile}>{profile => <Text class="text-sm leading-5 text-description">{profile().summary ?? profile().statement(props.machine.name, rt().relaysQuestions).join("\n")}</Text>}</If>
    </Section></If>
    <If when={rt().version || rt().update || entry()?.updates?.docs}>{updateSection()}</If>
    <If when={destination()}><Section title="用量"><Button label="查看用量" compact variant="secondary" onPress={usage} /></Section></If>
  </View>;
}

export function RuntimeRows(props: Context & { header?: JSX.Element; push?: (id: RuntimeId) => void }) {
  const now = clock();
  const selected = signal<RuntimeId | undefined>(undefined);
  const rows = computed(() => [...installed(props.machine)].sort((a, b) => rank(props.machine, a) - rank(props.machine, b) ||
    (runtimeById(a.id)?.settings.rank ?? 99) - (runtimeById(b.id)?.settings.rank ?? 99)));
  const showMissing = signal(false);
  const missing = () => props.machine.installedRuntimes ? VISIBLE_RUNTIMES.filter(rt => !rows().some(row => row.id === rt.id)) : [];
  const updates = () => rows().filter(row => newer(row, now()));
  const lastCheck = signal<{machine: string; at: number} | undefined>(undefined);
  const checked = () => Math.max(lastCheck()?.machine === props.machine.id ? lastCheck()!.at : 0, ...rows().map(rt => rt.update?.checkedAt ?? 0));
  const all = signal(false);
  const refreshing = signal(false);
  const failed = signal(false);
  const refresh = async () => {
    const check = props.store?.source.commandActions?.refreshRuntimes;
    const id = props.machine.id;
    if (!check || refreshing() || !props.machine.online || props.machine.presenceUnknown) return;
    refreshing.set(true);
    try {
      await check(id);
      lastCheck.set({machine: id, at: Date.now()});
      await props.store?.reloadMachines();
      failed.set(false);
    } catch { failed.set(true); }
    finally { refreshing.set(false); }
  };
  let previous = props.machine.id;
  effect(() => {
    if (previous === props.machine.id) return;
    previous = props.machine.id;
    selected.set(undefined);
    all.set(false);
    failed.set(false);
    showMissing.set(false);
  });
  return <View class="gap-3">
    <View class="flex-row flex-wrap items-center justify-end gap-2">
      <If when={props.header}><View class="min-w-[160px] flex-1 items-start">{props.header}</View></If>
      <If when={updates().length}><Button label={all() ? "返回列表" : "全部更新"} compact variant="secondary" onPress={() => all.set(!all())} /></If>
      <If when={checked()} else={<Text class="text-xs text-description">尚无检查时间</Text>}><Text class="text-xs text-description">{`检查时间：${updateAgo(checked(), now())}`}</Text></If>
      <If when={props.store?.source.commandActions?.refreshRuntimes}><Button testID="runtime-refresh" label={refreshing() ? "检测中…" : "重新检测"} compact variant="tertiary" disabled={refreshing() || !props.machine.online || props.machine.presenceUnknown} onPress={refresh} /></If>
      <If when={failed()}><Text class="text-xs text-danger">刷新失败，请重试。</Text></If>
    </View>
    <If when={all() && updates().length}><Section title="可用更新"><Each of={updates()}>{rt => <View class="gap-1 py-2">
      <Text class="text-sm font-medium text-title">{runtimeNames[rt().id]}</Text>
      <RuntimeUpdateLines id={rt().id} machine={props.machine} store={props.store} leave={props.leave} />
    </View>}</Each></Section></If>
    <If when={!all() || !updates().length}>
      <View>
        <Each of={rows()} key={rt => rt.id}>{rt => {
          const expanded = () => !props.push && selected() === rt().id;
          return <View class="border-b border-hairline">
            <RuntimeRow machine={props.machine} store={props.store} runtime={rt()} now={now()} selected={expanded()}
              open={() => props.push ? props.push(rt().id) : selected.set(expanded() ? undefined : rt().id)} />
            <If when={expanded()}>
              <RuntimeDetail machine={props.machine} store={props.store} leave={props.leave} runtime={rt()} now={now} />
            </If>
          </View>;
        }}</Each>
        <If when={!rows().length}><Text class="py-3 text-sm text-description">未检测到已安装的运行时</Text></If>
      </View>
      <If when={!props.push && missing().length}>
        <View testID="runtime-missing" role="button" accessibilityLabel="未安装" onPress={() => showMissing.update(value => !value)}
          class="h-9 flex-row items-center gap-2 rounded-lg hover:bg-fill-weak focus-visible:ring-2 focus-visible:ring-ring">
          <Icon name={showMissing() ? "chevronDown" : "chevronRight"} size={14} color={ink.description} />
          <Text class="text-[13px] font-medium tabular-nums text-description">{`未安装（${missing().length}）`}</Text>
        </View>
        <If when={showMissing()}>
          <Each of={missing()}>{entry => <View class="min-h-10 flex-row items-center gap-3 border-b border-hairline">
            <RuntimeTile runtime={entry().label} size={24} brand />
            <Text class="min-w-0 flex-1 text-sm text-subtitle">{entry().label}</Text>
            <If when={entry().updates?.docs}>{url => <Button label="查看厂商说明" compact variant="tertiary" onPress={() => openRuntimeDocs(url())} />}</If>
          </View>}</Each>
        </If>
      </If>
    </If>
  </View>;
}
