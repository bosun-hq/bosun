// The design's shared vocabulary (Desktop-Thread / Desktop-Subtask-States boards, canvas v25):
// `.btn`, `.icon-btn`, `.badge`, `.task`, `.task-foot` and `.chip`, in theme.json's tokens.
import { Checkbox as NativeCheckbox, type CheckboxProps } from "nsh/base";
import { cleanup, Clipboard, createAnimatedValue, effect, Image, type JSX, reduceMotion, signal, Text, token, type TouchPoint, View, type ViewRef } from "nsh";
import { asGroup } from "./a11y";
import { animateTo, followValue, MOTION } from "./motion";
import { runtimeByLabel, seriesOf, tileClasses, tileGlyph } from "../data/runtime-registry";
import type { PressProps } from "./decisionGuard";
import arrowUp from "../../assets/icons/arrow-up.svg";
import asterisk from "../../assets/icons/asterisk.svg";
import hexagonDot from "../../assets/icons/hexagon-dot.svg";
import branch from "../../assets/icons/branch.svg";
import chevronDown from "../../assets/icons/chevron-down.svg";
import chevronLeft from "../../assets/icons/chevron-left.svg";
import chevronRight from "../../assets/icons/chevron-right.svg";
import download from "../../assets/icons/download.svg";
import edit from "../../assets/icons/edit.svg";
import folder from "../../assets/icons/folder.svg";
import lock from "../../assets/icons/lock.svg";
import monitor from "../../assets/icons/monitor.svg";
import laptop from "../../assets/icons/laptop.svg";
import server from "../../assets/icons/server.svg";
import panelLeft from "../../assets/icons/panel-left.svg";
import panelRight from "../../assets/icons/panel-right.svg";
import panelBottom from "../../assets/icons/panel-bottom.svg";
import details from "../../assets/icons/details.svg";
import plus from "../../assets/icons/plus.svg";
import refresh from "../../assets/icons/refresh.svg";
import prompt from "../../assets/icons/prompt.svg";
import search from "../../assets/icons/search.svg";
import settings from "../../assets/icons/settings.svg";
import shield from "../../assets/icons/shield.svg";
import shieldOff from "../../assets/icons/shield-off.svg";
import stop from "../../assets/icons/stop.svg";
import terminal from "../../assets/icons/terminal.svg";
import usage from "../../assets/icons/usage.svg";
import users from "../../assets/icons/users.svg";
import x from "../../assets/icons/x.svg";
import globe from "../../assets/icons/globe.svg";
import play from "../../assets/icons/play.svg";
import help from "../../assets/icons/help.svg";
import list from "../../assets/icons/list.svg";
import key from "../../assets/icons/key.svg";
import check from "../../assets/icons/check.svg";
import spinner from "../../assets/icons/spinner.svg";
import alert from "../../assets/icons/alert.svg";
import offline from "../../assets/icons/offline.svg";
import stopCircle from "../../assets/icons/stop-circle.svg";
import external from "../../assets/icons/external.svg";
import maximize2 from "../../assets/icons/maximize-2.svg";
import minimize2 from "../../assets/icons/minimize-2.svg";
import eye from "../../assets/icons/eye.svg";
import eyeOff from "../../assets/icons/eye-off.svg";
import spinnerTrack from "../../assets/icons/spinner-track.svg";
import spinnerArc from "../../assets/icons/spinner-arc.svg";
import file from "../../assets/icons/file.svg";
import diff from "../../assets/icons/diff.svg";
import pullRequest from "../../assets/icons/pull-request.svg";
import link from "../../assets/icons/link.svg";
import smartphone from "../../assets/icons/smartphone.svg";
import sideChat from "../../assets/icons/side-chat.svg";
import terminalPrompt from "../../assets/icons/terminal-prompt.svg";


import cpu from "../../assets/icons/cpu.svg";

import bulb from "../../assets/icons/bulb.svg";

import sliders from "../../assets/icons/sliders.svg";
import filter from "../../assets/icons/filter.svg";

import arrowRight from "../../assets/icons/arrow-right.svg";

import wifiOff from "../../assets/icons/wifi-off.svg";

const icons = {
  wifiOff,
  arrowRight,
  sliders,
  filter,
  bulb,
  cpu,
  file,
  diff,
  pullRequest,
  link,
  smartphone,
  sideChat,
  terminalPrompt,
  globe,
  play,
  help,
  list,
  key,
  check,
  spinner,
  alert,
  offline,
  stopCircle,
  external,
  maximize2,
  minimize2,
  eye,
  eyeOff,
  spinnerTrack,
  spinnerArc,
  arrowUp,
  asterisk,
  hexagonDot,
  branch,
  chevronDown,
  chevronLeft,
  chevronRight,
  download,
  edit,
  folder,
  lock,
  monitor,
  laptop,
  server,
  panelLeft,
  panelRight,
  panelBottom,
  details,
  plus,
  refresh,
  prompt,
  search,
  settings,
  shield,
  shieldOff,
  stop,
  terminal,
  usage,
  users,
  x,
};
export type IconName = keyof typeof icons;

/** Resolve icon tints in the active theme rather than freezing the light palette. */
export const ink = {
  get title() { return token("title"); },
  get subtitle() { return token("subtitle"); },
  get description() { return token("description"); },
  get helper() { return token("helper"); },
  get onPrimary() { return token("primary-foreground"); },
  get codex() { return token("series-codex"); },
  get claude() { return token("series-claude"); },
  get dsh() { return token("series-dsh"); },
  get success() { return token("success"); },
  get successFg() { return token("success-fg"); },
  get infoFg() { return token("info-fg"); },
  get warningFg() { return token("warning-fg"); },
  get danger() { return token("danger"); },
};

export function Icon(props: { name: IconName; size?: number; color?: string; decorative?: boolean }) {
  const size = props.size ?? 16;
  return <Image accessibilityElementsHidden={props.decorative} importantForAccessibility={props.decorative ? "no" : undefined} src={icons[props.name]} style={{ width: size, height: size, tintColor: props.color ?? token("subtitle") }} />;
}

/** The launch spinner: a faint ring with a quarter arc turning on it. */
export function Spinner(props: { size?: number; color?: string; trackColor?: string }) {
  const size = props.size ?? 18;
  return (
    <View style={{ width: size, height: size }}>
      <View style={{ opacity: props.trackColor ? 0.28 : 1 }}>
        <Icon name="spinnerTrack" size={size} color={props.trackColor ?? token("border")} />
      </View>
      <View class="absolute left-0 top-0" classList={{ "animate-spin": !reduceMotion() }} style={{ width: size, height: size }}>
        <Icon name="spinnerArc" size={size} color={props.color ?? token("title")} />
      </View>
    </View>
  );
}

export function Dot(props: { color: string; size?: number; label?: string; testID?: string }) {
  const size = props.size ?? 6;
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.label}
      class={`rounded-full ${props.color}`}
      style={{ width: size, height: size, flexShrink: 0 }}
    />
  );
}

/** Series color of a runtime: Codex blue, Claude orange (data/runtime-registry.ts). */
export function seriesColor(runtime: string): string {
  return seriesOf(runtime)?.dot ?? "bg-description";
}

/** A runtime's series color as a hex value (icon tints). */
export function seriesInk(runtime: string): string {
  return token(seriesOf(runtime)?.ink ?? "description");
}

export type TileStatus = "waiting" | "running" | "new" | null;
const tileStatusClass: Record<Exclude<TileStatus, null>, string> = {
  waiting: "bg-warning",
  running: "bg-success",
  new: "bg-series-codex",
};

/** `.tile`: an 18pt runtime tile (series color at 14 %, a prompt glyph) with a corner status dot.
 * `size` draws a smaller tile (the status bar's 14pt); `brand` swaps the prompt glyph for the runtime's own
 * (an asterisk for Claude, a hexagon for Codex). */
export function RuntimeTile(props: { runtime: string; status?: TileStatus; size?: number; brand?: boolean; label?: string; statusTestID?: string }) {
  const size = () => props.size ?? 18;
  const mark = () => props.brand ? runtimeByLabel(props.runtime)?.mark : undefined;
  const glyph = (): IconName => !props.brand ? "prompt" : tileGlyph(props.runtime);
  return (
    <View accessibilityLabel={props.label} class="items-center justify-center" style={{ width: size(), height: size(), borderRadius: size() <= 14 ? 4 : 6 }}
      classList={mark() ? { [mark()!.tile]: true } : tileClasses(props.runtime)}>
      <Icon name={glyph()} size={Math.round(size() * 0.67)} color={mark() ? token(mark()!.color) : seriesInk(props.runtime)} />
      <If when={props.status}>
        {(st) => (
          <View
            testID={props.statusTestID}
            accessibilityLabel={st() === "waiting" ? "等你处理" : st() === "running" ? "运行中" : "新结果"}
            // A 7pt dot with a 2pt ring of the background, 3pt past the corner.
            class={`absolute rounded-full border-2 border-background ${tileStatusClass[st()]}`}
            style={{ width: 11, height: 11, right: -5, top: -5 }}
          />
        )}
      </If>
    </View>
  );
}

export type ButtonVariant = "primary" | "secondary" | "tertiary" | "danger";

const btnClass: Record<ButtonVariant, string> = {
  primary: "bg-primary hover:bg-primary-hover active:bg-primary-pressed",
  secondary: "bg-fill hover:bg-fill-medium active:bg-fill-strong",
  tertiary: "hover:bg-fill-weak active:bg-fill",
  // The confirm button of a dialog whose action is hard to undo: the only red in it.
  danger: "bg-danger hover:opacity-90 active:opacity-80",
};
const btnText: Record<ButtonVariant, string> = {
  primary: "text-primary-foreground",
  secondary: "text-title",
  tertiary: "text-subtitle",
  danger: "text-primary-foreground",
};

/** Press feedback stays separate from the decision guards' raw touch events. */
export function buttonPress() {
  const scale = createAnimatedValue(1);
  return {
    scale,
    onPressDown: () => { void animateTo(scale, 0.98, MOTION.instant); },
    onPressUp: () => { void animateTo(scale, 1, MOTION.instant); },
  };
}

/** Move only the thumb. Its native active state stretches it toward the other end. */
export function switchPosition(checked: () => boolean, travel: number) {
  return followValue(() => checked() ? travel : 0, MOTION.standard);
}

/** `.btn`: a 32pt pill, 14pt medium text, with a keyboard focus ring. */
export function Button(props: {
  label: string;
  onPress?: () => void;
  variant?: ButtonVariant;
  touch?: boolean;
  minWidth?: number;
  accessibilityLabel?: string;
  /** 28pt tall, for inline forms. */
  compact?: boolean;
  leading?: JSX.Element;
  trailing?: IconName;
  testID?: string;
  disabled?: boolean;
  busy?: boolean;
  /** `.wide`: stretches to the container (a dialog's main action). */
  wide?: boolean;
  /** A quiet key hint after the label ("⏎"), shown only while there is one. */
  hint?: string;
  /** A decision's handlers (`decisionGuard().press`), which replace `onPress`. */
  press?: PressProps;
  /** The button's own view and layout event, for a guard that measures it (`decisionGuard().rowRef` / `.onLayout`). */
  viewRef?: (view: ViewRef | null | undefined) => void;
  onLayout?: () => void;
  onMeasure?: (width: number) => void;
  onFocus?: () => void;
  onBlur?: () => void;
}) {
  const v = () => props.variant ?? "secondary";
  const feedback = buttonPress();
  const blocked = () => !!props.disabled || !!props.busy;
  const idleWidth = signal<number | undefined>(undefined);
  return (
    <View
      ref={props.viewRef}
      onLayout={props.busy === undefined && !props.onMeasure ? props.onLayout : ({ bounds }) => {
        props.onMeasure?.(bounds.size.width);
        if ((!props.busy || idleWidth() === undefined) && bounds.size.width) idleWidth.set(bounds.size.width);
        props.onLayout?.();
      }}
      role="button"
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      disabled={blocked()}
      accessibilityState={{ disabled: blocked(), busy: !!props.busy }}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
      onPressDown={feedback.onPressDown}
      onPressUp={feedback.onPressUp}
      onPress={(e) => { if (blocked()) return; if (props.press) props.press.onPress(e); else props.onPress?.(); }}
      onTouchStart={() => props.press?.onTouchStart()}
      onTouchEnd={() => props.press?.onTouchEnd()}
      onTouchCancel={() => props.press?.onTouchCancel()}
      class={`flex-row items-center justify-center gap-1.5 rounded-full ${props.touch ? "h-11 px-3" : props.compact ? "h-7 px-3" : "h-8 px-3.5"} ${props.wide ? "self-stretch" : ""} ${btnClass[v()]}`}
      classList={{ "opacity-[.45]": (!!props.disabled && !props.busy) || !!props.press?.dim() }}
      style={{ minWidth: props.busy && !props.wide ? idleWidth() ?? props.minWidth : props.minWidth, scale: feedback.scale }}
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
    >
      <If when={props.busy} else={props.leading}>
        <Spinner size={16} color={token(v() === "primary" || v() === "danger" ? "primary-foreground" : "title")} />
      </If>
      <Text class={`text-sm font-medium ${btnText[v()]}`}>{props.label}</Text>
      <If when={!props.busy}>
        <If when={props.hint}>{(hint) => <Text testID={props.testID && `${props.testID}:hint`} class={`font-mono text-[11px] opacity-60 ${btnText[v()]}`}>{hint()}</Text>}</If>
        <If when={props.trailing}>{(t) => <Icon name={t()} size={14} color={token(v() === "primary" || v() === "danger" ? "primary-foreground" : "subtitle")} />}</If>
      </If>
    </View>
  );
}

/** Keep native keyboard and mixed-state accessibility semantics. */
export function Checkbox(props: CheckboxProps) {
  const opacity = followValue(() => props.indeterminate || props.checked ? 1 : 0, 140);
  cleanup(() => opacity.stop());
  return <NativeCheckbox {...props}
    focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("focus") }}
    indicatorClass="h-4 w-4 items-center justify-center rounded-[4px] border border-input checked:border-primary checked:bg-primary indeterminate:border-primary indeterminate:bg-primary"
    indicator={<View class="items-center justify-center" style={{ opacity }}>
      <If when={props.indeterminate} else={<Icon name="check" size={12} color={ink.onPrimary} />}>
        <View class="h-0.5 w-2.5 rounded-full bg-primary-foreground" />
      </If>
    </View>} />;
}

/** Read sensitive drafts only on press. Never carry feedback over to a recycled row. */
export function CopyButton(props: {
  text: string | (() => Promise<string | undefined>);
  inline?: boolean;
  label?: string;
  accessibilityLabel?: string;
  testID?: string;
  variant?: ButtonVariant;
  compact?: boolean;
  touch?: boolean;
  disabled?: boolean;
  onCopying?: (busy: boolean) => void;
}) {
  const feedback = signal<"copied" | "failed" | undefined>(undefined);
  const pending = signal(false);
  const width = signal(0);
  let disposed = false;
  cleanup(() => { disposed = true; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  effect(() => {
    void props.testID;
    void props.text;
    feedback.set(undefined);
    cleanup(() => {
      generation++;
      clearTimeout(timer);
    });
  });
  const copy = async () => {
    if (pending() || props.disabled) return;
    const attempt = generation;
    pending.set(true);
    props.onCopying?.(true);
    try {
      const text = typeof props.text === "string" ? props.text : await props.text();
      if (attempt !== generation || text === undefined) return;
      await Clipboard.writeText(text);
      if (attempt === generation) feedback.set("copied");
    } catch {
      if (attempt === generation) feedback.set("failed");
    } finally {
      if (!disposed) pending.set(false);
      props.onCopying?.(false);
      if (attempt === generation) {
        clearTimeout(timer);
        timer = setTimeout(() => feedback.set(undefined), 1400);
      }
    }
  };
  const label = () => feedback() === "copied" ? "已复制" : feedback() === "failed" ? "复制失败" : props.label ?? "复制";
  const accessible = () => feedback() ? label() : props.accessibilityLabel ?? label();
  // Inline command rows use a smaller type size and a quiet touch target.
  if (props.inline) return <View role="button" testID={props.testID} accessibilityLabel={accessible()}
    onPress={copy} disabled={props.disabled || pending()}
    class="shrink-0 items-center justify-center rounded-lg px-2.5 hover:bg-fill active:bg-fill-strong"
    classList={{ "h-7": !props.touch, "h-11": props.touch, "flex-row gap-1": feedback() === "copied" }}
    onLayout={({ bounds }) => { if (!feedback()) width.set(Math.max(bounds.size.width, props.touch ? 78 : 76)); }}
    style={width() ? { minWidth: width() } : undefined}
    focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 1, outlineColor: token("ring") }}>
    <If when={feedback() === "copied"}><Icon name="check" size={12} color={ink.title} /></If>
    <Text class="font-medium text-title" classList={{ "text-xs": !props.touch, "text-[13px]": props.touch }}>{label()}</Text>
  </View>;
  return <Button testID={props.testID} variant={props.variant} compact={props.compact} touch={props.touch}
    disabled={props.disabled || pending()} onPress={copy}
    minWidth={Math.max(props.compact || props.touch ? 88 : 92, width())}
    onMeasure={size => { if (!feedback()) width.set(size); }}
    accessibilityLabel={accessible()}
    leading={<If when={feedback() === "copied"}><Icon name="check" size={14} color={ink.subtitle} /></If>}
    label={label()} />;
}

/** `.icon-btn`: a 32pt circle (or a 28pt rounded square for toolbar toggles) with a label. */
export function IconButton(props: {
  icon: IconName;
  label: string;
  onPress?: () => void;
  testID?: string;
  /** "fill" is the stop button's background, "primary" the send button's. */
  tone?: "plain" | "fill" | "primary";
  /** A toolbar toggle: 28pt, radius 8, `--fill` while pressed. */
  toggle?: boolean;
  pressed?: boolean;
  disabled?: boolean;
  busy?: boolean;
  size?: number;
  /** Expand touch/pointer hit target without changing visual size. */
  hitSlop?: { top?: number; bottom?: number; left?: number; right?: number };
  /** A small, quiet glyph (14pt, description colour) for a panel's header strip, as the boards draw + ⤢ ×. */
  quiet?: boolean;
}) {
  const tone = () => props.tone ?? "plain";
  const feedback = buttonPress();
  const blocked = () => !!props.disabled || !!props.busy;
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.toggle ? !!props.pressed : undefined, busy: !!props.busy, disabled: blocked() }}
      disabled={blocked()}
      desktop={{ windowDrag: false }}
      hitSlop={props.hitSlop}
      onPressDown={feedback.onPressDown}
      onPressUp={feedback.onPressUp}
      onPress={() => { if (!blocked()) props.onPress?.(); }}
      class={`items-center justify-center ${props.toggle ? "h-7 w-7 rounded-lg" : "h-8 w-8 rounded-full"}`}
      classList={{
        "bg-fill": tone() === "fill" || !!props.pressed,
        "bg-primary hover:bg-primary-hover active:bg-primary-pressed": tone() === "primary",
        "hover:bg-fill-weak active:bg-fill": tone() === "plain" && !props.pressed,
        "hover:bg-fill-medium active:bg-fill-strong": tone() === "fill" || !!props.pressed,
      }}
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
      style={{ ...(props.size ? { width: props.size, height: props.size } : {}), scale: feedback.scale }}
    >
      <If when={props.busy} else={
        <Icon name={props.icon} size={props.quiet ? 14 : props.toggle ? 15 : 16}
          color={token(tone() === "primary" ? "primary-foreground" : props.quiet ? "description" : "subtitle")} />
      }>
        <Spinner size={16} color={token(tone() === "primary" ? "primary-foreground" : "subtitle")} />
      </If>
    </View>
  );
}

export type Tone = "warning" | "success" | "info" | "danger" | "neutral" | "muted";

const badgeClass: Record<Tone, [string, string]> = {
  warning: ["bg-warning-bg", "text-warning-fg"],
  success: ["bg-success-bg", "text-success-fg"],
  info: ["bg-info-bg", "text-info-fg"],
  danger: ["bg-danger-bg", "text-danger"],
  neutral: ["bg-fill", "text-subtitle"],
  muted: ["bg-fill-weak", "text-description"],
};

/** `.badge`: a 22pt status pill. */
export function Badge(props: { text: string; tone: Tone; testID?: string }) {
  return (
    <View testID={props.testID} class={`h-[22px] shrink-0 flex-row items-center rounded-full px-2 ${badgeClass[props.tone][0]}`}>
      <Text class={`text-xs font-semibold ${badgeClass[props.tone][1]}`}>{props.text}</Text>
    </View>
  );
}

/** `.chip`: a 26pt pill, optionally with a remove button. */
export function Chip(props: {
  children: JSX.Element;
  onRemove?: () => void;
  removeLabel?: string;
  onPress?: () => void;
  testID?: string;
}) {
  return (
    <View
      testID={props.testID}
      role={props.onPress ? "button" : undefined}
      onPress={props.onPress}
      class="h-[26px] min-w-0 max-w-full flex-row items-center gap-1.5 overflow-hidden rounded-full bg-fill-weak pl-2.5"
      classList={{
        "pr-1": !!props.onRemove,
        "pr-2.5": !props.onRemove,
        "hover:bg-fill active:bg-fill-medium": !!props.onPress,
      }}
      focusVisibleStyle={props.onPress ? { outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") } : undefined}
    >
      {props.children}
      <If when={props.onRemove}>
        <View
          role="button"
          accessibilityLabel={props.removeLabel ?? "移除"}
          onPress={() => props.onRemove?.()}
          class="h-5 w-5 items-center justify-center rounded-full active:bg-fill"
        >
          <Icon name="x" size={12} />
        </View>
      </If>
    </View>
  );
}

const ringClass: Record<Tone, string> = {
  warning: "border-warning-border",
  info: "border-info-border",
  danger: "border-danger-border",
  success: "border-hairline",
  neutral: "border-hairline",
  muted: "border-hairline",
};

/** Whether a touch went down on `view` itself (its padding, the gaps between its children) and not on a child of it: a touch
 * reports where it landed in the view it hit, so on the view itself that is its position in the view as measured; on a child it is
 * not, because the children sit inside the padding. Touch handlers bubble, so this is how a container tells its own blank from a
 * control inside it. */
async function touchedSelf(view: ViewRef | undefined, e: TouchPoint): Promise<boolean> {
  const where = await view?.measure();
  return !!where && Math.abs(e.pageX - where.pagePosition.x - e.locationX) < 1 && Math.abs(e.pageY - where.pagePosition.y - e.locationY) < 1;
}

/** `.task` + `.task-foot`: subtask and approval cards. */
export function TaskCard(props: {
  testID?: string;
  label?: string;
  /** Ring tone: attention states (warning, info, danger) ring in their color. */
  ring: Tone;
  outline?: string;
  series?: string;
  /** A 22pt icon tile instead of the series dot (interaction cards). */
  icon?: IconName;
  header: JSX.Element;
  badge: JSX.Element;
  /** A touch on the header row. A raw touch, not a press handler (a view that takes presses is one accessibility element); the header
   * holds no control, so every touch on it counts. */
  onHeaderTouch?: () => void;
  /** A touch on the card's own blank body (its padding and the gaps between its children), not on a text, button or field in it. */
  onBlankTouch?: () => void;
  /** The body's test id, so a test can put a finger on the body itself. */
  bodyTestID?: string;
  children: JSX.Element;
  /** `active` is a color: the card is shown beside the thread, so the footer says so in that color. */
  foot?: { label: string; meta?: string | JSX.Element; onPress?: () => void; testID?: string; active?: string } | null;
  /** The card takes the keyboard focus when `at` turns non-zero ("下一个等你处理的事项" asked for it), then calls `done`. The
   * focused card body presses nothing: its buttons act only once the person moves the focus onto them. */
  focusRequest?: { at: () => number; done: () => void };
}) {
  let body: ViewRef | undefined;
  let card: ViewRef | undefined;
  // Once asked, the card stays focusable while it is shown, so the focus it took is not dropped when the request is cleared.
  const focusable = signal(false);
  effect(() => {
    if (!props.focusRequest?.at()) return;
    focusable.set(true);
    requestAnimationFrame(() => {
      card?.focus();
      props.focusRequest?.done();
    });
  });
  return (
    <View {...asGroup}
      ref={(ref) => { card = ref; }}
      focusable={focusable() ? true : undefined}
      focusVisibleStyle={props.focusRequest ? { outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") } : undefined}
      testID={props.testID}
      accessibilityLabel={props.label}
      class={`overflow-hidden rounded-2xl border bg-surface shadow-xs ${ringClass[props.ring]}`}
      style={props.outline ? { borderColor: props.outline } : undefined}
    >
      <View onTouchStart={props.onHeaderTouch ? () => props.onHeaderTouch?.() : undefined} class="flex-row items-center gap-2 px-4 pt-3">
        <If when={props.icon} else={<View class="shrink-0"><Dot color={props.series ?? "bg-description"} size={8} /></View>}>
          {(icon) => (
            <View class="h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[7px] bg-fill">
              <Icon name={icon()} size={14} />
            </View>
          )}
        </If>
        <View class="min-w-0 flex-1 flex-row items-center overflow-hidden">{props.header}</View>
        {props.badge}
      </View>
      <View ref={(ref) => { body = ref; }} testID={props.bodyTestID} class="gap-2.5 px-4 pb-3.5 pt-2"
        onTouchStart={props.onBlankTouch ? (e) => { void touchedSelf(body, e).then((own) => { if (own) props.onBlankTouch?.(); }).catch(() => {}); } : undefined}>{props.children}</View>
      <If when={props.foot}>
        {(foot) => (
          <View
            role="link"
            testID={foot().testID}
            onPress={() => foot().onPress?.()}
            class="h-10 flex-row items-center gap-1.5 border-t border-hairline px-4 active:bg-fill-weak"
          >
            <If when={foot().active}>{(color) => <Icon name="panelRight" size={14} color={color()} />}</If>
            <Text class="flex-1 text-[13px] text-subtitle" style={foot().active ? { color: foot().active! } : undefined}>{foot().label}</Text>
            {/* A string is plain text; an element (a ticking clock) draws itself. */}
            <If when={foot().meta}>{(m) => typeof m() === "string" ? <Text class="text-[13px] text-description">{m() as string}</Text> : m()}</If>
            <Icon name="chevronRight" size={14} color={ink.description} />
          </View>
        )}
      </If>
    </View>
  );
}

/** A monospace command in a `--fill-weak` block. */
export function CodeLine(props: { text: string; testID?: string }) {
  return (
    <View testID={props.testID} class="rounded-lg bg-fill-weak px-2.5 py-2">
      <Text class="select-text font-mono text-[13px] leading-[18px] text-title">{props.text}</Text>
    </View>
  );
}

export function SectionLabel(props: { children: JSX.Element }) {
  return <Text class="px-2.5 pb-1 text-xs font-medium text-description">{props.children}</Text>;
}

/** A row that takes presses, as the sidebar's (36pt tall, pill shaped). */
export function NavRow(props: {
  selected?: boolean;
  onPress: () => void;
  testID?: string;
  label?: string;
  children: JSX.Element;
}) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={{ selected: !!props.selected }}
      onPress={props.onPress}
      class="h-9 flex-row items-center gap-2 rounded-full px-2.5 active:bg-fill-weak"
      classList={{ "bg-fill": !!props.selected }}
    >
      {props.children}
    </View>
  );
}
