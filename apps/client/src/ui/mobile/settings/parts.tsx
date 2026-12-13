// Pieces the iPhone settings pages share: the pushed page's frame, a captioned group, the row kinds of the boards
// (value row, switch row, picker row) and the bottom sheets (a list of actions, a confirmation). Colors, sizes and
// spacing are the boards' and come from the shell's kit; nothing here is a raw color.
import { keyboardFrame, platform, safeArea, Scroll, Text, token, View, type JSX } from "nsh";
import { Sheet } from "nsh/base";
import { Icon } from "../../kit";
import { SettingsIcon } from "../../settings/icons";
import { ChoiceSheet, type Choice } from "../ChoiceSheet";
import { closeGuard } from "../../closeGuard";
import { guardedSheet } from "../../closePolicy";
import { GroupFootnote, GroupLabel, GroupRow, MobileDiscardConfirm, NavHeader, PillButton, ToggleSwitch, TOUCH } from "../kit";
import { touch } from "../touch";
import { measured } from "../../measure";
import type { PressProps } from "../../decisionGuard";

/** A pushed settings page: the nav header (back label 设置) over a scrolling column of groups. */
export function PageFrame(props: { title: string; onBack: () => void; testID: string; children: JSX.Element; backLabel?: string; sub?: JSX.Element }) {
  return (
    <View testID={props.testID} class="min-h-0 flex-1">
      <NavHeader title={props.title} sub={props.sub} backLabel={props.backLabel ?? "设置"} onBack={props.onBack} />
      <Scroll class="min-h-0 flex-1" contentClass="gap-6 px-5 pt-2" contentStyle={{ paddingBottom: Math.max(safeArea().bottom, 32) }}>{props.children}</Scroll>
    </View>
  );
}

/** A caption, a card of rows, and the footnote under it when there is one. */
export function Block(props: { label?: string; footnote?: string; children: JSX.Element; labelTrailing?: JSX.Element; testID?: string; hideCard?: boolean }) {
  return (
    <View class="gap-1.5" testID={props.testID}>
      <If when={props.label}>{(label) => <GroupLabel trailing={props.labelTrailing}>{label()}</GroupLabel>}</If>
      <If when={!props.hideCard}><View class="overflow-hidden rounded-2xl border border-hairline bg-surface">{props.children}</View></If>
      <If when={props.footnote}>{(text) => <GroupFootnote>{text()}</GroupFootnote>}</If>
    </View>
  );
}

/** The text action at the right of a group's caption ("添加", "刷新"): 44pt tall around a 12pt label, pulled into the caption's height. */
export function LabelAction(props: { label: string; onPress: () => void; testID: string; disabled?: boolean }) {
  return (
    <View ref={touch(props.testID)} role="button" testID={props.testID} accessibilityLabel={props.label} disabled={props.disabled}
      onPress={() => { if (!props.disabled) props.onPress(); }}
      class="-my-3.5 shrink-0 justify-center" classList={{ "opacity-[.45]": !!props.disabled }} style={{ minHeight: TOUCH, minWidth: TOUCH, alignItems: "flex-end" }}>
      <Text class="text-[13px] font-semibold text-title">{props.label}</Text>
    </View>
  );
}

/** A hairline between rows, inset to the text (`inset` 58 where a 32pt icon leads the row). */
export function Rule(props: { inset?: number }) {
  return <View class="h-px bg-hairline" style={{ marginLeft: props.inset ?? 14 }} />;
}

/** The label and the value of a settings row. They share one line while both fit: the label keeps its own width (never squeezed into
 * one character per line) and the value gives way and truncates. When they do not fit side by side (a host name, a long label, a
 * large text size) the value goes under the label, so neither is crushed. `children` are the value's segments, left to right. */
export function LabelValue(props: {
  label: string; labelClass?: string; minHeightClass?: string; dimmed?: boolean; children?: JSX.Element;
  /** A headless test measures the row, its label and its value under `row:<measure>`, `:label` and `:value`. */
  measure?: string;
}) {
  const named = (part: string) => props.measure ? measured(`row:${props.measure}${part}`) : undefined;
  return (
    // `content-center`: the lines of a wrapping row sit in the middle of its height, so a one-line pair is centred, not at the top.
    <View ref={named("")} class={`${props.minHeightClass ?? "min-h-12"} min-w-0 flex-1 flex-row flex-wrap content-center items-center gap-x-2 gap-y-0.5 py-2`}
      classList={{ "opacity-[.45]": !!props.dimmed }}>
      {/* The label grows, which pushes the value to the right end of its line; a value that wrapped has the line to itself and starts at the left. */}
      <Text ref={named(":label")} class={`max-w-full shrink-0 grow text-[17px] leading-[22px] ${props.labelClass ?? "text-body"}`}>{props.label}</Text>
      <View ref={named(":value")} class="min-w-0 max-w-full flex-row items-center gap-1.5">{props.children}</View>
    </View>
  );
}

/** A segment of a row's value: it shrinks and truncates unless `wrap` is set (for decision-critical hostnames/paths); `middle` keeps both ends when truncated. */
export function ValueText(props: { children: string; middle?: boolean; wrap?: boolean }) {
  return (
    <Text class="min-w-0 shrink text-[17px] text-description" classList={{ truncate: !props.wrap }}
      style={props.wrap ? undefined : { textOverflow: props.middle ? "ellipsis-middle" : "ellipsis" }}>
      {props.children}
    </Text>
  );
}

/** A 48pt row of the iPhone group: the label at the left, the value (and a chevron when it opens something) at the right. */
export function ValueRow(props: { label: string; value?: string; onPress?: () => void; testID?: string; tone?: "danger" }) {
  return (
    <GroupRow onPress={props.onPress} plain={props.tone === "danger"} testID={props.testID} label={props.value ? `${props.label}，${props.value}` : props.label}>
      <LabelValue label={props.label} labelClass={props.tone === "danger" ? "text-danger" : "text-body"} measure={props.testID}>
        <If when={props.value}><ValueText>{props.value!}</ValueText></If>
      </LabelValue>
    </GroupRow>
  );
}

/** The switch of the boards with a 44pt hit area around its 51x31 track. */
export function SwitchControl(props: { checked: boolean; onChange: (next: boolean) => void; label: string; testID?: string; disabled?: boolean }) {
  return (
    <View ref={touch(props.testID)} role="switch" accessible testID={props.testID} accessibilityLabel={props.label}
      accessibilityState={{ checked: props.checked, disabled: !!props.disabled }}
      onPress={() => { if (!props.disabled) props.onChange(!props.checked); }}
      class="shrink-0 items-center justify-center" style={{ minWidth: 56, height: TOUCH }}>
      <ToggleSwitch checked={props.checked} onChange={props.onChange} label={props.label} disabled={props.disabled} />
    </View>
  );
}

/** "锁屏实时活动" with its switch at the right. */
export function SwitchRow(props: { label: string; checked: boolean; onChange: (next: boolean) => void; testID?: string; disabled?: boolean }) {
  return (
    <GroupRow>
      <View class="min-h-12 min-w-0 flex-1 flex-row items-center gap-3 py-2">
        <Text class="min-w-0 flex-1 text-[17px] leading-[22px] text-body" classList={{ "opacity-[.45]": !!props.disabled }}>{props.label}</Text>
        <View class="-mr-0.5 shrink-0"><SwitchControl checked={props.checked} onChange={props.onChange} label={props.label} testID={props.testID} disabled={props.disabled} /></View>
      </View>
    </GroupRow>
  );
}

/** A row that shows its value with the up-down chevrons and opens a sheet of choices (Mobile-Machine's pickers). */
export function PickerRow(props: {
  label: string;
  title?: string;
  choices: readonly Choice[];
  value: string;
  onChange: (id: string) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  testID: string;
  disabled?: boolean;
}) {
  const shown = () => props.choices.find((choice) => choice.id === props.value)?.label ?? "";
  return (
    <>
      <GroupRow plain onPress={props.disabled ? undefined : () => props.setOpen(true)} testID={props.testID} label={`${props.label}，${shown()}`}>
        <LabelValue label={props.label} minHeightClass="min-h-11" dimmed={props.disabled} measure={props.testID}>
          <ValueText>{shown()}</ValueText>
          <View class="shrink-0"><SettingsIcon name="chevrons" size={12} color={token("description")} /></View>
        </LabelValue>
      </GroupRow>
      <ChoiceSheet open={props.open} title={props.title ?? props.label} choices={props.choices} selected={props.value} testID={`${props.testID}:sheet`}
        onSelect={(id) => { if (id !== null && id !== props.value) props.onChange(id); }} onClose={() => props.setOpen(false)} />
    </>
  );
}

/** A bottom sheet with a title row and a close button, for the account page's actions and confirmations. */
export function SheetFrame(props: {
  open: boolean; title: string; onClose: () => void; testID?: string; footer?: JSX.Element; stepLayout?: boolean;
  busy?: () => boolean;
  /** The children may take `request`, which closes the way the cross does (asking first while `dirty`). */
  children: JSX.Element | ((request: () => void) => JSX.Element);
  /** A sheet that holds typed input passes this (#302): the scrim and a swipe then do nothing, and Escape and the cross ask
   * "放弃修改?" first while it is true. A sheet without it is a list of actions or a confirmation and a press outside closes it. */
  dirty?: () => boolean;
  discardTitle?: string;
}) {
  const guarded = props.dirty !== undefined || props.busy !== undefined;
  const guard = closeGuard({ dirty: props.dirty, busy: props.busy, active: () => guarded, close: props.onClose });
  const close = () => { if (guarded) guard.request("button"); else props.onClose(); };
  // Read once: a child that is an element is made on each read of `props.children`.
  const body = () => { const children = props.children; return typeof children === "function" ? children(close) : children; };
  // UIKit already raises the login-method sheet. A second keyboard inset can push the fields offscreen.
  const bottom = () => Math.max(safeArea().bottom, 20) + (platform.os === "ios" && props.stepLayout ? 0 : keyboardFrame().height);
  return (
    <Sheet open={props.open} accessibilityLabel={props.title} {...(guarded ? guardedSheet : { closeOnSwipe: true })}
      popupClass="max-h-[85%] rounded-t-[20px] bg-background"
      popupStyle={{ paddingBottom: bottom() }} backdropClass="bg-overlay"
      onOpenChange={(event) => { if (!event.open) props.onClose(); }}>
      <If when={guard.confirming()} else={
      <View testID={props.testID} class="min-h-0 shrink">
        <View class="min-h-[52px] flex-row items-center gap-2 px-5" classList={{ "shrink-0": !!props.footer || !!props.stepLayout }}>
          <Text role="header" class="min-w-0 flex-1 truncate text-xl font-bold text-title">{props.title}</Text>
          <View ref={touch(`${props.testID ?? "sheet"}:close`)} role="button" testID={`${props.testID ?? "sheet"}:close`} accessibilityLabel="关闭" onPress={close} disabled={guard.busy()}
            class="shrink-0 items-center justify-center disabled:opacity-[.45]" style={{ width: TOUCH, height: TOUCH }}>
            <View class="h-[30px] w-[30px] items-center justify-center rounded-full bg-fill"><Icon name="x" size={14} color={token("description")} /></View>
          </View>
        </View>
        <If when={props.stepLayout} else={<Scroll class="min-h-0 shrink" contentClass="gap-3 px-5 pb-1">{body()}</Scroll>}>
          <View class="min-h-0 shrink gap-3 px-5 pb-1">{body()}</View>
        </If>
        {props.footer}
      </View>
      }><View class="px-5"><MobileDiscardConfirm guard={guard} title={props.discardTitle} /></View></If>
    </Sheet>
  );
}

/** One 44pt row of an action sheet; the destructive one is in the danger color. */
export function ActionRow(props: { label: string; onPress: () => void; testID: string; danger?: boolean }) {
  return (
    <View ref={touch(props.testID)} role="button" testID={props.testID} accessibilityLabel={props.label} onPress={props.onPress}
      class="justify-center border-b border-hairline py-2.5 active:bg-fill-weak" style={{ minHeight: TOUCH }}>
      <Text class="text-[17px]" classList={{ "text-title": !props.danger, "text-danger": !!props.danger }}>{props.label}</Text>
    </View>
  );
}

/** The destructive confirmation pill: at least 44pt, danger tint, wraps long device/target labels inside its own bounds. */
export function DangerPill(props: { label: string; onPress: () => void; testID: string; busy?: boolean; grow?: boolean; /** A press guard's props (ui/decisionGuard): the pill then takes only a press that began after its step settled. */ press?: PressProps }) {
  return (
    <View ref={touch(props.testID)} role="button" testID={props.testID} accessibilityLabel={props.label} disabled={props.busy}
      onPress={(e) => { if (props.busy) return; if (props.press) props.press.onPress(e); else props.onPress(); }}
      onTouchStart={() => props.press?.onTouchStart()} onTouchEnd={() => props.press?.onTouchEnd()} onTouchCancel={() => props.press?.onTouchCancel()}
      class="min-w-0 items-center justify-center rounded-full bg-danger-bg px-4 py-2.5 active:opacity-80"
      classList={{ "flex-1": !!props.grow, "opacity-[.45]": !!props.busy || !!props.press?.dim() }} style={{ minHeight: TOUCH }}>
      <Text class="text-center text-base font-semibold text-danger">{props.label}</Text>
    </View>
  );
}

/** What a destructive action will do, one plain sentence per line. */
export function Consequences(props: { lines: readonly (string | undefined)[] }) {
  return (
    <View class="gap-2">
      <Each of={props.lines.filter((line): line is string => !!line)}>{(line) => (
        <View class="flex-row items-start gap-2.5">
          <View class="mt-2 rounded-full bg-helper" style={{ width: 5, height: 5, flexShrink: 0 }} />
          <Text class="min-w-0 flex-1 text-[15px] leading-[22px] text-subtitle">{line()}</Text>
        </View>
      )}</Each>
    </View>
  );
}

/** A destructive action is never one press: the sheet names what it does and stacks confirmation above 取消 on mobile. */
export function ConfirmSheet(props: {
  open: boolean;
  title: string;
  lines: readonly (string | undefined)[];
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
  testID: string;
  busy?: boolean;
  error?: string | null;
}) {
  return (
    <SheetFrame open={props.open} title={props.title} onClose={props.onClose} testID={props.testID}>
      <Consequences lines={props.lines} />
      <If when={props.error}>{(message) => <Text testID={`${props.testID}:error`} class="text-[15px] text-danger">{message()}</Text>}</If>
      <View class="gap-2 pt-1">
        <DangerPill label={props.confirmLabel} testID={`${props.testID}:confirm`} busy={props.busy} onPress={props.onConfirm} />
        <PillButton label="取消" testID={`${props.testID}:cancel`} onPress={props.onClose} disabled={props.busy} />
      </View>
    </SheetFrame>
  );
}
