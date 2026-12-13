// A single mobile sheet for new threads and replies. The shared thread picker owns the
// catalog, selection and handover rules. A confirmation replaces the list inside the same sheet.
import { computed, effect, type JSX, safeArea, Scroll, type Signal, signal, Text, untracked, View } from "nsh";
import { Sheet, Slider } from "nsh/base";
import { modelHighlight } from "../ModelPicker";
import { asGroup } from "../a11y";
import { segmentGlide, segmentLabel } from "../segments";
import { RuntimeLogo } from "../RuntimeLogo";
import { codexProbeFailed, type ModelChoice } from "../../models";
import type { Machine } from "../../data/types";
import { CodexProbeRetry } from "./CodexProbeRetry";
import {
  CHANGE_FAILED, confirmationValid, decideSelection, levelOne, levelTwo, runtimeShort, withEffort, withFast,
  type SwitchConfirmation, type ThreadPicker, confirmedProfile,
} from "../../threadPicker";
import { Icon, ink } from "../kit";
import type { MobileEnv } from "./env";
import { ToggleSwitch, TOUCH } from "./kit";
import { newThreadSession } from "./newThreadSession";
import { storePicker } from "./threadPickerOf";
import { touch } from "./touch";
import { imeComposing } from "../ime";
import type { ProfileId } from "@bosun/protocol";

export type ModelSheetProps = {
  picker: () => ThreadPicker;
  recovery?: { store: MobileEnv["store"]; machine: () => Machine | null | undefined };
  /** Applies a choice to the next turn (an open thread) or to the draft of the new thread; rejects when it could not. */
  apply: (choice: ModelChoice, explicitEffort: boolean, field?: "fast") => void | Promise<void>;
  /** Changes the open thread's runtime once the person confirmed; absent where the runtime cannot be switched. */
  switchRuntime?: (choice: ModelChoice, profile?: ProfileId) => Promise<void>;
  onClose: () => void;
};

type Level = { kind: "one" } | { kind: "confirm"; confirmation: SwitchConfirmation };

/** The same mark as the desktop picker, sized for the mobile sheet. */
export function RuntimeGlyph(props: { runtime: string; size?: number }) {
  return <RuntimeLogo runtime={props.runtime} size={props.size ?? 20} />;
}

// Each stop is an equal-width segment. Keep the native adjustable gesture over the
// entire 44pt target so drag previews and VoiceOver still work, committing only on release.
function EffortSlider(props: { stops: { id: string; label: string }[]; index: number; disabled: boolean; live: Signal<number | null>; onCommit: (index: number) => Promise<void> }) {
  const width = signal(0);
  const glide = segmentGlide(0, true);
  const shown = () => props.live() ?? props.index;
  const inset = () => 1 + (width() - 2) / (2 * props.stops.length);
  return (
    <View ref={touch("model-effort-slider")} testID="model-effort-slider" class="relative justify-center" style={{ height: TOUCH }}
      onLayout={({ bounds }) => width.set(bounds.size.width)}>
      <View class={`h-[34px] ${glide.railClass}`}>
        <View class={glide.thumbClass} style={glide.style()} />
        <Each of={props.stops} key={stop => stop.id}>{(stop, i) => {
          const binding = glide.item(() => i() === shown(), () => props.disabled);
          return <View testID={`model-effort-stop:${stop().id}`} onLayout={binding.onLayout} class="h-[30px] flex-1 items-center justify-center">
            <Text class={`text-[13px] ${segmentLabel(i() === shown())}`}>{stop().label}</Text>
          </View>;
        }}</Each>
      </View>
      <View class="absolute inset-0">
        <Slider min={0} max={props.stops.length - 1} step={1} value={Math.max(0, shown())} disabled={props.disabled}
          accessibilityLabel={`思考强度：${props.stops[shown()]?.label ?? ""}`}
          trackClass="justify-center" trackStyle={{ height: TOUCH, marginHorizontal: 0 }}
          indicatorClass="bg-transparent" indicatorStyle={{ height: 30, marginHorizontal: inset() }}
          rangeClass="bg-transparent" thumbClass="bg-transparent" thumbStyle={{ width: 24, height: 24 }}
          onChange={({ value }) => props.live.set(Array.isArray(value) ? value[0]! : value)}
          onChangeEnd={({ value }) => {
            const index = Math.round(Array.isArray(value) ? value[0]! : value);
            if (index === props.index) { props.live.set(null); return; }
            props.live.set(index);
            void props.onCommit(index).finally(() => props.live.set(null));
          }} />
      </View>
    </View>
  );
}

const Card = (props: { children: JSX.Element; testID?: string }) =>
  <View testID={props.testID} class="mb-3 overflow-hidden rounded-2xl border border-hairline bg-surface">{props.children}</View>;

/** A 44pt back button with the board's 34pt round mark, and the level's title centred. */
function NavBar(props: { title: string; onBack: () => void }) {
  return (
    <View class="flex-row items-center gap-2" style={{ minHeight: 52 }}>
      <View ref={touch("model-back")} role="button" testID="model-back" accessibilityLabel="返回" onPress={props.onBack}
        class="shrink-0 items-center justify-center" style={{ width: TOUCH, height: TOUCH }}>
        <View class="items-center justify-center rounded-full bg-fill" style={{ width: 32, height: 32 }}><Icon name="chevronLeft" size={16} color={ink.title} /></View>
      </View>
      <Text role="header" class="min-w-0 flex-1 text-center text-[17px] font-semibold text-title">{props.title}</Text>
      <View class="shrink-0" style={{ width: TOUCH }} />
    </View>
  );
}

/** Escape from a confirmation returns to the runtime tab that opened it. */
function stepBack(level: Signal<Level>): boolean {
  const now = level();
  if (now.kind === "one") return false;
  level.set({ kind: "one" });
  return true;
}

type LevelOneView = ReturnType<typeof levelOne>;
type LevelTwoGroup = ReturnType<typeof levelTwo>[number];
type LevelTwoModel = LevelTwoGroup["models"][number];

function ModelEffortSection(props: {
  one: () => LevelOneView;
  picker: () => ThreadPicker;
  busy: () => boolean;
  live: Signal<number | null>;
  onChoose: (choice: ModelChoice, explicitEffort?: boolean) => Promise<void>;
}) {
  return (
    <View class="border-t border-hairline pb-1 pt-3">
      <View class="flex-row items-baseline justify-between gap-2">
        <Text class="min-w-0 shrink text-xs text-description">思考强度</Text>
        <Text testID="model-effort-value" class="shrink-0 text-xs font-medium text-title">{props.one().efforts[props.live() ?? props.one().effort]?.label ?? ""}</Text>
      </View>
      <If when={props.one().efforts.length > 1}>
        <View class="pt-0.5">
          <EffortSlider stops={props.one().efforts} index={props.one().effort} disabled={props.busy()} live={props.live}
            onCommit={async (index) => { const stop = props.one().efforts[index]; if (stop) await props.onChoose(withEffort(props.picker(), stop.id), true); }} />
        </View>
      </If>
    </View>
  );
}

function ModelFastRow(props: {
  fast: () => NonNullable<LevelOneView["fast"]>;
  picker: () => ThreadPicker;
  busy: () => boolean;
  onChoose: (choice: ModelChoice, explicitEffort?: boolean, field?: "fast") => Promise<void>;
}) {
  return (
    <View ref={touch("model-fast")} role="switch" testID="model-fast" accessibilityLabel="快速输出，更快，额度消耗更多" disabled={props.busy()}
      accessibilityState={{ checked: props.fast().on, disabled: props.busy() }} onPress={() => void props.onChoose(withFast(props.picker(), !props.fast().on), false, "fast")}
      class="flex-row items-center gap-3 border-t border-hairline py-2.5" style={{ minHeight: 56 }}>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-sm font-medium text-title">快速输出</Text>
        <Text class="text-[13px] leading-[18px] text-description">更快，额度消耗更多</Text>
      </View>
      <View class="shrink-0"><ToggleSwitch label="快速输出" checked={props.fast().on} disabled={props.busy()} onChange={(on) => void props.onChoose(withFast(props.picker(), on), false, "fast")} /></View>
    </View>
  );
}

function ModelOptionRow(props: {
  model: () => LevelTwoModel;
  highlight: ReturnType<typeof modelHighlight>;
  description: () => string | undefined;
  groupDisabled: () => boolean;
  busy: () => boolean;
  onChoose: (choice: ModelChoice) => Promise<void>;
}) {
  const id = `model-option:${props.model().id}`;
  const measure = touch(id);
  const selected = () => props.model().selected;
  const row = props.highlight.row(selected, selected);
  return (
    <View ref={(view) => { if (props.model().selected) view.reveal({ animated: false }); measure?.(view); }}
      onLayout={row.onLayout} role="button" testID={id} accessibilityLabel={props.model().name} disabled={props.groupDisabled() || props.busy()}
      accessibilityState={{ selected: props.model().selected, disabled: props.groupDisabled() }}
      onPress={() => void props.onChoose(props.model().choice)}
      class="min-h-12 flex-row items-center gap-2 rounded-xl px-2.5 py-2 active:bg-fill-weak"
      classList={{ "opacity-[.45]": props.groupDisabled() }}>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-sm font-medium text-title">{props.model().name}</Text>
        <If when={props.description()}>{line => <Text class="text-xs text-description">{line()}</Text>}</If>
      </View>
      <View class="shrink-0" style={{ opacity: row.check }}><Icon name="check" size={18} color={ink.title} /></View>
    </View>
  );
}

function ModelDefaultFallback(props: {
  fallback: () => NonNullable<LevelTwoGroup["useDefault"]>;
  busy: () => boolean;
  onChoose: (choice: ModelChoice) => Promise<void>;
}) {
  return (
    <View testID="model-default" class="px-4 py-3">
      <Text class="pb-2 text-[15px] text-description">这台机器尚未提供模型目录</Text>
      <View ref={touch("model-use-default")} role="button" testID="model-use-default" accessibilityLabel="使用默认模型"
        disabled={!props.fallback().allowed || props.busy()} accessibilityState={{ disabled: !props.fallback().allowed }}
        onPress={() => { if (props.fallback().allowed) void props.onChoose(props.fallback().choice); }}
        class="items-center justify-center rounded-full bg-fill active:bg-fill-strong" classList={{ "opacity-[.45]": !props.fallback().allowed }} style={{ minHeight: TOUCH }}>
        <Text class="text-base font-semibold text-title">使用默认模型</Text>
      </View>
    </View>
  );
}

function ModelList(props: {
  picker: () => ThreadPicker;
  recovery?: ModelSheetProps["recovery"];
  busy: () => boolean;
  tab: Signal<string>;
  onClose: () => void;
  onChoose: (choice: ModelChoice, explicitEffort?: boolean, field?: "fast") => Promise<void>;
}) {
  const groups = computed(() => levelTwo(props.picker()));
  const retryHost = () => {
    const machine = props.recovery?.machine();
    return codexProbeFailed(machine) ? machine : null;
  };
  const runtimes = segmentGlide(6, true);
  const highlight = modelHighlight();
  const active = () => groups().find(group => group.runtime === props.tab()) ?? groups()[0];
  const one = () => levelOne(props.picker());
  const live = signal<number | null>(null);
  const descriptions = computed(() => new Map(props.picker().catalogs.find(c => c.runtime === active()?.runtime)?.models.map(m => [m.id, m.description])));
  return (
    <View testID="model-level-one" class="min-h-0 shrink">
      <View class="flex-row items-center justify-between">
        <Text role="header" class="text-[15px] font-semibold text-title">选择模型</Text>
        <View ref={touch("model-done")} role="button" testID="model-done" accessibilityLabel="完成" onPress={props.onClose}
          class="items-end justify-center active:opacity-60" style={{ minWidth: TOUCH, minHeight: TOUCH }}>
          <Text class="text-[13px] font-medium text-description">完成</Text>
        </View>
      </View>
      <If when={retryHost()}>{host => <CodexProbeRetry store={props.recovery!.store} machine={host()} />}</If>
      <If when={groups().length > 0} else={<If when={!retryHost()}>
        <Text testID="model-loading" class="py-3 text-sm text-description">{props.picker().loading ? "正在读取模型…" : "暂无可用运行时"}</Text>
      </If>}>
        <Scroll horizontal scrollbar={false} class="shrink-0" contentClass="flex-row">
          <View role="radiogroup" accessibilityLabel="运行时" testID="model-runtimes" class="relative justify-center">
            <View class={`absolute left-0 right-0 h-9 ${runtimes.railClass}`} style={{ top: 4 }} />
            <View class="flex-row gap-0.5 px-0.5">
              <View class={runtimes.thumbClass} style={runtimes.style()} />
              <Each of={groups()} key={group => group.runtime}>{group => {
                const on = () => active()?.runtime === group().runtime;
                const id = `model-runtime:${group().runtime}`;
                const register = touch(id);
                const binding = runtimes.item(on);
                return (
                  <View ref={view => { if (on()) view.reveal({ animated: false }); register?.(view); }}
                    {...binding} testID={id} role="radio" accessibilityLabel={group().label} accessibilityState={{ checked: on() }}
                    onPress={() => { if (!on()) highlight.hide(); props.tab.set(group().runtime); }} class="shrink-0 justify-center" style={{ minWidth: TOUCH, height: TOUCH }}>
                    <View class="h-8 shrink-0 flex-row items-center justify-center gap-1.5 px-[11px]">
                      <RuntimeLogo runtime={group().runtime} size={14} testID={`model-logo:${group().runtime}`} />
                      <Text class={`shrink-0 text-[13px] ${segmentLabel(on())}`}>{group().label}</Text>
                    </View>
                  </View>
                );
              }}</Each>
            </View>
          </View>
        </Scroll>
        <If when={props.picker().switchReason}>{why => <Text testID="model-switch-reason" class="py-1 text-xs text-description">{why()}</Text>}</If>
        <Scroll {...asGroup} testID="model-list" accessibilityLabel="模型" class="min-h-0 shrink" contentClass="gap-2 py-2">
          <If when={active()}>{group => (
            <View class="relative" testID={`model-group:${group().label}`}>
              <View class="absolute top-0 rounded-xl bg-fill" style={highlight.style()} />
              <If when={group().reason}>{reason => <Text class="px-2 py-1 text-[13px] text-description">{reason()}</Text>}</If>
              <If when={group().loading}><Text testID="model-loading" class="px-2 py-3 text-sm text-description">正在读取模型…</Text></If>
              <Each of={group().models} key={model => `${model.choice.runtime}:${model.id}`}>{model =>
                <ModelOptionRow highlight={highlight} model={model} description={() => descriptions().get(model().id)} groupDisabled={() => group().disabled}
                  busy={props.busy} onChoose={props.onChoose} />
              }</Each>
              <If when={group().useDefault}>{fallback => <ModelDefaultFallback fallback={fallback} busy={props.busy} onChoose={props.onChoose} />}</If>
            </View>
          )}</If>
          <If when={active()?.runtime === one().runtime && !one().empty}>
            <View testID="model-settings">
              <If when={one().efforts.length > 0}>
                <ModelEffortSection one={one} picker={props.picker} busy={props.busy} live={live} onChoose={props.onChoose} />
              </If>
              <If when={one().fast}>{fast => <ModelFastRow fast={fast} picker={props.picker} busy={props.busy} onChoose={props.onChoose} />}</If>
            </View>
          </If>
          <If when={one().footnote}>{note => <Text testID="model-footnote" class="text-[13px] leading-[18px] text-description">{note()}</Text>}</If>
        </Scroll>
      </If>
    </View>
  );
}

function Handover(props: {
  confirmation: () => SwitchConfirmation;
  busy: () => boolean;
  onBack: () => void;
  onHandOver: (confirmation: SwitchConfirmation) => Promise<void>;
}) {
  const consent = () => { const profile = props.confirmation().profile; return profile && "sheet" in profile ? profile.sheet : undefined; };
  const blocked = () => { const profile = props.confirmation().profile; return profile && "blocked" in profile ? profile.blocked : undefined; };
  const Confirm = () => (
    <View ref={touch("model-switch-confirm")} role="button" testID="model-switch-confirm" accessibilityLabel={consent()?.confirm ?? "交接"} disabled={props.busy() || !!blocked()}
      accessibilityState={{ disabled: props.busy() || !!blocked() }} onPress={() => { if (!blocked()) void props.onHandOver(props.confirmation()); }}
      class="shrink-0 items-center justify-center rounded-full bg-primary active:bg-primary-pressed" classList={{ "opacity-[.45]": props.busy() || !!blocked() }} style={{ minHeight: TOUCH }}>
      <Text class="text-base font-semibold text-primary-foreground">{props.busy() ? "交接中…" : consent()?.confirm ?? "交接"}</Text>
    </View>
  );
  return (
    <View testID="model-switch" class="min-h-0 shrink gap-2">
      <NavBar title={`换到 ${runtimeShort(props.confirmation().choice.runtime)}`} onBack={props.onBack} />
      <Scroll class="min-h-0 shrink">
        <View class="gap-2">
          <Card>
            <View class="flex-row items-center gap-3 px-4 py-3" style={{ minHeight: 64 }}>
              <View class="shrink-0 items-center justify-center rounded-xl bg-fill" style={{ width: 36, height: 36 }}><RuntimeGlyph runtime={props.confirmation().choice.runtime} size={18} /></View>
              <View class="min-w-0 flex-1 gap-0.5">
                <Text testID="model-switch-name" class="text-[17px] font-semibold text-title">{props.confirmation().newName}</Text>
                <Text testID="model-switch-copy" class="text-[13px] leading-[18px] text-description">{props.confirmation().body}</Text>
              </View>
            </View>
          </Card>
          {/* A switch to DSH shows the consent in full, every time; 交接 then signs the switch with the profile. */}
          <If when={consent()} else={<If when={blocked()}>{(reason) =>
            <Text testID="model-switch-profile-blocked" class="px-1 text-[15px] leading-[22px] text-warning-fg">{reason()}</Text>}</If>}>
            {(sheet) => (
              <Card>
                <View testID="model-switch-profile" class="gap-1.5 px-4 py-3">
                  <Text class="text-[15px] font-semibold leading-[21px] text-title">{sheet().title}</Text>
                  <Text class="text-[14px] leading-5 text-body">{sheet().intro}</Text>
                  <Each of={sheet().lines}>{(line) => <Text class="text-[13px] leading-[18px] text-subtitle">{`· ${line()}`}</Text>}</Each>
                  <Text class="text-[12px] leading-4 text-description">{sheet().footer}</Text>
                </View>
              </Card>
            )}
          </If>
          <If when={!consent()}><Confirm /></If>
        </View>
      </Scroll>
      <If when={consent()}><Confirm /></If>
    </View>
  );
}

/** The sheet's content, without the sheet around it. */
export function ModelPanel(props: ModelSheetProps & { level: Signal<Level> }) {
  const level = props.level;
  const busy = signal(false);
  const error = signal<string | null>(null);
  const tab = signal<string>(props.picker().shown.runtime);
  const pending = () => { const now = level(); return now.kind === "confirm" ? now.confirmation : null; };

  effect(() => {
    const confirmation = pending(), picker = props.picker();
    if (confirmation && !busy() && !confirmationValid(confirmation, picker)) {
      untracked(() => level.set({ kind: "one" }));
    }
  });

  const run = async (change: () => void | Promise<void>): Promise<boolean> => {
    if (busy()) return false;
    busy.set(true);
    error.set(null);
    try {
      await change();
      return true;
    } catch {
      error.set(CHANGE_FAILED);
      return false;
    } finally {
      busy.set(false);
    }
  };
  /** Back one level (the sheet's escape does the same); from level 1 the sheet closes. */
  const back = () => {
    error.set(null);
    if (!stepBack(level)) props.onClose();
  };
  const choose = async (choice: ModelChoice, explicitEffort = false, field?: "fast") => {
    const decision = decideSelection(props.picker(), choice, field);
    if (decision.kind === "refuse") return;
    if (decision.kind === "confirm") {
      error.set(null);
      level.set({ kind: "confirm", confirmation: decision.confirmation });
      return;
    }
    await run(() => props.apply(choice, explicitEffort, field));
  };
  const handOver = async (confirmation: SwitchConfirmation) => {
    if (!props.switchRuntime) return;
    if (!confirmationValid(confirmation, props.picker())) {
      error.set("目标或模型目录已改变，请重新选择");
      level.set({ kind: "one" });
      return;
    }
    // Built again from the current picker at the press: the consent shown must still be what the writer offers now.
    const fresh = decideSelection(props.picker(), confirmation.choice);
    if (imeComposing() || fresh.kind !== "confirm") return;
    if (await run(() => props.switchRuntime!(confirmation.choice, confirmedProfile(fresh.confirmation)))) props.onClose();
  };

  return (
    <View testID="model-sheet" class="min-h-0 shrink">
      <If when={error()}>{(message) => <Text testID="model-error" role="alert" class="px-4 pb-2 pt-1 text-[15px] text-danger">{message()}</Text>}</If>
      <If when={level().kind === "one"}>
        <ModelList picker={props.picker} recovery={props.recovery} busy={busy} tab={tab} onClose={props.onClose} onChoose={choose} />
      </If>
      <If when={pending()}>
        {(confirmation) => <Handover confirmation={confirmation} busy={busy} onBack={back} onHandOver={handOver} />}
      </If>
    </View>
  );
}

/** One native sheet. Back cancels a handover before dismissing the model list. */
export function ModelSheetFrame(props: ModelSheetProps) {
  const level = signal<Level>({ kind: "one" });
  return (
    <Sheet open side="bottom" closeOnSwipe accessibilityLabel="模型" grabber grabberAccessibilityLabel="拖动关闭"
      grabberClass="mb-1 mt-1.5 h-[5px] w-9 self-center rounded-full bg-fill-strong"
      popupClass="max-h-[85%] rounded-t-[22px] border-t border-hairline bg-surface px-4"
      popupStyle={{ paddingBottom: Math.max(safeArea().bottom, 20) }} backdropClass="bg-overlay"
      onOpenChange={(event) => {
        if (event.open) return;
        if (event.reason === "cancel" && stepBack(level)) return;
        props.onClose();
      }}>
      <ModelPanel {...props} level={level} />
    </Sheet>
  );
}

/** The new-thread page's chip opens this: the machine's catalogs for the chosen project, and the remembered choice. */
export function ModelSheet(props: { env: MobileEnv }) {
  const { nav } = props.env;
  const session = newThreadSession(props.env);
  return (
    <ModelSheetFrame picker={session.modelPicker} recovery={{ store: props.env.store, machine: session.machine }}
      apply={(choice, explicit) => session.select(choice, explicit)} onClose={() => nav.dismiss()} />
  );
}

/** The open thread's composer opens this: the thread's own catalogs and settings, changed for the next message. */
export function ThreadModelSheet(props: { env: MobileEnv }) {
  const { store: s, nav } = props.env;
  const picker = () => storePicker(s);
  // The thread went away (or it cannot be read): there is nothing to show, so the sheet closes instead of staying up empty.
  effect(() => { if (!picker()) untracked(() => nav.dismiss()); });
  return (
    <If when={picker()}>
      {() => (
        <ModelSheetFrame picker={() => picker()!} recovery={{ store: s, machine: () => picker()?.machine }}
          apply={(choice, _explicit, field) => s.changeSettings(choice, field)} switchRuntime={(choice, profile) => s.switchRuntime(choice, profile)}
          onClose={() => nav.dismiss()} />
      )}
    </If>
  );
}
