// Desktop-Model-Picker: one anchored popover; only a runtime change asks for confirmation.
import { cleanup, computed, createAnimatedValue, effect, keymap, platform, Scroll, signal, Text, token, untracked, View, type ViewRef, windowSize } from "nsh";
import { asGroup } from "./a11y";
import { Dialog, Popover, Sheet } from "nsh/base";
import { RuntimeRetry } from "./RuntimeRetry";
import { codexProbeFailed, canChooseRuntimeDefault, choiceLabel, choiceParts, chooseModel, isValidChoice, MISSING_MODEL_CATALOG, withDefaultEffort, type ModelCatalog, type ModelChoice } from "../models";
import { Button, Icon } from "./kit";
import { nextTurnPrefix as nextTurnPrefixOf, switchCopy } from "../threadPicker";
import type { ProfileId } from "@bosun/protocol";
import type { SwitchProfile } from "../data/native-profiles";
import { EXPERIMENTAL_RUNTIMES } from "../data/runtime-labels";
import { LOGIN_PROBE_RUNTIME, runtimeShort } from "../data/runtime-registry";
import { runtimeRemaining } from "../data/status";
import type { Machine } from "../data/types";
import { segmentGlide, segmentLabel, segmentRail, segmentShadow, segmentThumb } from "./segments";
import { RuntimeLogo } from "./RuntimeLogo";
import { animateTo, followValue, MOTION, popupMotion } from "./motion";
import { glidingHighlight } from "./glidingHighlight";
import { measured } from "./measure";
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
  inventory?: Machine | null;
  onManage?: () => void;
  onRecheck?: (id: string) => Promise<void>;
  /** Incrementing signal that requests opening the picker (used by the `/model` local command). */
  openRequest?: () => number;
};

export function RuntimeMark(props: { runtime: string; size?: number }) {
  return <RuntimeLogo runtime={props.runtime} size={props.size ?? 14} />;
}

/** Reserve the rail, metadata and effort controls on short windows. Only the model list scrolls. */
export const modelListMaxHeight = (windowHeight: number) =>
  Math.max(88, Math.min(240, windowHeight - 395));

/** A single highlight in list coordinates, including rows with a second line.
 * Scroll carries it along. Only the highlight scales, never the text. */
export function modelHighlight() {
  const highlight = glidingHighlight();
  return {
    hide: highlight.hide,
    style: highlight.style,
    row: (active: () => boolean, selected: () => boolean) => ({
      check: followValue(() => selected() ? 1 : 0, MOTION.quick),
      onLayout: highlight.selected(active),
    }),
  };
}

export function ModelPicker(props: ModelPickerProps) {
  const open = signal(false);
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
  // A confirmed switch can precede the new header. Keep its authenticated target visible but read-only until the epoch arrives.
  const needsProbe = () => codexProbeFailed(props.inventory);
  // A diagnostic tab is display-only. It never enters the list accepted by isValidChoice.
  const catalogs = (): ModelCatalog[] => {
    const available = props.catalogs.filter(c => sameRuntimeOnly() ? c.runtime === props.value.runtime : !c.disabled);
    if (!needsProbe()) return available;
    const others = available.filter(c => c.runtime !== LOGIN_PROBE_RUNTIME.label);
    if (!sameRuntimeOnly() || props.value.runtime === LOGIN_PROBE_RUNTIME.label) {
      others.push({ runtime: LOGIN_PROBE_RUNTIME.label, disabled: true, models: [] });
    }
    return others;
  };
  const catalog = () => catalogs().find(c => c.runtime === tab()) ?? catalogs()[0];
  const visibleChoice = () => catalogs().some(c => c.runtime === value().runtime);
  const manage = () => { open.set(false); props.onManage?.(); };
  const noOptions = () => !catalogs().length && !!props.onManage;
  const remaining = () => runtimeRemaining(props.inventory, catalog()?.runtime, Date.now());
  const defaultAllowed = (target: ModelCatalog | undefined) =>
    canChooseRuntimeDefault(target, props.value.runtime, !props.inThread && !!props.allowRuntimeDefault, !!props.runtimeSwitch);
  const selectedModel = () => catalog()?.models.find(m => m.id === value().model && catalog()?.runtime === value().runtime);
  const disabled = () => !props.onSelect || !!props.disabledReason || busy() || !!catalog()?.disabled;
  const parts = () => needsProbe() && value().runtime === LOGIN_PROBE_RUNTIME.label
    ? { name: LOGIN_PROBE_RUNTIME.label, effort: undefined } : choiceParts(value(), props.catalogs, props.inThread);
  const nextTurnPrefix = () => nextTurnPrefixOf({ running: !!props.running, nextTurn: props.nextTurn });
  const label = () => !visibleChoice() ? "选择模型" : needsProbe() && value().runtime === LOGIN_PROBE_RUNTIME.label ? "Codex 登录状态暂时无法确认" : `${nextTurnPrefix()}${choiceLabel(value(), props.catalogs, " ", props.inThread)}`;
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
    if (noOptions()) return manage();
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
      if (noOptions()) return manage();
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
    if (imeComposing()) return;
    const model = selectedModel();
    if (!model?.efforts?.length) return;
    const choice = value();
    const at = model.efforts.findIndex(e => e.id === choice.effort);
    const effort = model.efforts[Math.max(0, Math.min(model.efforts.length - 1, at + step))];
    if (effort) select({ ...choice, effort: effort.id }, effort.id !== choice.effort);
  };
  if (props.shortcut !== false) bindShortcut("model", toggle);
  // Small windows use the same options in a sheet.
  const narrow = () => platform.os === "ios" || platform.os === "android" || windowSize().width < 600;
  const labelOpacity = createAnimatedValue(1);
  let previousLabel = label();
  effect(() => {
    const next = label();
    if (next === previousLabel) return;
    previousLabel = next;
    labelOpacity.set(0.45);
    void animateTo(labelOpacity, 1, MOTION.quick);
  });
  const Trigger = () => <View ref={measured("desk:model-trigger")} role="button" testID={props.testID ?? "model-picker-trigger"} accessibilityLabel={`模型：${label()}`}
        onPress={narrow() ? toggle : undefined} accessibilityState={{ expanded: open() }} tooltip={label()} style={{ maxWidth: Math.min(320, Math.max(88, windowSize().width - 128)) }} class="h-8 min-w-0 shrink flex-row items-center gap-1.5 rounded-full px-2.5 active:bg-fill-weak focus:bg-fill" classList={{ "bg-fill-weak": open() }}>
        <If when={visibleChoice()}><View class="shrink-0"><RuntimeLogo runtime={value().runtime} size={14} /></View></If>
        {/* The model's name in the subtitle color, the effort beside it dimmer (Desktop-Model-Picker). */}
        <Text style={{ opacity: labelOpacity }} class="min-w-0 shrink truncate text-sm font-medium text-subtitle">
          {visibleChoice() ? `${nextTurnPrefix()}${parts().name}` : label()}
          <If when={visibleChoice() && parts().effort}>{effort => <Text class="text-helper">{` ${effort()}`}</Text>}</If>
        </Text>
        <View class="shrink-0"><Icon name="chevronDown" size={12} color={token("description")} /></View>
      </View>;
  const Contents = () => {
    const runtimes = segmentGlide();
    // Let whole buttons move to another line. The gliding thumb only travels horizontally.
    const railHeight = signal(32);
    const extraHeight = () => catalogs().length > 1 ? Math.max(0, railHeight() - 32) : 0;
    const efforts = segmentGlide();
    const highlight = modelHighlight();
    const cursor = signal<string | undefined>(undefined);
    const views = new Map<string, ViewRef>();
    const highlighted = () => cursor() ?? selectedModel()?.id;
    const move = (step: number) => {
      if (disabled() || imeComposing()) return;
      const rows = catalog()?.models ?? [];
      const index = rows.findIndex(row => row.id === highlighted());
      const start = index < 0 && step < 0 ? rows.length : index;
      const next = rows[Math.max(0, Math.min(rows.length - 1, start + step))];
      if (!next) return;
      cursor.set(next.id);
      views.get(next.id)?.focus();
      views.get(next.id)?.reveal({ animated: false });
    };
    const pick = (id?: string) => {
      const c = catalog(), model = c?.models.find(m => m.id === id);
      if (c && model && !imeComposing()) select(chooseModel(c, model, value(), props.inThread));
    };
    // Native popup exits keep their content briefly. Drop shortcuts at the start of dismissal.
    effect(() => {
      if (!open()) return;
      return keymap.bind({
        escape: () => { if (!imeComposing()) open.set(false); },
        left: () => stepEffort(-1), right: () => stepEffort(1),
        up: () => move(-1), down: () => move(1),
        ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`alt+${i + 1}`, () => {
          if (imeComposing()) return;
          cursor.set(undefined);
          pick(catalog()?.models[i]?.id);
        }])),
      }, { when: "always" });
    });
    return <View ref={measured("desk:model-picker")} testID="model-picker">
      <View class="gap-1.5 px-3 pt-3">
        <If when={catalogs().length > 1} else={
          <If when={catalog()}>
            {c => <View testID="model-runtime-title" class="h-6 shrink-0 flex-row items-center gap-1.5">
              <RuntimeLogo runtime={c().runtime} size={13} />
              <Text tooltip={c().runtime} class="min-w-0 shrink truncate text-[13px] font-medium text-title">{runtimeShort(c().runtime)}</Text>
            </View>}
          </If>
        }>
          <View role="radiogroup" testID="model-runtimes" class={`relative shrink-0 flex-wrap ${segmentRail}`}
            onLayout={({ bounds }) => railHeight.set(bounds.size.height)} accessibilityLabel="运行时">
            <If when={!extraHeight()}><View class={runtimes.thumbClass} style={runtimes.style()} /></If>
            <Each of={catalogs()} key={c => c.runtime}>{c => {
              const active = () => catalog()?.runtime === c().runtime;
              const binding = runtimes.item(active);
              const raised = () => !!extraHeight() && active();
              return <View role="radio" testID={`model-runtime:${c().runtime}`}
                ref={measured(`desk:model-runtime:${c().runtime}`)} tooltip={c().runtime}
                accessibilityLabel={c().runtime} accessibilityState={{ checked: active() }}
                {...binding} onPress={() => { if (!active()) highlight.hide(); cursor.set(undefined); tab.set(c().runtime); }}
                style={{ ...segmentShadow(raised()),
                  // Balance four tabs on narrow sheets and leave room for two per row in large catalogs.
                  minWidth: catalogs().length === 4 && windowSize().width < 360 ? "34%" : undefined,
                  maxWidth: catalogs().length > 5 ? "49%" : "100%",
                }}
                class={`min-h-7 grow shrink-0 flex-row items-center justify-center gap-1 px-1.5 focus:bg-fill ${segmentThumb(raised())}`}>
                <RuntimeLogo runtime={c().runtime} size={13} testID={`model-logo:${c().runtime}`} />
                <Text class={`min-w-0 shrink truncate text-[12.5px] ${segmentLabel(active())}`}>{runtimeShort(c().runtime)}</Text>
              </View>;
            }}</Each>
          </View>
        </If>
        <View class="h-6 shrink-0 flex-row items-center gap-2">
          <If when={catalog()?.version}>{version =>
            <Text class="min-w-0 shrink truncate font-mono text-xs tabular-nums text-description">{version()}</Text>}
          </If>
          <If when={catalog() && EXPERIMENTAL_RUNTIMES.has(catalog()!.runtime)}>
            <Text testID="model-runtime-experimental" class="shrink-0 whitespace-nowrap rounded-md bg-fill-weak px-1.5 text-[11px] text-description">实验性</Text>
          </If>
          <View class="min-w-0 flex-1" />
          <If when={remaining() !== null}>
            <Text testID="model-remaining" class={`shrink-0 whitespace-nowrap text-xs tabular-nums ${(remaining() ?? 1) <= 0.15 ? "text-warning-fg" : "text-description"}`}>
              {`剩余 ${Math.round((remaining() ?? 0) * 100)}%`}
            </Text>
          </If>
          <If when={props.onManage !== undefined}>
            <View role="button" testID="model-manage" accessibilityLabel="管理运行时" onPress={manage} class="h-6 shrink-0 justify-center rounded-md px-1.5 hover:bg-fill-weak focus:bg-fill">
              <Text class="whitespace-nowrap text-xs text-description">管理</Text>
            </View>
          </If>
        </View>
      </View>
      <Scroll {...asGroup} testID="model-list" accessibilityLabel="模型" style={{ maxHeight: modelListMaxHeight(windowSize().height - extraHeight()) }} contentClass="gap-0.5 px-2 py-1.5">
        <View class="relative gap-0.5" onMouseLeave={() => cursor.set(undefined)}>
          <View class="absolute top-0 rounded-lg bg-fill-weak" style={highlight.style()} />
          <Each of={catalog()?.models ?? []} key={m => `${catalog()?.runtime}:${m.id}`}>{(m, i) => {
            const id = m().id;
            const selected = () => selectedModel()?.id === id;
            const row = highlight.row(() => highlighted() === id, selected);
            const shortcut = row.check.interpolate({ inputRange: [0, 1], outputRange: [1, 0] });
            cleanup(() => views.delete(id));
            return <View role="button" testID={`model-option:${m().id}`}
              ref={view => { if (view) { views.set(id, view); if (selected()) view.reveal({ animated: false }); } }}
              onLayout={row.onLayout} onMouseEnter={() => cursor.set(id)} onFocus={() => cursor.set(id)}
              onBlur={() => { if (cursor() === id) cursor.set(undefined); }}
              accessibilityLabel={m().name} disabled={disabled()} accessibilityState={{ disabled: disabled(), selected: selected() }}
              tooltip={props.disabledReason ?? m().description ?? catalog()?.unavailable}
              onPress={() => pick(id)}
              class="min-h-9 flex-row items-center gap-2 rounded-lg px-2.5 py-1.5"
              classList={{ "opacity-40": disabled() }}>
              <View class="min-w-0 flex-1">
                <Text class="truncate text-[13.5px] font-medium leading-5 text-title">{m().name}</Text>
                <If when={m().description}>{description =>
                  <Text class="truncate text-xs leading-4 text-description">{description()}</Text>}
                </If>
              </View>
              <View class="h-5 w-6 shrink-0 items-end justify-center">
                <If when={!selected() && i() < 4}>
                  <Text class="text-xs tabular-nums text-helper" style={{ opacity: shortcut }}>{`⌥${i() + 1}`}</Text>
                </If>
                <View class="absolute right-0" style={{ opacity: row.check }}><Icon name="check" size={16} color={token("title")} /></View>
              </View>
            </View>;
          }}</Each>
        </View>
        <If when={catalog()?.loading}>
          <Text testID="model-loading" class="px-3 py-2 text-sm text-description">正在读取模型…</Text>
        </If>
        <If when={needsProbe() && catalog()?.runtime === LOGIN_PROBE_RUNTIME.label}>
          <View class="min-h-9 flex-row items-center px-2">
            <RuntimeRetry id="model-recheck-codex" offline={!props.inventory?.online || !!props.inventory.presenceUnknown}
              onRetry={async () => props.onRecheck && props.inventory ? props.onRecheck(props.inventory.id) : manage()} />
          </View>
        </If>
        <If when={!catalog()?.loading && !catalog()?.models.length && !(needsProbe() && catalog()?.runtime === LOGIN_PROBE_RUNTIME.label)}>
          <View testID="model-unavailable" tooltip={props.disabledReason ?? catalog()?.unavailable}>
            <Text class="pb-1 text-xs text-description">{catalog()?.unavailable ?? MISSING_MODEL_CATALOG}</Text>
            <Button testID="model-use-default" label="使用默认模型" variant="tertiary"
              disabled={disabled() || !defaultAllowed(catalog())} onPress={() => {
                const c = catalog(); if (c && defaultAllowed(c) && !disabled()) { select({ runtime: c.runtime }); open.set(false); }
              }} />
          </View>
        </If>
      </Scroll>
      <If when={selectedModel()?.efforts?.length || selectedModel()?.fastOutput}>
        <View class="shrink-0 flex-row items-center gap-2 border-t border-hairline px-3 py-2.5">
          <If when={selectedModel()?.efforts?.length}>
            <Text class="shrink-0 whitespace-nowrap text-xs text-body" tooltip="←→ 切换思考强度">思考强度</Text>
            <Scroll horizontal scrollbar={false} role="radiogroup" class="h-7 min-w-0 shrink" contentClass={segmentRail} accessibilityLabel="思考强度">
              <View testID={`model-effort:${value().effort}:thumb`} class={efforts.thumbClass} style={efforts.style()} />
              <Each of={selectedModel()?.efforts ?? []} key={e => e.id}>{e => {
                const active = () => value().effort === e().id;
                const binding = efforts.item(active, disabled);
                return <View {...binding} role="radio" testID={`model-effort:${e().id}`}
                  accessibilityLabel={e().label} disabled={disabled()} tooltip={props.disabledReason ?? catalog()?.unavailable}
                  accessibilityState={{ checked: active(), disabled: disabled() }}
                  onPress={() => select({ ...value(), effort: e().id }, true)}
                  class="h-6 shrink-0 items-center justify-center rounded-[6px] px-2.5 focus:bg-fill">
                  <Text class={`shrink-0 text-xs ${segmentLabel(active())}`}>{e().label}</Text>
                </View>;
              }}</Each>
            </Scroll>
          </If>
          <View class="min-w-0 flex-1" />
          <If when={selectedModel()?.fastOutput}>
            <View role="checkbox" testID="model-fast" accessibilityLabel="快速输出" disabled={disabled()}
              tooltip={props.disabledReason ?? "更快，额度消耗更多"} accessibilityState={{ checked: !!value().fast, disabled: disabled() }}
              onPress={toggleFast} class="h-7 shrink-0 flex-row items-center gap-1.5 rounded-md px-1 focus:bg-fill">
              <View class="h-3.5 w-3.5 items-center justify-center rounded-[4px] border"
                classList={{ "border-primary bg-primary": !!value().fast, "border-border": !value().fast }}>
                <If when={value().fast}><Icon name="check" size={11} color={token("primary-foreground")} /></If>
              </View>
              <Text class="shrink-0 whitespace-nowrap text-xs text-body">快速</Text>
            </View>
          </If>
        </View>
      </If>
      <If when={error()}>{e => <Text class="px-3 pb-2 text-sm text-danger">{e()}</Text>}</If>
      <If when={props.inThread && !props.runtimeSwitch ? props.runtimeSwitchReason : undefined}>
        {reason => <Text testID="model-switch-reason" class="px-3 pb-2 text-xs text-description">{reason()}</Text>}
      </If>
    </View>;
  };
  const popup = computed(() => popupMotion(props.inThread ? "top" : "bottom", "end"));
  const consentHeight = () => Math.min(760, windowSize().height - 48);
  // A thread whose source cannot change settings shows the model as plain text, not a control.
  const Static = () => <View testID={props.testID ?? "model-picker-trigger"} class="h-8 min-w-0 shrink flex-row items-center gap-1.5 px-2.5"
    style={{ maxWidth: Math.min(320, Math.max(88, windowSize().width - 128)) }}>
    <If when={visibleChoice()}><View class="shrink-0"><RuntimeLogo runtime={value().runtime} size={14} /></View></If><Text class="min-w-0 shrink truncate text-sm text-description">{label()}</Text>
  </View>;
  return <If when={noOptions()} else={<If when={props.inThread && !props.onSelect} else={<>
    <If when={narrow()} else={<Popover closeOnEscape={!imeComposing()} placement={props.inThread ? "top" : "bottom"} align="end" offset={8} open={open()}
      onOpenChange={({ open: next }) => {
        if (pending()) return;
        if (next) tab.set(value().runtime);
        error.set(null);
        open.set(next);
      }} popupStyle={{ width: Math.min(388, windowSize().width - 32), ...popup().style }}
      popupStartingStyle={popup().start} popupEndingStyle={popup().end}
      popupClass="max-w-full overflow-hidden rounded-2xl border border-hairline bg-popover shadow-lg" trigger={<Trigger />}>
      <Contents />
    </Popover>}>
      <Trigger />
      <Sheet open={open()} closeOnEscape={!imeComposing()} side="bottom" closeOnSwipe accessibilityLabel="选择模型"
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
  </>}><Static /></If>}>
    <View role="button" testID={props.testID ?? "model-picker-trigger"} accessibilityLabel="启用或登录运行时" onPress={manage}
      class="h-8 shrink-0 flex-row items-center rounded-full bg-warning-bg px-2.5">
      <Text class="shrink-0 whitespace-nowrap text-[13px] text-warning-fg">启用或登录运行时 →</Text>
    </View>
  </If>;
}

/** A projection may render this for an acknowledged model-change event in the timeline. */
export function ModelChangeNotice(props: { choice: ModelChoice; catalogs: ModelCatalog[] }) {
  return <View testID="model-change-notice" class="flex-row items-center gap-3 py-3">
    <View class="h-px flex-1 bg-hairline" /><Text class="min-w-0 shrink text-center text-xs text-description">{`已切换到 ${choiceLabel(props.choice, props.catalogs, " · ")}，从下一条消息开始`}</Text><View class="h-px flex-1 bg-hairline" />
  </View>;
}
