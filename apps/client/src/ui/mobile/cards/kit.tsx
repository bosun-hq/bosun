// What the iPhone cards share (Mobile-Thread's subtask card, Mobile-Secret-Request's secret card): one card shell with a
// ring in its state's tone, 44pt pill buttons, 44pt link rows and a text field. 17/15/13pt text; colors and radii
// come from theme.json's tokens through the same classes the rest of the client uses, never a raw value.
import { type JSX, Text, token, View } from "nsh";
import { asGroup } from "../../a11y";
import { Input } from "nsh/base";
import type { PressProps } from "../../decisionGuard";
import { Icon, type IconName, type Tone } from "../../kit";
import { TOUCH } from "../kit";
import { touch } from "../touch";
import { buttonMinWidth } from "../layout-rules";

const ringClass: Record<Tone, string> = {
  warning: "border-warning-border",
  info: "border-info-border",
  danger: "border-danger-border",
  success: "border-hairline",
  neutral: "border-hairline",
  muted: "border-hairline",
};

const pillClass: Record<Tone, [string, string, string]> = {
  warning: ["bg-warning-bg", "text-warning-fg", "border-warning-border"],
  info: ["bg-info-bg", "text-info-fg", "border-info-border"],
  success: ["bg-success-bg", "text-success-fg", "border-success-border"],
  danger: ["bg-danger-bg", "text-danger", "border-danger-border"],
  neutral: ["bg-fill", "text-subtitle", "border-transparent"],
  muted: ["bg-fill-weak", "text-description", "border-transparent"],
};

/** The state pill of a card. `large` is the 24pt / 13pt one of the interaction cards (Mobile-Secret-Request), else 22pt / 12pt. */
export function CardBadge(props: { text: string; tone: Tone; testID?: string; large?: boolean }) {
  const [bg, fg, ring] = pillClass[props.tone];
  return (
    <View testID={props.testID} class={`shrink-0 flex-row items-center rounded-full border px-2 ${bg} ${ring} ${props.large ? "h-6 px-[9px]" : "h-[22px]"}`}>
      <Text class={`font-semibold ${fg} ${props.large ? "text-[13px]" : "text-xs"}`}>{props.text}</Text>
    </View>
  );
}

/**
 * The card: a header (a series dot or an icon tile, the title, a state pill), a body, and an optional foot row that opens
 * the child session. With `icon` it is the interaction card of Mobile-Secret-Request (18pt radius, 16pt padding, 12pt
 * gaps); with a `dot` it is the subtask card of Mobile-Thread (16pt radius, 14pt padding, 8pt gaps).
 */
export function PhoneCard(props: {
  testID?: string;
  label?: string;
  ring: Tone;
  dot?: string;
  icon?: IconName;
  title: string;
  badge: JSX.Element;
  children: JSX.Element;
  foot?: { label: string; meta?: string | JSX.Element; onPress: () => void; testID: string } | null;
}) {
  const tile = () => !!props.icon;
  return (
    <View {...asGroup} testID={props.testID} accessibilityLabel={props.label}
      class={`overflow-hidden border bg-surface shadow-xs ${tile() ? "rounded-[18px]" : "rounded-2xl"} ${ringClass[props.ring]}`}>
      <View class={`flex-row items-center gap-2 pt-3 ${tile() ? "px-4 pt-3.5" : "px-3.5"}`}>
        <If when={props.icon} else={<View class={`shrink-0 rounded-full ${props.dot ?? "bg-description"}`} style={{ width: 8, height: 8 }} />}>
          {(icon) => (
            <View class="shrink-0 items-center justify-center rounded-lg bg-fill" style={{ width: 26, height: 26 }}>
              <Icon name={icon()} size={15} color={token("title")} />
            </View>
          )}
        </If>
        <Text class="min-w-0 flex-1 truncate text-[15px] leading-5 text-subtitle">{props.title}</Text>
        {props.badge}
      </View>
      <View class={`pt-2 ${tile() ? "gap-3 px-4 pb-4" : "gap-2 px-3.5 pb-3"}`}>{props.children}</View>
      <If when={props.foot}>
        {(foot) => (
          <View ref={touch(foot().testID)} role="link" testID={foot().testID} accessibilityLabel={foot().label} onPress={foot().onPress}
            class="flex-row items-center gap-1.5 border-t border-hairline px-3.5 active:bg-fill-weak" style={{ height: TOUCH }}>
            <Text class="flex-1 text-[15px] text-subtitle">{foot().label}</Text>
            <If when={foot().meta}>{(meta) => typeof meta() === "string" ? <Text class="text-[13px] text-description">{meta() as string}</Text> : meta()}</If>
            <Icon name="chevronRight" size={12} color={token("subtitle")} />
          </View>
        )}
      </If>
    </View>
  );
}

/** A full-height pill: primary (dark), secondary (light), plain (text only, 44pt). Only drawn with a handler. */
export function CardButton(props: {
  label: string;
  onPress?: () => void;
  /** A decision's handlers (`decisionGuard().press`), which replace `onPress`. */
  press?: PressProps;
  variant?: "primary" | "secondary" | "plain";
  testID?: string;
  disabled?: boolean;
  /** Takes the free width of its row. */
  grow?: boolean;
  /** 50pt tall with 17pt text: the secret card's buttons. */
  large?: boolean;
}) {
  const variant = () => props.variant ?? "secondary";
  return (
    <View ref={touch(props.testID)} role="button" testID={props.testID} accessibilityLabel={props.label}
      disabled={props.disabled} accessibilityState={{ disabled: !!props.disabled }}
      onPress={(e) => { if (props.disabled) return; if (props.press) props.press.onPress(e); else props.onPress?.(); }}
      onTouchStart={() => props.press?.onTouchStart()}
      onTouchEnd={() => props.press?.onTouchEnd()}
      onTouchCancel={() => props.press?.onTouchCancel()}
      class="items-center justify-center rounded-full px-5"
      classList={{
        "bg-primary active:bg-primary-pressed": variant() === "primary",
        "bg-fill active:bg-fill-strong": variant() === "secondary",
        "active:bg-fill-weak": variant() === "plain",
        "flex-1": !!props.grow,
        "opacity-[.45]": !!props.disabled || !!props.press?.dim(),
      }}
      // A growing button never gets narrower than its own label: in a wrapping foot (`flex-wrap`) the row then breaks to a second line
      // at 320pt instead of clipping the label, and at 390pt the three buttons still sit in one row.
      style={{ height: props.large ? 50 : TOUCH, ...(props.grow && { minWidth: buttonMinWidth(props.label, props.large) }) }}>
      <Text class="font-semibold" classList={{
        "text-[17px]": !!props.large, "text-[15px]": !props.large,
        "text-primary-foreground": variant() === "primary", "text-title": variant() === "secondary", "text-subtitle": variant() === "plain",
      }}>{props.label}</Text>
    </View>
  );
}

/** A 44pt row of the card's body that takes a press: a scope, a link, a disclosure. */
export function LinkRow(props: { label: string; onPress: () => void; testID?: string; trailing?: IconName; tone?: "subtitle" | "info" }) {
  return (
    <View ref={touch(props.testID)} role="button" testID={props.testID} accessibilityLabel={props.label} onPress={props.onPress}
      class="flex-row items-center gap-1.5 active:opacity-60" style={{ minHeight: TOUCH }}>
      <Text class="min-w-0 shrink text-[15px] leading-5" classList={{ "text-subtitle": props.tone !== "info", "text-info-fg": props.tone === "info" }}>{props.label}</Text>
      <If when={props.trailing}>{(icon) => <Icon name={icon()} size={13} color={token(props.tone === "info" ? "info-fg" : "subtitle")} />}</If>
    </View>
  );
}

/** The text field of a card: 44pt (50pt `large`), rounded, on `--fill-weak` with a hairline ring. */
export function CardField(props: {
  testID: string;
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  masked?: boolean;
  large?: boolean;
  mono?: boolean;
}) {
  return (
    <View ref={touch(`${props.testID}:field`)} class="flex-row items-center rounded-[14px] border border-hairline bg-fill-weak px-3.5"
      style={{ minHeight: props.large ? 50 : TOUCH }}>
      <Input testID={props.testID} accessibilityLabel={props.label} placeholder={props.placeholder} value={props.value}
        masked={props.masked} autoCorrect={false} autoCapitalize="none"
        onChange={({ value }) => props.onChange(value)} onSubmit={props.onSubmit}
        class={`min-w-0 flex-1 text-title placeholder:text-helper ${props.large ? "text-[17px]" : "text-[15px]"} ${props.mono ? "font-mono" : ""}`} />
    </View>
  );
}

/** 13pt description text under a card's controls. */
export function Caption(props: { children: JSX.Element; testID?: string; tone?: "description" | "warning" | "danger" }) {
  return (
    <Text testID={props.testID} class="text-[13px] leading-[18px]"
      classList={{ "text-description": !props.tone || props.tone === "description", "text-warning-fg": props.tone === "warning", "text-danger": props.tone === "danger" }}>
      {props.children}
    </Text>
  );
}
