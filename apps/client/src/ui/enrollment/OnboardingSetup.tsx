import { appInfo, platform, Scroll, signal, Text, token, View, windowSize, type ScrollRef } from "nsh";
import type { Store } from "../../store";
import { closeGuard, DiscardConfirm } from "../closeGuard";
import { Dot, Icon, ink, Spinner } from "../kit";
import type { LocalService } from "../local-service/service";
import { measured } from "../measure";
import { SignInContent, type Onboarding } from "./Onboarding";
import type { DesktopSignInMethods } from "./OnboardingForms";
import { OnboardingRuntimes, runtimeSetup } from "./OnboardingRuntimes";
import { LogoTile } from "./parts";

const wide = () => windowSize().width >= 860;
const localName = () => platform.os === "macos" ? "这台 Mac" : "本机";
const localContext = () => platform.os === "macos" ? "在这台 Mac 上" : "在本机上";
const focus = () => ({ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") });

function Action(props: {
  id: string; label: string; onPress: () => void; disabled?: boolean; busy?: boolean; primary?: boolean; outlined?: boolean; back?: boolean;
}) {
  return <View role="button" ref={measured(props.id)} testID={props.id} accessibilityLabel={props.label} disabled={props.disabled || props.busy}
    accessibilityState={{ busy: !!props.busy, disabled: !!props.disabled || !!props.busy }}
    focusVisibleStyle={focus()} onPress={() => { if (!props.busy && !props.disabled) props.onPress(); }}
    class="h-[38px] shrink-0 flex-row items-center justify-center gap-[7px] rounded-full"
    classList={{
      "px-[18px]": !!props.outlined || !!props.primary,
      "bg-primary hover:bg-primary-hover active:bg-primary-pressed": !!props.primary,
      "border border-input bg-surface hover:bg-fill-weak active:bg-fill": !!props.outlined,
      "px-3 hover:bg-fill-weak active:bg-fill": !props.primary && !props.outlined,
      "opacity-50": !!props.disabled,
    }}>
    <If when={props.back}><Icon decorative name="chevronLeft" size={14} /></If>
    <Text class="whitespace-nowrap text-[13.5px] font-medium" classList={{
      "text-primary-foreground": !!props.primary, "text-title": !!props.outlined, "text-subtitle": !props.primary && !props.outlined,
    }}>{props.label}</Text>
    <If when={props.primary}>
      <If when={props.busy} else={<Icon decorative name="chevronRight" size={14} color={ink.onPrimary} />}>
        <Spinner size={14} color={ink.onPrimary} />
      </If>
    </If>
  </View>;
}

function Brand() {
  const { version } = appInfo();
  return <View desktop={{ windowDrag: true }} class="flex-row items-center gap-2.5">
    <LogoTile size={30} />
    <Text class="flex-1 text-[15px] font-medium text-title">Bosun</Text>
    <If when={version}><Text class="font-mono text-[11px] tabular-nums text-description">{`v${version}`}</Text></If>
  </View>;
}

function ProgressStep(props: {
  index: number; title: string; description: string; current: boolean; done?: boolean; disabled?: boolean; go: () => void;
}) {
  return <View role="button" testID={`onboarding-step:${props.index}`} disabled={props.disabled || props.current}
    accessibilityState={{ current: props.current ? "step" : false, disabled: !!props.disabled || props.current }} accessibilityLabel={props.title}
    onPress={() => { if (!props.disabled && !props.current) props.go(); }} focusVisibleStyle={focus()} class="flex-row items-start gap-3 rounded-xl p-3"
    classList={{ "border border-hairline bg-surface shadow-xs": props.current, "hover:bg-fill-weak": !props.current && !props.disabled, "opacity-50": !props.current && !!props.disabled }}>
    <View class="mt-px h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full" classList={{
      "bg-primary": props.current, "bg-success-bg": !!props.done, "border border-input": !props.current && !props.done,
    }}>
      <If when={props.done} else={
        <Text class="font-mono text-[11.5px] font-medium tabular-nums" classList={{
          "text-primary-foreground": props.current, "text-description": !props.current,
        }}>{String(props.index)}</Text>
      }><Icon name="check" decorative size={14} color={ink.successFg} /></If>
    </View>
    <View class="min-w-0 flex-1 gap-0.5">
      <Text class="text-[13.5px] font-medium leading-5 text-title">{props.title}</Text>
      <Text class="text-xs leading-4 text-description">{props.description}</Text>
    </View>
  </View>;
}

function MachineSummary(props: { model: ReturnType<typeof runtimeSetup>; service: LocalService }) {
  const { model, service } = props;
  const ready = () => service.state().status === "ready";
  return <View class="gap-2.5" classList={{ "rounded-[14px] border border-hairline bg-surface p-3.5": wide() }}>
    <View class="flex-row items-center gap-2">
      <Dot color={ready() ? "bg-success" : "bg-helper"} />
      <Text class="min-w-0 flex-1 truncate text-[13px] font-medium text-title">
        {model.machine()?.unnamed ? localName() : model.machine()?.name ?? localName()}
      </Text>
    </View>
    <View class="flex-row flex-wrap items-center justify-between gap-1">
      <Text class="text-xs text-description">{ready() ? "内置本地服务已就绪" : model.localError() ? "本机服务不可用" : "正在启动本机服务…"}</Text>
      <If when={!model.scanning() && !model.localError()}>
        <Text testID="onboarding-ready-count" role="summary" class="text-xs tabular-nums text-description">
          {`已就绪 ${model.ready()} 个运行时`}
        </Text>
      </If>
    </View>
  </View>;
}

const benefits = [
  { icon: "smartphone", text: "在 iPhone 上随时查看 Agent 运行进度，远程批准或拒绝命令执行" },
  { icon: "monitor", text: "在多台 Mac 与 Linux 开发机之间同步项目线程、额度状态与草稿" },
  { icon: "lock", text: "账号密钥留在本地设备，对话内容端到端加密，服务器无法读取" },
] as const;

export function OnboardingSetup(props: {
  flow: Onboarding; store: Store; service: LocalService; methods?: DesktopSignInMethods;
}) {
  const { flow, service } = props;
  const sync = signal(false);
  const exporting = signal(false);
  const busy = () => flow.task.busy() || exporting();
  const initial = () => flow.screen().kind === "email" || flow.screen().kind === "welcome";
  let scroll: ScrollRef | null | undefined;
  const step = (account: boolean) => {
    sync.set(account);
    scroll?.scrollTo({ y: 0 });
  };
  const model = runtimeSetup(props.store, service, () => {
    flow.completeSetup();
    flow.loadProviders();
    step(true);
  });
  const guard = closeGuard({
    active: sync, dirty: flow.dirty, busy, resetOn: () => [sync(), flow.screen().kind], close: flow.dismiss,
  });
  const back = () => {
    if (busy() || guard.confirming()) return;
    if (initial()) step(false);
    else flow.back();
  };
  const cannotContinue = model.cannotContinue;
  const empty = () => !cannotContinue() && !model.rows().length;
  const allowSkip = () => model.slow() || empty() || !!model.localError() || !!model.failed() || model.refreshFailed();
  const skip = () => {
    if (sync()) return guard.request("button");
    if (model.saving() || !allowSkip()) return;
    if (empty()) flow.completeSetup();
    flow.dismiss();
  };
  return <View testID="onboarding-setup" class="min-h-0 flex-1 bg-background" classList={{ "flex-row": wide() }}>
    <If when={wide()}>
      <Scroll testID="onboarding-rail" class="shrink-0 border-r border-hairline bg-background-medium"
        style={{ width: Math.min(340, Math.round(windowSize().width * .38)) }} contentClass="grow gap-7 px-7 pb-7">
        <View desktop={{ windowDrag: true }} class="pt-16"><Brand /></View>
        <View class="gap-2">
          <Text class="text-xl font-medium leading-7 text-title">先在本地跑起来</Text>
          <Text class="text-[13.5px] leading-5 text-description">Bosun 直接调用你本机已安装的编码 Agent。账号与手机同步可随时后补。</Text>
        </View>
        <View class="gap-2">
          <ProgressStep index={1} title="启用本机 Agent 运行时" description={`仅列出${localContext()}检测到的 CLI`}
            current={!sync()} done={sync()} disabled={!initial() || busy() || guard.confirming()} go={back} />
          <ProgressStep index={2} title="跨设备同步与登录（可选）" description="手机远程审批与多机端到端同步"
            current={sync()} disabled={cannotContinue()} go={model.save} />
        </View>
        <View class="grow" />
        <MachineSummary model={model} service={service} />
      </Scroll>
    </If>
    <Scroll ref={ref => { scroll = ref; }} testID="onboarding-scroll" class="min-h-0 min-w-0 flex-1" contentClass="grow">
      <If when={!wide()}>
        <View testID="onboarding-compact" desktop={{ windowDrag: true }}
          class="gap-3 border-b border-hairline bg-background-medium px-5 pb-4 pt-12">
          <Brand />
          <MachineSummary model={model} service={service} />
        </View>
      </If>
      <View class="grow" classList={{ "px-12 pb-8 pt-10": wide(), "px-5 py-7": !wide() }}>
        <View ref={measured("onboarding-stage")} class="w-full max-w-[560px] grow self-center">
          <View class="gap-1.5" desktop={{ windowDrag: true }}>
            <Text class="text-xs tabular-nums text-description">{sync() ? "步骤 2 / 2 · 可选" : "步骤 1 / 2 · 本机运行时检测"}</Text>
            <Text role="header" class="text-2xl font-medium leading-8 text-title">
              {sync() ? "需要跨设备同步或手机审批吗？" : "选择要启用的 Agent 运行时"}
            </Text>
            <Text class="text-sm leading-[21px] text-description">{sync()
              ? "现在即可直接本地使用已启用的运行时。如果希望在 iPhone 或其他电脑上同步对话与审批，可以登录 Bosun 账号。"
              : `仅展示${localContext()}自动检测到的 CLI。只有已开启且已登录的运行时才会出现在首页和模型选择器中。`}</Text>
          </View>
          <If when={sync()} else={<OnboardingRuntimes model={model} />}>
            <View testID="onboarding-sync" class="mt-5 gap-5">
              <If when={initial()}>
                <View class="gap-2.5 rounded-2xl border border-hairline bg-fill-weak p-4">
                  <Each of={benefits}>{item =>
                    <View class="flex-row items-start gap-2.5">
                      <Icon decorative name={item().icon} color={ink.description} />
                      <Text class="min-w-0 flex-1 text-[13px] leading-[18px] text-subtitle">{item().text}</Text>
                    </View>
                  }</Each>
                </View>
              </If>
              <View class="overflow-hidden rounded-2xl border border-hairline bg-surface shadow-xs">
                <If when={guard.confirming()} else={
                  <SignInContent embedded flow={flow} methods={props.methods} busy={busy} exporting={exporting.set} guard={guard} />
                }>
                  <View class="p-5"><DiscardConfirm guard={guard} title="放弃登录?" /></View>
                </If>
              </View>
            </View>
          </If>
          <View class="grow" />
          <If when={!guard.confirming()}>
            <View class="flex-row flex-wrap items-center justify-between gap-3 pt-6">
              <If when={sync()} else={<>
                <If when={allowSkip()} else={
                  <Action id="onboarding-refresh" label="重新检测" disabled={model.saving() || model.refreshing() || service.busy()} onPress={model.refresh} />
                }>
                  <Action id="onboarding-skip-local" label={model.failed() ? "放弃未保存的更改并进入" : "先进入工作台"} onPress={skip} />
                </If>
                <If when={allowSkip() && !empty() && !service.busy()}>
                  <Action id="onboarding-refresh" label={service.state().status === "disabled" ? "启用本机服务" : "重新检测"}
                    disabled={model.refreshing() || model.saving()} onPress={model.refresh} />
                </If>
                <Action id="onboarding-continue" label={model.saving() ? "保存中…" : "继续"} primary busy={model.saving()}
                  disabled={cannotContinue()} onPress={model.save} />
              </>}>
                <Action id="onboarding-back" label="返回上一步" back disabled={busy()} onPress={back} />
                <Action id="onboarding-skip" label="稍后登录，直接进入工作台" outlined disabled={busy()} onPress={skip} />
              </If>
            </View>
          </If>
        </View>
      </View>
    </Scroll>
  </View>;
}
