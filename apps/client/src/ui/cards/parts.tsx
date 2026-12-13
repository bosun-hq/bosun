// Parts the interaction cards share (Desktop-Interactions board): the "提问 · Mac mini · ● Claude
// Code" origin line, option rows (`.opt`), key hints (`.kbd`) and the raw-data disclosure.
import { Image, type JSX, Text, token, View, type ViewRef } from "nsh";
import shieldCheck from "../../../assets/icons/shield-check.svg";
import shieldMinus from "../../../assets/icons/shield-minus.svg";
import shieldX from "../../../assets/icons/shield-x.svg";
import type { Store } from "../../store";
import { Badge, Icon, type IconName, ink } from "../kit";
import { RuntimeLogo } from "../RuntimeLogo";
import type { PressProps } from "../decisionGuard";
import { RawLines } from "../RawLines";
import type { ReceiptTone } from "./approvalView";

/** The shield of an approval row: waiting, allowed, denied, cancelled, or withdrawn with no answer. */
export type ShieldTone = ReceiptTone | "waiting";

export function ShieldGlyph(props: { tone: ShieldTone; size?: number }) {
  const size = () => props.size ?? 14;
  const color = () => props.tone === "allowed" ? ink.successFg : props.tone === "denied" ? ink.danger
    : props.tone === "waiting" ? ink.warningFg : ink.description;
  return props.tone === "waiting"
    ? <Icon name="shield" size={size()} color={color()} />
    : <Image src={props.tone === "allowed" ? shieldCheck : props.tone === "denied" || props.tone === "cancelled" ? shieldX : shieldMinus}
        style={{ width: size(), height: size(), tintColor: color() }} />;
}

/** The tool of an approval, as a quiet chip inside a sentence ("你批准了 [运行 git log]"). */
export function ToolChip(props: { text: string; testID?: string; /** A host: it wraps, never cut (data/network-host.ts). */ whole?: boolean }) {
  return (
    <View testID={props.testID} class="min-w-0 max-w-[320px] shrink flex-row items-center gap-1 rounded-md bg-fill px-1.5 py-px">
      <Icon name="terminal" size={12} color={ink.title} />
      <Text class="min-w-0 shrink text-xs text-title" classList={{ truncate: !props.whole }}>{props.text}</Text>
    </View>
  );
}

/** The turning ring on a pressed control: on the filled choice it is drawn in the button's own ink. */
export function BusyRing(props: { onPrimary?: boolean; size?: number; testID?: string }) {
  const size = () => props.size ?? 14;
  const color = () => props.onPrimary ? ink.onPrimary : ink.title;
  return (
    <View testID={props.testID} style={{ width: size(), height: size() }}>
      <View class="opacity-30"><Icon name="spinnerTrack" size={size()} color={color()} /></View>
      <View class="absolute left-0 top-0 animate-spin motion-reduce:animate-none" style={{ width: size(), height: size() }}>
        <Icon name="spinnerArc" size={size()} color={color()} />
      </View>
    </View>
  );
}

/**
 * A choice of an approval: the primary one filled, the others tinted or quiet, never the deny one primary. While the
 * card is locked every choice is disabled; only the pressed one (`busy`) keeps its look and shows the ring, the rest dim.
 */
export function ChoiceButton(props: {
  label: string;
  variant: "primary" | "secondary" | "tertiary";
  testID?: string;
  onPress?: () => void;
  /** A decision's handlers (`decisionGuard().press`): the press decides only when its press-down was on this button of this request. */
  press?: PressProps;
  /** The card is locked: this control ignores presses. */
  locked?: boolean;
  /** This is the control that was pressed. */
  busy?: boolean;
  compact?: boolean;
  hint?: string;
  trailing?: IconName;
  ref?: (ref: ViewRef | null | undefined) => void;
  onFocus?: () => void;
  onBlur?: () => void;
}) {
  const primary = () => props.variant === "primary";
  return (
    <View
      ref={props.ref}
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: !!props.locked, ...(props.busy && { busy: true }) }}
      disabled={props.locked}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
      onPress={(e) => { if (props.locked) return; if (props.press) props.press.onPress(e); else props.onPress?.(); }}
      onTouchStart={() => { if (!props.locked) props.press?.onTouchStart(); }}
      onTouchEnd={() => props.press?.onTouchEnd()}
      onTouchCancel={() => props.press?.onTouchCancel()}
      class={`flex-row items-center justify-center gap-1.5 rounded-full ${props.compact ? "h-7 px-3" : "h-8 px-3.5"}`}
      classList={{
        "bg-primary hover:bg-primary-hover active:bg-primary-pressed": primary(),
        "bg-fill hover:bg-fill-medium active:bg-fill-strong": props.variant === "secondary",
        "hover:bg-fill-weak active:bg-fill": props.variant === "tertiary",
        "opacity-[.45]": (!!props.locked && !props.busy) || !!props.press?.dim(),
      }}
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
    >
      <If when={props.busy}><BusyRing testID={props.testID && `${props.testID}:busy`} onPrimary={primary()} /></If>
      <Text class={`text-sm font-medium ${primary() ? "text-primary-foreground" : props.variant === "secondary" ? "text-title" : "text-subtitle"}`}>{props.label}</Text>
      <If when={props.hint}>
        {(hint) => <Text testID={props.testID && `${props.testID}:hint`} class={`font-mono text-[11px] opacity-60 ${primary() ? "text-primary-foreground" : "text-subtitle"}`}>{hint()}</Text>}
      </If>
      <If when={props.trailing}>{(t) => <Icon name={t()} size={14} color={token(primary() ? "primary-foreground" : "subtitle")} />}</If>
    </View>
  );
}

/** "提问 · Mac mini · Claude Code" — truncates the title/machine segment before squeezing the badge on narrow columns. */
export function Origin(props: { what: string; machine: string; runtime: string }) {
  const lead = () => [props.what, props.machine].filter(Boolean).join(" · ");
  return (
    <View class="min-w-0 flex-1 flex-row items-center gap-1 overflow-hidden">
      <Text class="min-w-0 shrink truncate line-clamp-1 text-[13px] text-subtitle">{lead()}</Text>
      <If when={props.runtime}>
        <Text class="shrink-0 text-[13px] text-subtitle">·</Text>
        <View class="shrink-0"><RuntimeLogo runtime={props.runtime} size={14} /></View>
        <Text class="min-w-0 shrink truncate line-clamp-1 text-[13px] text-subtitle">{props.runtime}</Text>
      </If>
    </View>
  );
}

export function Kbd(props: { children: string }) {
  return (
    <View class="h-5 min-w-5 items-center justify-center rounded-md border border-hairline bg-surface px-[5px]">
      <Text class="font-mono text-[11px] text-description">{props.children}</Text>
    </View>
  );
}

export function RecommendedBadge() {
  return (
    <View class="h-5 flex-row items-center rounded-full bg-success-bg px-2">
      <Text class="text-[11px] font-semibold text-success-fg">推荐</Text>
    </View>
  );
}

/** The radio dot or checkbox of an option. */
export function Indicator(props: { checked: boolean; multi: boolean }) {
  return (
    <View
      class={`mt-px h-[18px] w-[18px] items-center justify-center border-[1.5px] ${props.multi ? "rounded-[5px]" : "rounded-full"}`}
      classList={{ "border-primary bg-primary": props.checked, "border-border": !props.checked }}
    >
      <If when={props.checked}>
        <Icon name="check" size={12} color={ink.onPrimary} />
      </If>
    </View>
  );
}

/** `.opt`: an option row; checked ones get a surface and a 2pt ring. */
export function OptionRow(props: {
  rowRef?: (node: ViewRef | null | undefined) => void;
  testID?: string;
  checked: boolean;
  multi: boolean;
  onPress: () => void;
  label: string;
  recommended?: boolean;
  description?: string;
  hint?: string;
}) {
  return (
    <View
      ref={props.rowRef}
      role={props.multi ? "checkbox" : "radio"}
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 1, outlineColor: token("ring") }}
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.checked }}
      onPress={props.onPress}
      class="flex-row items-start gap-2.5 rounded-xl border-2 px-3 py-2.5"
      classList={{ "border-primary bg-surface": props.checked, "border-transparent bg-fill-weak active:bg-fill": !props.checked }}
    >
      <Indicator checked={props.checked} multi={props.multi} />
      <View class="flex-1 gap-0.5">
        <View class="flex-row items-center gap-1.5">
          <Text class="text-sm font-medium text-title">{props.label}</Text>
          <If when={props.recommended}>
            <RecommendedBadge />
          </If>
        </View>
        <If when={props.description}>{(d) => <Text class="text-xs leading-[18px] text-description">{d()}</Text>}</If>
      </View>
      <If when={props.hint}>{(h) => <Kbd>{h()}</Kbd>}</If>
    </View>
  );
}

/** "查看原始数据": the native request, only on demand, never as the card itself. */
export function RawData(props: { store: Store; itemId: string; raw?: string; label?: string }) {
  const open = () => props.store.card(props.itemId, "raw", false);
  return (
    <If when={props.raw}>
      {(raw) => (
        <View class="gap-1.5">
          <View
            role="button"
            testID={`raw:${props.itemId}`}
            onPress={() => props.store.setCard(props.itemId, { raw: !open() })}
            class="self-start"
          >
            <Text class="text-xs text-description underline">{open() ? "收起原始数据" : (props.label ?? "查看原始数据")}</Text>
          </View>
          <If when={open()}>
            <View class="rounded-lg bg-fill-weak px-2.5 py-2">
              <RawLines raw={raw()} name={(props.label ?? "查看原始数据").replace(/^查看/, "")} textClass="font-mono text-xs leading-[18px] text-subtitle" />
            </View>
          </If>
        </View>
      )}
    </If>
  );
}

export { Badge };
export type CardChildren = JSX.Element;
