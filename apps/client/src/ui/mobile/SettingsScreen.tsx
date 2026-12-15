// Mobile-Settings (the 设置 tab) and the pages its rows push. The account row, the machines, this iPhone's settings and the
// two last rows are each drawn only when the data behind them exists: no Live Activity row until the preferences have the
// setting, no 添加 without an enrollment, no import row on a source without import.
import { computed, signal, Scroll, Text, token, View } from "nsh";
import { chartStyle } from "../../data/chatSettings";
import { usageChartStyles } from "../../data/usageChartStyle";
import { ChoiceSheet } from "./ChoiceSheet";
import { Dot, Icon } from "../kit";
import type { MobileEnv } from "./env";
import { machineIcon } from "./format";
import { GroupRow, LargeHeader } from "./kit";
import { AccountPage } from "./settings/AccountPage";
import { AlertsPage } from "./settings/AlertsPage";
import { ChatPage } from "./settings/ChatPage";
import { ImportPage } from "./settings/ImportPage";
import { LoginMethodsScreen } from "./settings/LoginMethodsScreen";
import { Block, LabelAction, Rule, ValueRow } from "./settings/parts";
import { PrivacyPage } from "./settings/PrivacyPage";
import { StoragePage, StorageSettingsRow } from "./settings/StoragePage";
import { UsageConsentPage } from "./settings/UsageConsentPage";
import { accountInitial, accountSummary, accountTitle, chatSummary, hasAccount, machineIsOnline, machineRowText, onOff, presenceKnown } from "./settings/settingsModel";
import { withLiveState } from "../settings/account-model";
import { touch } from "./touch";
import type { MobileSettingsPage } from "./nav";

/** The verified account with live presence merged in; undefined when the host supplied none. */
function liveAccount(env: MobileEnv) {
  const account = env.settingsAccount;
  return computed(() => account ? withLiveState(account, env.store.allMachines(), env.store.connection(), env.store.source.commandActions?.renameMachine) : undefined);
}

export function SettingsScreen(props: { env: MobileEnv }) {
  const { store, nav, notifier, enrollment } = props.env;
  const account = liveAccount(props.env);
  const open = (page: MobileSettingsPage) => () => nav.push({ kind: "settings", page });
  const chat = () => chatSummary(store.preferences.state().value.account);
  const { state, actions } = store.preferences;
  const scope = actions?.hasAccount ? "account" : "device";
  const choosingChart = signal(false);
  const style = () => chartStyle(state().value);
  const hasImport = !!store.source.t3Imports;
  const consentSummary = () => {
    const resolved = store.usageConsent.resolved();
    if (!resolved.decided) return "未设置";
    return resolved.allowedRuntimes.length > 0 ? `已允许 ${resolved.allowedRuntimes.length} 项` : "已关闭";
  };
  return (
    <View testID="settings-screen" class="min-h-0 flex-1">
      <LargeHeader title="设置" />
      <Scroll class="min-h-0 flex-1" contentClass="gap-4 px-5 pb-6">
        <If when={hasAccount(account())}>
          <View ref={touch("account-row")} role="button" testID="account-row" accessibilityLabel="账号与设备" onPress={open("account")}
            class="flex-row items-center gap-3 rounded-2xl border border-hairline bg-surface px-3.5 py-3 active:bg-fill-weak">
            <View class="shrink-0 items-center justify-center rounded-full bg-fill" style={{ width: 44, height: 44 }}>
              <Text class="text-[17px] font-semibold text-title">{accountInitial(account()!)}</Text>
            </View>
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="truncate text-[17px] font-semibold text-title">{accountTitle(account()!)}</Text>
              <If when={accountSummary(account()!)}><Text testID="account-summary" class="text-[13px] leading-[18px] text-description">{accountSummary(account()!)}</Text></If>
            </View>
            <View class="shrink-0"><Icon name="chevronRight" size={14} color={token("helper")} /></View>
          </View>
        </If>
        <If when={store.machines().length > 0 || enrollment}>
          <Block label="机器" testID="machines-group" hideCard={store.machines().length === 0}
            labelTrailing={<If when={enrollment}>{(actions) => <LabelAction label="添加" testID="machine-add" onPress={() => actions().addMachine()} />}</If>}>
            <Each of={store.machines()} key={(machine) => machine.id}>{(machine, index) => (
              <>
                <If when={index() > 0}><Rule inset={58} /></If>
                <GroupRow tall onPress={() => nav.push({ kind: "machine", id: machine().id })} testID={`machine-row:${machine().id}`} label={machine().name}>
                  <View class="shrink-0 items-center justify-center rounded-lg" classList={{ "bg-fill": machineIsOnline(machine()), "bg-fill-weak": !machineIsOnline(machine()) }} style={{ width: 32, height: 32 }}>
                    <Icon name={machineIcon(machine())} size={18} color={machineIsOnline(machine()) ? token("body") : token("description")} />
                  </View>
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="truncate text-[17px] font-semibold" classList={{ "text-title": machineIsOnline(machine()), "text-subtitle": !machineIsOnline(machine()) }}>{machine().name}</Text>
                    <View class="flex-row items-center gap-1.5">
                      <If when={presenceKnown(machine())}><Dot color={machine().online ? "bg-success" : "bg-fill-strong"} /></If>
                      <Text testID={`machine-status:${machine().id}`} class="min-w-0 shrink truncate text-[13px] leading-[18px] text-description">{machineRowText(machine())}</Text>
                    </View>
                  </View>
                </GroupRow>
              </>
            )}</Each>
          </Block>
        </If>
        <If when={store.inactiveMachines().length > 0}>
          <Block label="已停用 / 已合并的旧设备" testID="inactive-machines-group">
            <Each of={store.inactiveMachines()} key={(entry) => entry.machine.id}>{(entry, index) => (
              <>
                <If when={index() > 0}><Rule inset={58} /></If>
                <GroupRow tall onPress={() => nav.push({ kind: "machine", id: entry().machine.id })} testID={`machine-row:${entry().machine.id}`} label={entry().machine.name}>
                  <View class="shrink-0 items-center justify-center rounded-lg bg-fill-weak" style={{ width: 32, height: 32 }}>
                    <Icon name={machineIcon(entry().machine)} size={18} color={token("description")} />
                  </View>
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="truncate text-[17px] font-semibold text-subtitle">{entry().machine.name}</Text>
                    <Text class="min-w-0 shrink truncate text-[13px] leading-[18px] text-description">
                      {entry().reason === "superseded"
                        ? `已自动归并至 ${(entry() as { reason: "superseded"; by: { name: string } }).by.name}`
                        : entry().machine.presenceUnknown
                          ? "在线状态未知 · 已停用（可恢复）"
                          : "已停用（可恢复）"}
                    </Text>
                  </View>
                </GroupRow>
              </>
            )}</Each>
          </Block>
        </If>
        <Block label="这台 iPhone" testID="device-group">
          <If when={notifier}>{(n) => <>
            <ValueRow label="审批提醒" value={onOff(n().settings().enabled)} testID="row:alerts" onPress={open("alerts")} />
            <Rule />
          </>}</If>
          <ValueRow label="聊天" value={chat()} testID="row:chat" onPress={open("chat")} />
        </Block>
        <Block label="显示偏好">
          <ValueRow label="用量权限" testID="row:usage-consent" value={consentSummary()} onPress={open("usage-consent")} />
          <If when={actions && state().ready[scope]}>
            <>
              <Rule />
              <ValueRow label="用量图表样式" testID="row:usage-chart-style"
                value={usageChartStyles.find(option => option.id === style())?.label}
                onPress={() => { if (!state().busy[scope]) choosingChart.set(true); }} />
              <If when={state().error}><Text class="px-4 pb-2 text-xs text-danger">无法保存偏好，请重试。</Text></If>
            </>
          </If>
        </Block>
        <Block>
          <ValueRow label="隐私与加密" value="端到端" testID="row:privacy" onPress={open("privacy")} />
          <If when={store.storage}>{(port) => (
            <>
              <Rule />
              <StorageSettingsRow port={port()} onPress={open("storage")} />
            </>
          )}</If>
          <If when={hasImport}>
            <Rule />
            <ValueRow label="从 T3 导入" testID="row:import" onPress={open("import")} />
          </If>
        </Block>
      </Scroll>
      <ChoiceSheet open={choosingChart()} title="用量图表样式" choices={usageChartStyles} selected={style()}
        testID="usage-chart-style" onClose={() => choosingChart.set(false)}
        onSelect={id => {
          const option = usageChartStyles.find(item => item.id === id);
          if (option) void actions?.setUsageChartStyle(option.id);
        }} />
    </View>
  );
}

/** A page the settings list pushed. */
export function SettingsPageScreen(props: { env: MobileEnv; page: MobileSettingsPage }) {
  const { store, nav, notifier } = props.env;
  const account = liveAccount(props.env);
  const back = () => nav.pop();
  return (
    <>
      <If when={props.page === "account" ? account() : undefined}>{(value) => (
        <AccountPage account={value()} onBack={back} openLoginMethods={() => props.env.nav.push({ kind: "settings", page: "login-methods" })}
          removalNote={(id) => props.env.store.paused.removalNote(id)} />
      )}</If>
      <If when={props.page === "login-methods" ? account()?.loginMethodsPort : undefined}>{(port) => <LoginMethodsScreen port={port()} onBack={back} />}</If>
      <If when={props.page === "alerts" ? notifier : undefined}>{(n) => <AlertsPage store={store} notifier={n()} onBack={back} />}</If>
      <If when={props.page === "chat"}><ChatPage store={store} onBack={back} /></If>
      <If when={props.page === "usage-consent"}><UsageConsentPage store={store} onBack={back} /></If>
      <If when={props.page === "privacy"}><PrivacyPage store={store} relay={props.env.settingsAccount?.relay} onBack={back} /></If>
      <If when={props.page === "storage" ? store.storage : undefined}>{(port) => <StoragePage port={port()} onBack={back} />}</If>
      <If when={props.page === "import" ? store.source.t3Imports : undefined}><ImportPage store={store} onBack={back} /></If>
    </>
  );
}
