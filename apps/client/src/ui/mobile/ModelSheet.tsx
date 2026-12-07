// The model sheet of Mobile-Composer, ONE component for the open thread's composer and the new-thread page, so the two cannot diverge.
// One sheet, three levels inside it (never stacked dialogs): 1 the current model, the effort stops and fast output; 2 选择模型, one card per
// runtime, pushed with a back button; 3 换到 X, the runtime change's confirmation and handoff. What is offered, selected and refused is
// `threadPicker.ts` (shared with the desktop, nsh-free); this file only draws it and holds the sheet's own state (level, busy, failure).
import { effect, type JSX, safeArea, Scroll, type Signal, signal, Text, token, untracked, View } from "nsh";
import { Sheet, Slider } from "nsh/base";
import { asGroup } from "../a11y";
import type { ModelChoice } from "../../models";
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
  /** Applies a choice to the next turn (an open thread) or to the draft of the new thread; rejects when it could not. */
  apply: (choice: ModelChoice, explicitEffort: boolean, field?: "fast") => void | Promise<void>;
  /** Changes the open thread's runtime once the person confirmed; absent where the runtime cannot be switched. */
  switchRuntime?: (choice: ModelChoice, profile?: ProfileId) => Promise<void>;
  onClose: () => void;
};

type Level = { kind: "one" } | { kind: "two" } | { kind: "three"; confirmation: SwitchConfirmation };

/** The runtime's mark in its series colour (the desktop's `RuntimeMark` at the sheet's size). */
export function RuntimeGlyph(props: { runtime: string; size?: number }) {
  const color = () => props.runtime === "Codex" ? token("series-codex") : props.runtime === "DSH" ? token("series-dsh")
    : props.runtime === "Antigravity" ? token("description") : token("series-claude");
  return <Icon name={props.runtime === "Codex" ? "hexagonDot" : props.runtime === "Antigravity" ? "prompt" : "asterisk"} size={props.size ?? 20} color={color()} />;
}

/** The effort as a discrete slider: exactly one stop per effort the catalog lists, drag snaps, a press on the track picks the stop under
 * it, and the choice is committed on release (not per stop). The draw is ours (the board's 28pt track, stops and knob); the nsh
 * `Slider` over it is the input and the screen reader's adjustable, with a 44pt touch height. */
function EffortSlider(props: { stops: { id: string; label: string }[]; index: number; disabled: boolean; live: Signal<number | null>; onCommit: (index: number) => Promise<void> }) {
  const width = signal(0);
  const dragging = props.live;
  const shown = () => dragging() ?? Math.max(0, props.index);
  const last = () => Math.max(1, props.stops.length - 1);
  const x = (i: number) => 14 + (i / last()) * Math.max(0, width() - 28);
  return (
    <View ref={touch("model-effort-slider")} testID="model-effort-slider" class="relative" style={{ height: TOUCH }} onLayout={({ bounds }) => width.set(bounds.size.width)}>
      <View class="absolute left-0 right-0 rounded-full bg-fill-medium" style={{ top: 8, height: 28 }} />
      <View class="absolute left-0 rounded-full bg-primary" style={{ top: 8, height: 28, width: x(shown()) + 14 }} />
      <Each of={props.stops.map((stop, i) => ({ id: stop.id, i }))} key={(stop) => stop.id}>
        {(stop) => (
          <View testID={`model-effort-stop:${stop().id}`} class="absolute rounded-full" classList={{ "bg-background opacity-[.55]": stop().i < shown(), "bg-description opacity-70": stop().i > shown(), "bg-transparent": stop().i === shown() }}
            style={{ top: 20, left: x(stop().i) - 2, width: 4, height: 4 }} />
        )}
      </Each>
      <View class="absolute rounded-full bg-surface shadow-md" style={{ top: 10, left: x(shown()) - 12, width: 24, height: 24 }} />
      <View class="absolute inset-0">
        <Slider min={0} max={last()} step={1} value={shown()} disabled={props.disabled} accessibilityLabel={`思考强度：${props.stops[shown()]?.label ?? ""}`}
          trackClass="justify-center" trackStyle={{ height: TOUCH, marginHorizontal: 0 }}
          indicatorClass="bg-transparent" indicatorStyle={{ height: 28, marginHorizontal: 14 }}
          rangeClass="bg-transparent" thumbClass="rounded-full bg-transparent" thumbStyle={{ width: 24, height: 24 }}
          onChange={({ value }) => dragging.set(Array.isArray(value) ? value[0]! : value)}
          onChangeEnd={({ value }) => {
            const index = Math.round(Array.isArray(value) ? value[0]! : value);
            if (index === props.index) { dragging.set(null); return; }
            // The knob stays where it was released until the change is answered; a refused one puts it back.
            dragging.set(index);
            void props.onCommit(index).finally(() => dragging.set(null));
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

/** One level back; false at level 1. */
function stepBack(level: Signal<Level>): boolean {
  const now = level();
  if (now.kind === "one") return false;
  level.set({ kind: now.kind === "three" ? "two" : "one" });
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
    <View class="px-4 pb-3.5 pt-3">
      <View class="flex-row items-baseline justify-between gap-2">
        <Text class="min-w-0 shrink text-[17px] text-title">思考强度</Text>
        <Text testID="model-effort-value" class="shrink-0 text-[17px] text-description">{props.one().efforts[props.live() ?? props.one().effort]?.label ?? ""}</Text>
      </View>
      <If when={props.one().efforts.length > 1}>
        <View class="pt-2">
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
      class="flex-row items-center gap-3 border-t border-hairline px-4 py-2.5" style={{ minHeight: 56 }}>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-[17px] text-title">快速输出</Text>
        <Text class="text-[13px] leading-[18px] text-description">更快，额度消耗更多</Text>
      </View>
      <View class="shrink-0"><ToggleSwitch label="快速输出" checked={props.fast().on} disabled={props.busy()} onChange={(on) => void props.onChoose(withFast(props.picker(), on), false, "fast")} /></View>
    </View>
  );
}

function ModelLevelOne(props: {
  one: () => LevelOneView;
  picker: () => ThreadPicker;
  busy: () => boolean;
  live: Signal<number | null>;
  onOpenPicker: () => void;
  onChoose: (choice: ModelChoice, explicitEffort?: boolean, field?: "fast") => Promise<void>;
}) {
  return (
    <Scroll testID="model-level-one" class="min-h-0 shrink">
      <Card>
        <View accessible ref={touch("model-current")} role={props.one().canPick ? "button" : undefined} testID="model-current"
          accessibilityLabel={`${props.one().name}，${props.one().runtimeLabel}`} accessibilityHint={props.one().canPick ? "选择模型" : undefined}
          onPress={props.one().canPick ? props.onOpenPicker : undefined}
          class="flex-row items-center gap-3 px-4 py-2.5 active:bg-fill-weak" style={{ minHeight: 64 }}>
          <View class="shrink-0 items-center justify-center rounded-xl bg-fill" style={{ width: 36, height: 36 }}><RuntimeGlyph runtime={props.one().runtime} size={18} /></View>
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="text-[17px] font-semibold text-title">{props.one().name}</Text>
            <Text class="text-[13px] leading-[18px] text-description">{props.one().runtimeLabel}</Text>
          </View>
          <If when={props.one().canPick}><View class="shrink-0"><Icon name="chevronRight" size={16} color={ink.description} /></View></If>
        </View>
      </Card>
      <If when={!props.one().empty}>
        <Card testID="model-settings">
          <If when={props.one().efforts.length > 0}>
            <ModelEffortSection one={props.one} picker={props.picker} busy={props.busy} live={props.live} onChoose={props.onChoose} />
          </If>
          <If when={props.one().fast}>
            {(fast) => <ModelFastRow fast={fast} picker={props.picker} busy={props.busy} onChoose={props.onChoose} />}
          </If>
        </Card>
      </If>
      <If when={props.one().footnote}>{(note) => <Text testID="model-footnote" class="px-4 pb-1 text-[13px] leading-[18px] text-description">{note()}</Text>}</If>
    </Scroll>
  );
}

function ModelOptionRow(props: {
  model: () => LevelTwoModel;
  index: () => number;
  groupDisabled: () => boolean;
  busy: () => boolean;
  onChoose: (choice: ModelChoice) => Promise<void>;
}) {
  const id = `model-option:${props.model().id}`;
  const measure = touch(id);
  return (
    <View ref={(view) => { if (props.model().selected) view.reveal({ animated: false }); measure?.(view); }}
      role="button" testID={id} accessibilityLabel={props.model().name} disabled={props.groupDisabled() || props.busy()}
      accessibilityState={{ selected: props.model().selected, disabled: props.groupDisabled() }}
      onPress={() => void props.onChoose(props.model().choice)}
      class="flex-row items-center gap-3 px-4 py-2.5 active:bg-fill-weak"
      classList={{ "border-t border-hairline": props.index() > 0, "opacity-[.45]": props.groupDisabled() }} style={{ minHeight: TOUCH }}>
      <Text class="min-w-0 flex-1 text-[17px] text-title" classList={{ "font-semibold": props.model().selected }}>{props.model().name}</Text>
      <If when={props.model().selected}><View class="shrink-0"><Icon name="check" size={18} color={ink.title} /></View></If>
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

function ModelGroupSection(props: {
  group: () => LevelTwoGroup;
  busy: () => boolean;
  onChoose: (choice: ModelChoice) => Promise<void>;
}) {
  return (
    <View testID={`model-group:${props.group().label}`}>
      <Text role="header" class="px-4 pb-1.5 pt-0.5 text-[13px] leading-[18px] text-description">{props.group().label}</Text>
      <If when={props.group().reason}>{(reason) => <Text testID={`model-unavailable:${props.group().label}`} class="px-4 pb-2 text-[13px] leading-[18px] text-description">{reason()}</Text>}</If>
      <Card>
        <View>
          <If when={props.group().loading}>
            <Text testID="model-loading" class="px-4 py-3 text-[15px] text-description">正在读取模型…</Text>
          </If>
          <Each of={props.group().models} key={(model) => model.id}>
            {(model, i) => <ModelOptionRow model={model} index={i} groupDisabled={() => props.group().disabled} busy={props.busy} onChoose={props.onChoose} />}
          </Each>
          <If when={props.group().useDefault}>
            {(fallback) => <ModelDefaultFallback fallback={fallback} busy={props.busy} onChoose={props.onChoose} />}
          </If>
        </View>
      </Card>
    </View>
  );
}

function ModelLevelTwo(props: {
  picker: () => ThreadPicker;
  busy: () => boolean;
  onBack: () => void;
  onChoose: (choice: ModelChoice) => Promise<void>;
}) {
  return (
    <View class="min-h-0 shrink" testID="model-level-two">
      <NavBar title="选择模型" onBack={props.onBack} />
      <If when={props.picker().switchReason}>{(why) => <Text testID="model-switch-reason" class="px-4 pb-2 text-[13px] leading-[18px] text-description">{why()}</Text>}</If>
      <Scroll {...asGroup} testID="model-list" accessibilityLabel="模型" class="min-h-0 shrink">
        <If when={props.picker().loading && props.picker().catalogs.length === 0}>
          <Text testID="model-loading" class="px-4 py-3 text-[15px] text-description">正在读取模型…</Text>
        </If>
        <Each of={levelTwo(props.picker())} key={(group) => group.runtime}>
          {(group) => <ModelGroupSection group={group} busy={props.busy} onChoose={props.onChoose} />}
        </Each>
      </Scroll>
    </View>
  );
}

function ModelLevelThree(props: {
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
  /** The effort under the finger while it drags: shown at once, committed only on release. */
  const live = signal<number | null>(null);
  const one = () => levelOne(props.picker());
  const three = () => { const now = level(); return now.kind === "three" ? now.confirmation : null; };

  effect(() => {
    const confirmation = three(), picker = props.picker();
    if (confirmation?.profile && !busy() &&
        (confirmation.contextKey !== picker.contextKey || confirmation.from !== picker.current.runtime)) {
      untracked(() => level.set({ kind: "two" }));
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
      level.set({ kind: "three", confirmation: decision.confirmation });
      return;
    }
    if (await run(() => props.apply(choice, explicitEffort, field)) && level().kind === "two") level.set({ kind: "one" });
  };
  const handOver = async (confirmation: SwitchConfirmation) => {
    if (!props.switchRuntime) return;
    if (!confirmationValid(confirmation, props.picker())) {
      error.set("目标或模型目录已改变，请重新选择");
      level.set({ kind: "two" });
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
        <ModelLevelOne one={one} picker={props.picker} busy={busy} live={live}
          onOpenPicker={() => { error.set(null); level.set({ kind: "two" }); }} onChoose={choose} />
      </If>
      <If when={level().kind === "two"}>
        <ModelLevelTwo picker={props.picker} busy={busy} onBack={back} onChoose={choose} />
      </If>
      <If when={three()}>
        {(confirmation) => <ModelLevelThree confirmation={confirmation} busy={busy} onBack={back} onHandOver={handOver} />}
      </If>
    </View>
  );
}

/** The bottom sheet around `ModelPanel`: a grabber, no title; swipe, the backdrop and the screen reader's escape close it (on a deeper
 * level the escape goes back one level first, as the back button does). */
export function ModelSheetFrame(props: ModelSheetProps) {
  const level = signal<Level>({ kind: "one" });
  return (
    <Sheet open side="bottom" closeOnSwipe accessibilityLabel="模型" grabber grabberAccessibilityLabel="拖动关闭"
      grabberClass="mb-1 mt-1.5 h-[5px] w-9 self-center rounded-full bg-fill-strong"
      popupClass="max-h-[85%] rounded-t-[20px] bg-background px-4"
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
    <ModelSheetFrame picker={session.modelPicker} apply={(choice, explicit) => session.select(choice, explicit)} onClose={() => nav.dismiss()} />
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
        <ModelSheetFrame picker={() => picker()!} apply={(choice, _explicit, field) => s.changeSettings(choice, field)} switchRuntime={(choice, profile) => s.switchRuntime(choice, profile)}
          onClose={() => nav.dismiss()} />
      )}
    </If>
  );
}
