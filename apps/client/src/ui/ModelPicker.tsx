// Desktop-Model-Picker: one anchored popover; only a runtime change asks for confirmation.
import { effect, keymap, platform, Scroll, signal, Text, token, untracked, View, windowSize } from "nsh";
import { asGroup } from "./a11y";
import { Dialog, Popover, Sheet } from "nsh/base";
import { canChooseRuntimeDefault, choiceLabel, choiceParts, chooseModel, isValidChoice, MISSING_MODEL_CATALOG, withDefaultEffort, type ModelCatalog, type ModelChoice } from "../models";
import { Button, Icon } from "./kit";
import { nextTurnPrefix as nextTurnPrefixOf, switchCopy } from "../threadPicker";
import type { ProfileId } from "@bosun/protocol";
import type { SwitchProfile } from "../data/native-profiles";
import { EXPERIMENTAL_RUNTIMES } from "../data/runtime-labels";
import { imeComposing } from "./ime";
import { bindShortcut } from "./shortcuts";

export type ModelPickerProps = {
  testID?: string;
  machine: string;
  /** Stable thread/machine identity; labels and preview counts are not unique. */
  contextKey?: string;
  catalogs: ModelCatalog[];
  value: ModelChoice;
  onSelect?: (choice: ModelChoice, explicitEffort?: boolean, field?: "fast", profile?: ProfileId) => void | Promise<void>;
  /** What a switch to a runtime that runs only under an execution profile asks (the DSH consent), or why it cannot be confirmed. */
  switchProfile?: (choice: ModelChoice) => SwitchProfile | undefined;
  /** New threads may select the default runtime without a model catalog. */
  allowRuntimeDefault?: boolean;
  inThread?: boolean;
  /** In a thread the runtime segment is offered only when the source can start the other runtime. */
  runtimeSwitch?: boolean;
  /** One line under the list while the runtime cannot be switched right now (a turn is running). */
  runtimeSwitchReason?: string;
  running?: boolean;
  /** Acknowledged next-turn settings; the current running turn keeps its settings. */
  nextTurn?: ModelChoice;
  /** Supplied by a real handoff preview, never estimated by the picker. */
  handoffSummary?: string;
  disabledReason?: string;
  shortcut?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Incrementing signal that requests opening the picker (used by the `/model` local command). */
  openRequest?: () => number;
};

export function RuntimeMark(props: { runtime: string }) {
  // Antigravity has no series colour or mark of its own: the neutral prompt glyph.
  if (props.runtime === "Antigravity") return <Icon name="prompt" size={14} color={token("description")} />;
  return <Icon name={props.runtime === "Codex" ? "hexagonDot" : "asterisk"} size={14}
    color={props.runtime === "Codex" ? token("series-codex") : props.runtime === "DSH" ? token("series-dsh") : token("series-claude")} />;
}

const ROW_HEIGHT = 38;
/** The picker's non-list rows (runtime tabs, effort, fast output, hints) take about this much height. */
const CHROME_HEIGHT = 180;
/** Never fewer than four rows plus the list's bottom padding, however small the window. */
const MIN_LIST_HEIGHT = 4 * ROW_HEIGHT + 8;
const MAX_LIST_HEIGHT = 440;
/** The whole picker aims for about 60% of the window; the list gets what the other rows leave. */
export const modelListMaxHeight = (windowHeight: number) =>
  Math.round(Math.max(MIN_LIST_HEIGHT, Math.min(MAX_LIST_HEIGHT, windowHeight * 0.6 - CHROME_HEIGHT)));

export function ModelPicker(props: ModelPickerProps) {
  const open = signal(false);
  effect(() => { const shown = open(); untracked(() => props.onOpenChange?.(shown)); });
  // Thread settings describe the writer's actual selection, even if the catalog has changed.
  const value = () => {
    const choice = props.nextTurn ?? props.value;
    return props.inThread && choice.effort !== undefined ? choice : withDefaultEffort(props.catalogs, choice, props.inThread);
  };
  const tab = signal(value().runtime);
  const pending = signal<{ choice: ModelChoice; machine: string; from: string; context?: string } | null>(null);
  const sameRuntimeOnly = () => !!props.inThread && !props.runtimeSwitch;
  const busy = signal(false);
  const error = signal<string | null>(null);
  const catalog = () => props.catalogs.find(c => c.runtime === tab()) ?? props.catalogs[0];
  const defaultAllowed = (target: ModelCatalog | undefined) =>
    canChooseRuntimeDefault(target, props.value.runtime, !props.inThread && !!props.allowRuntimeDefault, !!props.runtimeSwitch);
  const selectedModel = () => catalog()?.models.find(m => m.id === value().model && catalog()?.runtime === value().runtime);
  const disabled = () => !props.onSelect || !!props.disabledReason || busy() || !!catalog()?.disabled;
  const parts = () => choiceParts(value(), props.catalogs, props.inThread);
  const nextTurnPrefix = () => nextTurnPrefixOf({ running: !!props.running, nextTurn: props.nextTurn });
  const label = () => `${nextTurnPrefix()}${choiceLabel(value(), props.catalogs, " ", props.inThread)}`;
  effect(() => {
    const open = pending();
    if (open && !busy() && props.switchProfile?.(open.choice) &&
        (open.context !== props.contextKey || open.from !== props.value.runtime)) pending.set(null);
  });
  const pendingProfile = () => { const p = pending(); return p ? props.switchProfile?.(p.choice) : undefined; };
  const pendingConsent = () => { const profile = pendingProfile(); return profile && "sheet" in profile ? profile : undefined; };
  const pendingBlockedText = () => { const profile = pendingProfile(); return profile && "blocked" in profile ? profile.blocked : undefined; };
  const pendingBlocked = () => pendingBlockedText() !== undefined;
  const pendingValid = () => {
    const p = pending();
    return !!p && p.machine === props.machine && p.context === props.contextKey && p.from === props.value.runtime
      && !!props.runtimeSwitch && isValidChoice(props.catalogs, p.choice)
      && (!!p.choice.model || defaultAllowed(props.catalogs.find(c => c.runtime === p.choice.runtime)));
  };
  const toggle = () => {
    if (pending()) return;
    if (!open()) tab.set(value().runtime);
    error.set(null);
    open.update(v => !v);
  };
  let lastOpenRequest = untracked(() => props.openRequest?.() ?? 0);
  effect(() => {
    const req = props.openRequest?.() ?? 0;
    if (req <= lastOpenRequest) return;
    lastOpenRequest = req;
    untracked(() => {
      if (pending() || (props.inThread && !props.onSelect)) return;
      tab.set(value().runtime);
      error.set(null);
      open.set(true);
    });
  });
  const apply = async (choice: ModelChoice, explicitEffort = false, field?: "fast", profile?: ProfileId) => {
    const { effort: _effort, ...withoutEffort } = choice;
    if (!props.onSelect || props.disabledReason || busy() ||
        !isValidChoice(props.catalogs, field === "fast" ? withoutEffort : choice)) return;
    busy.set(true);
    error.set(null);
    try {
      await props.onSelect(choice, explicitEffort, field, profile);
      pending.set(null);
    } catch {
      error.set("无法切换模型，请重试。当前设置未改变。");
    } finally { busy.set(false); }
  };
  const select = (choice: ModelChoice, explicitEffort = false) => {
    if (disabled() || !isValidChoice(props.catalogs, choice) || (sameRuntimeOnly() && choice.runtime !== props.value.runtime)) return;
    if (props.inThread && choice.runtime !== props.value.runtime) {
      open.set(false);
      pending.set({ choice, machine: props.machine, context: props.contextKey, from: props.value.runtime });
    } else void apply(choice, explicitEffort);
  };
  const toggleFast = () => {
    const choice = { ...value(), fast: !value().fast };
    if (props.inThread) {
      if (!disabled()) void apply(choice, false, "fast");
    } else select(choice);
  };
  const stepEffort = (step: number) => {
    const model = selectedModel();
    if (!model?.efforts?.length) return;
    const choice = value();
    const at = model.efforts.findIndex(e => e.id === choice.effort);
    const effort = model.efforts[Math.max(0, Math.min(model.efforts.length - 1, at + step))];
    if (effort) select({ ...choice, effort: effort.id }, effort.id !== choice.effort);
  };
  if (props.shortcut !== false) bindShortcut("model", toggle);
  // The desktop board is 640pt wide; smaller windows use the same options in a sheet.
  const narrow = () => platform.os === "ios" || windowSize().width < 600;
  const Trigger = () => <View role="button" testID={props.testID ?? "model-picker-trigger"} accessibilityLabel={`模型：${label()}`}
        onPress={narrow() ? toggle : undefined} accessibilityState={{ expanded: open() }} tooltip={label()} style={{ maxWidth: Math.min(320, Math.max(88, windowSize().width - 128)) }} class="h-8 min-w-0 shrink flex-row items-center gap-1.5 rounded-full px-2.5 active:bg-fill-weak focus:bg-fill" classList={{ "bg-fill-weak": open() }}>
        <View class="shrink-0"><RuntimeMark runtime={value().runtime} /></View>
        {/* The model's name in the subtitle color, the effort beside it dimmer (Desktop-Model-Picker). */}
        <Text class="min-w-0 shrink truncate text-sm font-medium text-subtitle">
          {`${nextTurnPrefix()}${parts().name}`}
          <If when={parts().effort}>{effort => <Text class="text-helper">{` ${effort()}`}</Text>}</If>
        </Text>
        <View class="shrink-0"><Icon name="chevronDown" size={12} color={token("description")} /></View>
      </View>;
  const Contents = () => {
    keymap.bind({ escape: () => open.set(false), left: () => stepEffort(-1), right: () => stepEffort(1),
      ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`alt+${i + 1}`, () => {
        const c = catalog(); const m = c?.models[i];
        if (c && m) select(chooseModel(c, m, value(), props.inThread));
      }])),
    }, { when: "always" });
    return <View testID="model-picker">
      <If when={!sameRuntimeOnly()}><View class="m-3 flex-row rounded-full bg-fill-weak p-0.5">
        <Each of={props.catalogs} key={c => c.runtime}>{c => <View role="radio" testID={`model-runtime:${c().runtime}`}
          accessibilityLabel={c().runtime} accessibilityState={{ checked: catalog()?.runtime === c().runtime }}
          onPress={() => tab.set(c().runtime)} class="h-8 min-w-0 flex-1 flex-row items-center justify-center gap-1.5 rounded-full px-2 focus:bg-fill"
          classList={{ "bg-surface-strong shadow-xs": catalog()?.runtime === c().runtime }}>
          <View class="shrink-0"><RuntimeMark runtime={c().runtime} /></View><Text class="min-w-0 shrink truncate text-sm" classList={{ "text-title": catalog()?.runtime === c().runtime, "text-description": catalog()?.runtime !== c().runtime }}>{c().runtime}</Text>
        </View>}</Each>
      </View></If>
      <View classList={{ "pt-2": sameRuntimeOnly() }}>
        <If when={catalog() && EXPERIMENTAL_RUNTIMES.has(catalog()!.runtime)}>
          <Text testID="model-runtime-experimental" class="px-3 pb-1 text-xs text-description">{`${catalog()!.runtime} 是实验性运行时`}</Text>
        </If>
        <If when={catalog()?.disabled && catalog()?.models.length ? catalog()?.unavailable : undefined}>
          {(reason) => <Text class="px-3 pb-1 text-xs text-description">{reason()}</Text>}
        </If>
        <Scroll {...asGroup} testID="model-list" accessibilityLabel="模型" style={{ maxHeight: modelListMaxHeight(windowSize().height) }} contentClass="px-2 pb-2">
          <Each of={catalog()?.models ?? []} key={m => m.id}>{(m, i) => <View role="button" testID={`model-option:${m().id}`}
            ref={selectedModel()?.id === m().id ? (view) => view.reveal({ animated: false }) : undefined}
            accessibilityLabel={m().name} disabled={disabled()} accessibilityState={{ disabled: disabled(), selected: selectedModel()?.id === m().id }}
            tooltip={props.disabledReason ?? catalog()?.unavailable}
            onPress={() => { const c = catalog(); if (c) select(chooseModel(c, m(), value(), props.inThread)); }}
            class="h-[38px] flex-row items-center gap-2 rounded-xl px-3 focus:bg-fill" classList={{ "bg-fill-weak": selectedModel()?.id === m().id, "opacity-40": disabled() }}>
            <Text class="min-w-0 flex-1 truncate text-sm font-medium text-title">{m().name}</Text>
            <If when={selectedModel()?.id === m().id} else={<Text class="shrink-0 text-xs text-helper">{i() < 4 ? `⌥${i() + 1}` : ""}</Text>}>
              <View class="shrink-0"><Icon name="check" size={16} color={token("title")} /></View>
            </If>
          </View>}</Each>
          <If when={catalog()?.loading}>
            <Text testID="model-loading" class="px-3 py-2 text-sm text-description">正在读取模型…</Text>
          </If>
          <If when={!catalog()?.loading && !catalog()?.models.length}>
            <View testID="model-unavailable" tooltip={props.disabledReason ?? catalog()?.unavailable}>
              <Text class="pb-1 text-xs text-description">{catalog()?.unavailable ?? MISSING_MODEL_CATALOG}</Text>
              <Button testID="model-use-default" label="使用默认模型" variant="tertiary"
                disabled={disabled() || !defaultAllowed(catalog())} onPress={() => {
                  const c = catalog(); if (c && defaultAllowed(c) && !disabled()) { select({ runtime: c.runtime }); open.set(false); }
                }} />
            </View>
          </If>
        </Scroll>
      </View>
      <If when={selectedModel()?.efforts?.length}>
        <View class="flex-row flex-wrap items-center justify-between gap-2 border-t border-hairline px-3 py-2">
          <Text class="shrink-0 text-sm text-body">推理强度</Text>
          <View class="flex-row rounded-full bg-fill-weak p-0.5">
            <Each of={selectedModel()?.efforts ?? []} key={e => e.id}>{e => <View role="radio" testID={`model-effort:${e().id}`}
              accessibilityLabel={e().label} disabled={disabled()} tooltip={props.disabledReason ?? catalog()?.unavailable}
              accessibilityState={{ checked: value().effort === e().id, disabled: disabled() }}
              onPress={() => select({ ...value(), effort: e().id }, true)} class="h-8 items-center justify-center rounded-full border px-3 focus:bg-fill"
              classList={{ "border-border bg-surface-strong shadow-xs": value().effort === e().id, "border-transparent": value().effort !== e().id }}>
              <Text class="text-sm" classList={{ "font-medium text-title": value().effort === e().id, "text-description": value().effort !== e().id }}>{e().label}</Text></View>}</Each>
          </View>
        </View>
      </If>
      <If when={selectedModel()?.fastOutput}>
        <View class="flex-row items-center gap-3 px-3 pb-2">
          <Text class="min-w-0 flex-1 text-sm text-body">快速输出</Text>
          <View role="switch" testID="model-fast" accessibilityLabel="快速输出" disabled={disabled()}
            tooltip={props.disabledReason ?? "更快，额度消耗更多"} accessibilityState={{ checked: !!value().fast, disabled: disabled() }}
            onPress={toggleFast} class="h-5 w-9 shrink-0 justify-center rounded-full px-0.5 focus:border-2 focus:border-primary"
            classList={{ "bg-primary items-end": !!value().fast, "bg-fill items-start": !value().fast }}><View class="h-4 w-4 rounded-full bg-surface" /></View>
        </View>
      </If>
      <If when={error()}>{e => <Text class="px-3 pb-2 text-sm text-danger">{e()}</Text>}</If>
      <If when={props.inThread && !props.runtimeSwitch ? props.runtimeSwitchReason : undefined}>
        {reason => <Text testID="model-switch-reason" class="px-3 pb-2 text-xs text-description">{reason()}</Text>}
      </If>
      <If when={catalog()?.models.length}>
        <View class="flex-row justify-between gap-2 border-t border-hairline px-3 py-2">
          <Text class="text-xs text-description">⌥1–4 选模型　←→ 推理强度</Text>
        </View>
      </If>
    </View>;
  };
  const consentHeight = () => Math.min(760, windowSize().height - 48);
  // A thread whose source cannot change settings shows the model as plain text, not a control.
  const Static = () => <View testID={props.testID ?? "model-picker-trigger"} class="h-8 min-w-0 shrink flex-row items-center gap-1.5 px-2.5"
    style={{ maxWidth: Math.min(320, Math.max(88, windowSize().width - 128)) }}>
    <View class="shrink-0"><RuntimeMark runtime={value().runtime} /></View><Text class="min-w-0 shrink truncate text-sm text-description">{label()}</Text>
  </View>;
  return <If when={props.inThread && !props.onSelect} else={<>
    <If when={narrow()} else={<Popover placement="top" align="end" offset={props.inThread ? 6 : 80} open={open()}
      onOpenChange={({ open: next }) => {
        if (pending()) return;
        if (next) tab.set(value().runtime);
        error.set(null);
        open.set(next);
      }} popupStyle={{ width: Math.min(440, windowSize().width - 32), transform: [{ translateX: !props.inThread ? 48 : 0 }] }}
      popupClass="max-w-full overflow-hidden rounded-2xl border border-hairline bg-popover shadow-lg" trigger={<Trigger />}>
      <If when={open()}>{() => <Contents />}</If>
    </Popover>}>
      <Trigger />
      <Sheet open={open()} side="bottom" closeOnSwipe accessibilityLabel="选择模型"
        popupClass="rounded-t-2xl border border-hairline bg-surface pb-4" backdropClass="bg-overlay"
        onOpenChange={({ open: next }) => { if (!next) open.set(false); }}>
        <If when={open()}>{() => <Contents />}</If>
      </Sheet>
    </If>
    <Dialog open={!!pending()} onOpenChange={({ open }) => { if (!open && !busy()) pending.set(null); }}
      accessibilityLabel={switchCopy(pending()?.choice.runtime ?? "运行时").title} backdropClass="bg-overlay"
      style={{ width: Math.min(480, windowSize().width - 32), marginLeft: Math.max(16, (windowSize().width - 480) / 2), marginTop: Math.max(24, (windowSize().height - (pendingConsent() ? consentHeight() : 320)) / 2), maxHeight: pendingConsent() ? consentHeight() : undefined }}
      class="max-w-full gap-4 rounded-2xl bg-surface p-6 shadow-lg">
      <Text class="shrink-0 text-lg font-medium leading-[26px] text-title">{switchCopy(pending()?.choice.runtime ?? "运行时").title}</Text>
      <Scroll testID="model-switch-scroll" class="min-h-0 shrink" style={{ maxHeight: pendingConsent() ? undefined : Math.max(120, windowSize().height - 200) }} contentClass="gap-4">
        <Text class="text-sm leading-6 text-body">{switchCopy(pending()?.choice.runtime ?? "运行时").body}</Text>
        {/* A switch to DSH shows the consent in full, every time; confirming it signs the switch with the profile. */}
        <If when={pendingConsent()} else={
          <If when={pendingBlockedText()}>
            {(reason) => <Text testID="model-switch-profile-blocked" class="text-sm leading-6 text-warning-fg">{reason()}</Text>}
          </If>
        }>
          {(consent) => (
            <View testID="model-switch-profile" class="gap-2 rounded-xl bg-fill-weak px-4 py-3">
              <Text class="text-sm font-medium leading-6 text-title">{consent().sheet.title}</Text>
              <Text class="text-sm leading-6 text-body">{consent().sheet.intro}</Text>
              <Each of={consent().sheet.lines}>{(line) => <Text class="text-[13px] leading-5 text-subtitle">{`· ${line()}`}</Text>}</Each>
              <Text class="text-xs leading-5 text-description">{consent().sheet.footer}</Text>
            </View>
          )}
        </If>
        <View class="gap-2">
          <If when={props.handoffSummary}>{summary => <View class="flex-row gap-5"><Text class="w-24 shrink-0 text-sm text-description">交接内容</Text><Text class="min-w-0 flex-1 text-sm text-body">{summary()}</Text></View>}</If>
          <View class="flex-row gap-5"><Text class="w-24 shrink-0 text-sm text-description">新模型</Text><Text class="min-w-0 flex-1 text-sm text-body">{pending() ? choiceLabel(pending()!.choice, props.catalogs, " · ") : ""}</Text></View>
        </View>
        <If when={error()}>{e => <Text class="text-sm text-danger">{e()}</Text>}</If>
      </Scroll>
      <View class="shrink-0 flex-row flex-wrap justify-end gap-2">
        <Button label="取消" testID="model-switch-cancel" variant="tertiary" disabled={busy()} onPress={() => pending.set(null)} />
        <View tooltip={props.disabledReason ?? (!pendingValid() ? "目标或模型目录已改变，请重新选择" : undefined)}>
          <Button label={busy() ? "切换中…" : pendingConsent() ? pendingConsent()!.sheet.confirm : "切换"} testID="model-switch-confirm" variant="primary"
            disabled={busy() || !props.onSelect || !!props.disabledReason || !pendingValid() || pendingBlocked()}
            onPress={() => {
              const next = pending();
              // Read again at the press: the consent shown must still be the one the writer offers now.
              const profile = next ? props.switchProfile?.(next.choice) : undefined;
              if (!next || !pendingValid() || imeComposing() || (profile && !("sheet" in profile))) return;
              void apply(next.choice, false, undefined, profile && "sheet" in profile ? profile.profile : undefined);
            }} />
        </View>
      </View>
    </Dialog>
  </>}><Static /></If>;
}

/** A projection may render this for an acknowledged model-change event in the timeline. */
export function ModelChangeNotice(props: { choice: ModelChoice; catalogs: ModelCatalog[] }) {
  return <View testID="model-change-notice" class="flex-row items-center gap-3 py-3">
    <View class="h-px flex-1 bg-hairline" /><Text class="min-w-0 shrink text-center text-xs text-description">{`已切换到 ${choiceLabel(props.choice, props.catalogs, " · ")}，从下一条消息开始`}</Text><View class="h-px flex-1 bg-hairline" />
  </View>;
}
