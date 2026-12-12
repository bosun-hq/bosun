// The iPhone boards' shared vocabulary (Mobile-*.png / .dc.html, canvas v31): 17pt text, 22pt bold
// large titles, 44pt touch targets, grouped lists on 14pt cards with a hairline ring, 51x31 switches,
// 34pt filter pills and the four-tab bar. Colors and sizes come from theme.json's tokens; nothing
// here is a raw color. Desktop's `ui/kit.tsx` stays the source for `Icon`, `Dot` and `Spinner`.
import { segmentGlide, segmentLabel } from "../segments";
import { Image, type JSX, Text, token, View, type ViewRef } from "nsh";
import { Switch } from "nsh/base";
import compose from "../../../assets/icons/mobile/compose.svg";
import chevronUp from "../../../assets/icons/mobile/chevron-up.svg";
import tabSettings from "../../../assets/icons/mobile/tab-settings.svg";
import tabSubtasks from "../../../assets/icons/mobile/tab-subtasks.svg";
import tabThreads from "../../../assets/icons/mobile/tab-threads.svg";
import tabUsage from "../../../assets/icons/mobile/tab-usage.svg";
import type { CloseGuard } from "../closeGuard";
import type { PressProps } from "../decisionGuard";
import { buttonPress, Dot, Icon, type IconName, switchPosition, type Tone } from "../kit";
import { projectInitials } from "./format";
import { touch } from "./touch";

/** Apple's minimum touch target; every control that takes a press is at least this tall and wide. */
export const TOUCH = 44;

const mobileIcons = { compose, chevronUp, tabSettings, tabSubtasks, tabThreads, tabUsage };
export type MobileIconName = keyof typeof mobileIcons;

/** An icon of the desktop set or of the iPhone-only set, tinted. */
export function MIcon(props: { name: IconName | MobileIconName; size?: number; color?: string }) {
  const size = props.size ?? 22;
  const mobile = (props.name in mobileIcons) ? mobileIcons[props.name as MobileIconName] : undefined;
  return mobile
    ? <Image src={mobile} style={{ width: size, height: size, tintColor: props.color ?? token("subtitle") }} />
    : <Icon name={props.name as IconName} size={size} color={props.color} />;
}

/** A 44x44 header button with a 22pt glyph (the search and compose buttons of Mobile-Home, the back chevron). */
export function HeaderButton(props: { icon: IconName | MobileIconName; label: string; onPress: () => void; testID?: string; disabled?: boolean }) {
  const feedback = buttonPress();
  return (
    <View ref={touch(props.testID)} role="button" testID={props.testID} accessibilityLabel={props.label} disabled={props.disabled}
      onPressDown={feedback.onPressDown} onPressUp={feedback.onPressUp}
      onPress={() => { if (!props.disabled) props.onPress(); }}
      class="items-center justify-center rounded-full active:bg-fill-weak" style={{ width: TOUCH, height: TOUCH, scale: feedback.scale }}>
      <MIcon name={props.icon} size={22} color={token("title")} />
    </View>
  );
}

/** The tab pages' header: a 22pt bold title, a 13pt status line under it, trailing buttons (Mobile-Home, -Usage, -Settings). */
export function LargeHeader(props: { title: string; status?: JSX.Element; trailing?: JSX.Element; testID?: string }) {
  return (
    <View testID={props.testID} class="h-[52px] flex-row items-center gap-1 pl-5 pr-2">
      <View class="min-w-0 flex-1">
        <Text role="header" class="text-[22px] font-bold leading-7 text-title">{props.title}</Text>
        {props.status}
      </View>
      {props.trailing}
    </View>
  );
}

/** The status line of a large header: an optional 6pt dot and 13pt text. */
export function StatusLine(props: { text: string; dot?: string; testID?: string }) {
  return (
    <View testID={props.testID} class="max-w-full flex-row items-center gap-1.5">
      <If when={props.dot}>{(color) => <Dot color={color()} size={6} />}</If>
      <Text class="min-w-0 shrink truncate text-[13px] leading-4 text-description">{props.text}</Text>
    </View>
  );
}

/** The pushed pages' header (Mobile-Thread, -NewThread, -Secret-Request): back chevron at the left, the title centred
 * with an optional presence line under it, trailing buttons at the right. */
export function NavHeader(props: {
  title: string;
  sub?: JSX.Element;
  onBack: () => void;
  trailing?: JSX.Element;
  /** Shown in place of the centred title block when the page needs more than a title (Mobile-Machine's "设置" back label). */
  backLabel?: string;
  testID?: string;
}) {
  return (
    <View testID={props.testID} class="h-[52px] flex-row items-center px-2">
      <View class="flex-row items-center" style={{ minWidth: TOUCH * 2 }}>
        <If when={props.backLabel} else={<HeaderButton icon="chevronLeft" label="返回" onPress={props.onBack} testID="mobile-back" />}>
          {(label) => (
            <View ref={touch("mobile-back")} role="button" testID="mobile-back" accessibilityLabel={`返回${label()}`} onPress={props.onBack}
              class="flex-row items-center active:opacity-60" style={{ height: TOUCH, minWidth: TOUCH }}>
              <Icon name="chevronLeft" size={22} color={token("title")} />
              <Text class="text-[17px] text-title">{label()}</Text>
            </View>
          )}
        </If>
      </View>
      <View class="min-w-0 flex-1 items-center">
        <Text role="header" class="max-w-full truncate text-[17px] font-semibold leading-[22px] text-title">{props.title}</Text>
        {props.sub}
      </View>
      <View class="flex-row items-center justify-end" style={{ minWidth: TOUCH * 2 }}>{props.trailing}</View>
    </View>
  );
}

/** A card of grouped rows: 14pt radius, a 1pt hairline ring, rows divided by `Divider`. */
export function Group(props: { children: JSX.Element; testID?: string }) {
  return <View testID={props.testID} class="overflow-hidden rounded-[14px] border border-hairline bg-surface">{props.children}</View>;
}

/** A hairline inset 14pt from the left, between the rows of a `Group`. */
export function Divider() {
  return <View class="ml-3.5 h-px bg-hairline" />;
}

/** The 13pt caption above a group, and the one under it. */
export function GroupLabel(props: { children: JSX.Element; trailing?: JSX.Element }) {
  return (
    <View class="flex-row items-center px-1">
      <Text class="flex-1 text-[13px] leading-[18px] text-description">{props.children}</Text>
      {props.trailing}
    </View>
  );
}
export function GroupFootnote(props: { children: JSX.Element }) {
  return <Text class="px-1 text-[13px] leading-[18px] text-description">{props.children}</Text>;
}

/** One row of a `Group`: at least 44pt, 17pt text. With `onPress` it is a button and shows a chevron unless `plain`. */
export function GroupRow(props: {
  children: JSX.Element;
  onPress?: () => void;
  testID?: string;
  label?: string;
  /** No trailing chevron on a pressable row (it opens a menu or changes in place). */
  plain?: boolean;
  tall?: boolean;
}) {
  return (
    <View ref={props.onPress ? touch(props.testID) : undefined} role={props.onPress ? "button" : undefined} accessible={props.label ? true : undefined} testID={props.testID} accessibilityLabel={props.label}
      onPress={props.onPress}
      class="flex-row items-center gap-3 px-3.5 active:bg-fill-weak"
      classList={{ "py-2.5": !!props.tall }}
      style={{ minHeight: props.tall ? 56 : TOUCH }}>
      {props.children}
      <If when={props.onPress && !props.plain}>
        <Icon name="chevronRight" size={14} color={token("helper")} />
      </If>
    </View>
  );
}

/** The 51x31 switch of the boards. `onChange` hears the value it asks for; the app owns `checked`. */
export function ToggleSwitch(props: { checked: boolean; onChange: (next: boolean) => void; label: string; testID?: string; disabled?: boolean }) {
  const translate = switchPosition(() => props.checked, 20);
  return <Switch ref={touch(props.testID)} testID={props.testID} accessibilityLabel={props.label}
    checked={props.checked} disabled={props.disabled} onChange={({ checked }) => props.onChange(checked)}
    hitSlop={{ top: 7, bottom: 7 }}
    trackClass="h-[31px] w-[51px] justify-center rounded-full bg-fill-strong p-0.5 checked:bg-primary disabled:opacity-[.45]"
    thumbClass="h-[27px] w-[27px] origin-left rounded-full bg-subtitle checked:bg-primary-foreground shadow-sm checked:origin-right transition-transform duration-100 motion-reduce:transition-none motion-reduce:active:scale-x-100 active:scale-x-[1.0741]"
    thumbStyle={{ translate }} />;
}

/** The 3-segment control of Mobile-Usage: 32pt tall, the chosen segment raised. */
export function Segmented(props: { items: readonly string[]; selected: number; onChange: (index: number) => void; label: string; testID?: string }) {
  const glide = segmentGlide(0, true);
  return (
    <View role="radiogroup" accessibilityLabel={props.label} testID={props.testID}
      class={`h-8 ${glide.railClass}`}>
      <View class={glide.thumbClass} style={glide.style()} />
      <Each of={props.items.map((title, index) => ({ title, index }))} key={(item) => item.title}>
        {(item) => {
          const selected = () => props.selected === item().index;
          const binding = glide.item(selected);
          return <View {...binding} ref={touch(props.testID && `${props.testID}:${item().index}`)} role="radio" testID={props.testID && `${props.testID}:${item().index}`} accessibilityLabel={item().title}
            accessibilityState={{ checked: selected() }}
            onPress={() => props.onChange(item().index)}
            class="h-7 flex-1 items-center justify-center rounded-[8px]">
            <Text class={`text-[13px] ${segmentLabel(selected())}`}>
              {item().title}
            </Text>
          </View>;
        }}
      </Each>
    </View>
  );
}

/** A 34pt filter pill with a chevron ("所有机器", "所有项目"); a 44pt hit area around it. */
export function FilterPill(props: { label: string; onPress: () => void; testID?: string; active?: boolean }) {
  return (
    <View ref={touch(props.testID)} role="button" testID={props.testID} accessibilityLabel={props.label} onPress={props.onPress}
      class="justify-center" style={{ minHeight: TOUCH }}>
      <View class="h-[34px] flex-row items-center gap-1 rounded-full pl-3.5 pr-3"
        classList={{ "bg-fill": !props.active, "bg-primary": !!props.active }}>
        <Text class="text-[15px]" classList={{ "text-body": !props.active, "text-primary-foreground": !!props.active }}>{props.label}</Text>
        <Icon name="chevronDown" size={14} color={props.active ? token("primary-foreground") : token("subtitle")} />
      </View>
    </View>
  );
}

/** The 32pt project mark: two letters on `--fill`, dimmed for an offline machine. */
export function ProjectMark(props: { name: string; muted?: boolean }) {
  return (
    <View class="items-center justify-center rounded-lg" classList={{ "bg-fill": !props.muted, "bg-fill-weak": !!props.muted }}
      style={{ width: 32, height: 32 }}>
      <Text class="text-xs font-semibold" classList={{ "text-subtitle": !props.muted, "text-description": !!props.muted }}>{projectInitials(props.name)}</Text>
    </View>
  );
}

/** A 44pt pill button of the sheets and cards (Mobile-Thread's 批准一次 / 拒绝, Mobile-Account-Flow's 继续). */
export function PillButton(props: {
  label: string;
  onPress?: () => void;
  /** A decision's handlers (`decisionGuard().press`), which replace `onPress`. */
  press?: PressProps;
  /** The button's own view and layout event, for a guard that measures it. */
  viewRef?: (view: ViewRef | null | undefined) => void;
  onLayout?: () => void;
  variant?: "primary" | "secondary";
  testID?: string;
  disabled?: boolean;
  /** Takes the free width of its row instead of its text's. */
  grow?: boolean;
  leading?: JSX.Element;
}) {
  const primary = () => (props.variant ?? "secondary") === "primary";
  const feedback = buttonPress();
  return (
    <View ref={(view) => { touch(props.testID)?.(view); props.viewRef?.(view); }} onLayout={props.onLayout} role="button" testID={props.testID} accessibilityLabel={props.label} disabled={props.disabled}
      onPressDown={feedback.onPressDown} onPressUp={feedback.onPressUp}
      onPress={(e) => { if (props.disabled) return; if (props.press) props.press.onPress(e); else props.onPress?.(); }}
      onTouchStart={() => props.press?.onTouchStart()}
      onTouchEnd={() => props.press?.onTouchEnd()}
      onTouchCancel={() => props.press?.onTouchCancel()}
      class="flex-row items-center justify-center gap-2 rounded-full px-5"
      classList={{
        "bg-primary active:bg-primary-pressed": primary(),
        "bg-fill active:bg-fill-strong": !primary(),
        "flex-1": !!props.grow,
        "opacity-[.45]": !!props.disabled || !!props.press?.dim(),
      }}
      style={{ height: TOUCH, scale: feedback.scale }}>
      {props.leading}
      <Text class="text-base font-semibold" classList={{ "text-primary-foreground": primary(), "text-title": !primary() }}>{props.label}</Text>
    </View>
  );
}

export type TabSpec = { id: string; title: string; icon: MobileIconName };

/** The four-tab bar (Mobile-Home): 49pt plus the home-indicator inset, a hairline above, the chosen tab in `--title`.
 * It is drawn by the app on every platform so the screenshots match the board; it is not the system's `UITabBar`. */
export function MobileTabBar(props: { tabs: readonly TabSpec[]; selected: string; onSelect: (id: string) => void; bottomInset: number; badgeTab?: string; badgeCount?: number }) {
  const { onSelect } = props;
  return (
    <View role="tablist" accessibilityLabel="主导航" testID="mobile-tabbar"
      class="flex-row border-t border-hairline bg-background" style={{ height: 49 + props.bottomInset, paddingBottom: props.bottomInset }}>
      <Each of={props.tabs} key={(tab) => tab.id}>
        {(tab) => {
          const { id, title, icon } = tab();
          const on = () => props.selected === id;
          const count = () => props.badgeTab === id ? props.badgeCount ?? 0 : 0;
          return (
            <View ref={touch(`tab:${id}`)} role="tab" testID={`tab:${id}`}
              accessibilityLabel={count() > 0 ? `${title}，${count()} 条待处理` : title}
              accessibilityState={{ selected: on() }} onPress={() => onSelect(id)}
              class="flex-1 items-center justify-center gap-0.5">
              <View class="relative">
                <MIcon name={icon} size={26} color={on() ? token("title") : token("helper")} />
                <If when={count() > 0}>
                  <View testID={`tab-badge:${id}`} class="absolute -right-1 top-0 rounded-full bg-warning" style={{ width: 7, height: 7 }} />
                </If>
              </View>
              <Text class="text-[10px] leading-3" classList={{ "font-semibold text-title": on(), "font-medium text-helper": !on() }}>{title}</Text>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

/** The 22pt state pill of a row or card: attention tones ring in their own border (Mobile-Home's 等你批准). */
export function StatePill(props: { text: string; tone: Tone; testID?: string }) {
  const classes: Record<Tone, string> = {
    warning: "border-warning-border bg-warning-bg",
    info: "border-info-border bg-info-bg",
    success: "border-success-border bg-success-bg",
    danger: "border-danger-border bg-danger-bg",
    neutral: "border-transparent bg-fill",
    muted: "border-transparent bg-fill-weak",
  };
  const text: Record<Tone, string> = {
    warning: "text-warning-fg", info: "text-info-fg", success: "text-success-fg", danger: "text-danger", neutral: "text-subtitle", muted: "text-description",
  };
  return (
    <View testID={props.testID} class={`h-[22px] flex-row items-center rounded-full border px-2 ${classes[props.tone]}`}>
      <Text class={`text-xs font-semibold ${text[props.tone]}`}>{props.text}</Text>
    </View>
  );
}

/** The question that replaces a sheet's content before typed input is dropped: the safe answer is the primary pill (#302). */
export function MobileDiscardConfirm(props: { guard: CloseGuard; title?: string; keepLabel?: string }) {
  return (
    <View testID="discard-confirm" class="gap-3.5 pt-2">
      <Text role="header" class="text-[22px] font-semibold leading-7 text-title">{props.title ?? "放弃输入?"}</Text>
      <View class="flex-row gap-2.5">
        <PillButton testID="discard-discard" label="放弃" grow disabled={props.guard.busy()} onPress={props.guard.discard} />
        <PillButton testID="discard-keep" label={props.keepLabel ?? "继续填写"} variant="primary" grow onPress={props.guard.keep} />
      </View>
    </View>
  );
}
