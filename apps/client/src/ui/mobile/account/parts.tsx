// The pieces the account pages share (Mobile-Account-Flow): the full-screen page, its title and lead, the logo tile,
// the 44pt text field with the focus ring, the warning card, text buttons and the secondary pill with a glyph.
// Colours and sizes are the theme's tokens and the iPhone kit's; nothing is a raw colour.
import { digitsSize } from "../layout-rules";
import type { PressProps } from "../../decisionGuard";
import { cleanup, Image, keyboardFrame, safeArea, Scroll, signal, Text, token, View, type JSX, type ViewRef } from "nsh";
import { Input } from "nsh/base";
import mark from "../../../../assets/brand/bosun-mark-on-dark.svg";
import alert from "../../../../assets/icons/alert.svg";
import { enrollmentMessage, type EnrollmentError } from "../../../enrollment/adapter";
import { PillButton, TOUCH } from "../kit";
import { expiryText, sasGroups, sasSpoken } from "./model";
import { touch } from "../touch";

/** A full-screen account page: it keeps clear of the status bar, the home indicator and the keyboard, and scrolls when the
 * content (or the keyboard) leaves it too little room. */
export function AccountPage(props: { testID: string; header?: JSX.Element; children: JSX.Element; footer?: JSX.Element; center?: boolean }) {
  return (
    <View testID={props.testID} class="min-h-0 flex-1 bg-background"
      style={{ paddingTop: safeArea().top, paddingBottom: Math.max(safeArea().bottom, keyboardFrame().height), paddingLeft: safeArea().left, paddingRight: safeArea().right }}>
      {props.header}
      <Scroll keyboardShouldPersistTaps="handled" class="min-h-0 flex-1" contentClass="px-5 pb-6" contentStyle={props.center ? { flexGrow: 1 } : undefined}>
        {props.children}
      </Scroll>
      {props.footer}
    </View>
  );
}

/** The 52pt title row of a page (保存你的恢复码): 22pt semibold. */
export function PageTitle(props: { children: JSX.Element }) {
  return (
    <View class="h-[52px] justify-center">
      <Text role="header" class="text-[22px] font-semibold leading-7 text-title">{props.children}</Text>
    </View>
  );
}

/** The 15pt line under a title. */
export function Lead(props: { children: JSX.Element; testID?: string }) {
  return <Text testID={props.testID} class="text-[15px] leading-[21px] text-subtitle">{props.children}</Text>;
}

/** The 64pt dark logo tile of the sign-in page. It stays dark in both appearances: the flag's pole is light. */
export function LogoTile() {
  return (
    <View class="items-center justify-center rounded-[14px] bg-primary dark:border dark:border-hairline dark:bg-surface" style={{ width: 64, height: 64 }}>
      <Image src={mark} accessibilityLabel="Bosun" style={{ width: 46, height: 46 }} />
    </View>
  );
}

/** A labelled single-line field: 44pt with the 2pt focus ring of the board. The frame keeps its size while the ring grows. */
export function Field(props: {
  testID: string; label: string; value: string; onChange: (value: string) => void; onSubmit?: () => void;
  placeholder?: string; disabled?: boolean; autoFocus?: boolean; mono?: boolean; masked?: boolean; trailing?: JSX.Element;
  keyboardType?: "email-address" | "default"; autoComplete?: "email" | "off"; capitalize?: "none" | "characters";
}) {
  return (
    <View class="gap-1.5">
      <Text class="px-1 text-[13px] font-medium text-description">{props.label}</Text>
      <View class="flex-row items-center rounded-[10px] bg-surface" style={{ height: TOUCH }}>
        <Input testID={props.testID} accessibilityLabel={props.label} value={props.value} autoFocus={props.autoFocus}
          onChange={({ value }) => props.onChange(value)} onSubmit={() => props.onSubmit?.()}
          placeholder={props.placeholder} disabled={props.disabled} masked={props.masked}
          autoCorrect={false} autoCapitalize={props.capitalize ?? "none"} keyboardType={props.keyboardType ?? "default"} autoComplete={props.autoComplete ?? "off"}
          returnKeyType="go"
          focusStyle={{ borderColor: token("focus"), borderWidth: 2 }}
          class={`h-full min-w-0 flex-1 rounded-[10px] border border-input bg-surface px-3.5 text-[17px] text-title ${props.mono ? "font-mono" : ""}`} />
        {props.trailing}
      </View>
    </View>
  );
}

/** The warning card of the boards (the recovery warning, a failed step): an amber ring and glyph, the text in `--title`. */
export function WarningCard(props: { children: JSX.Element; testID?: string; role?: "alert" }) {
  return (
    <View testID={props.testID} role={props.role} class="flex-row gap-2.5 rounded-xl border border-warning-border bg-warning-bg px-3.5 py-3">
      <Image src={alert} style={{ width: 18, height: 18, marginTop: 1, tintColor: token("warning-fg") }} />
      <Text class="min-w-0 flex-1 text-sm leading-5 text-title">{props.children}</Text>
    </View>
  );
}

/** What went wrong, in this client's own fixed wording (never a server's text). */
export function ErrorCard(props: { code: EnrollmentError; afterMs?: number; host?: string }) {
  return <WarningCard testID="enrollment-error" role="alert">{enrollmentMessage(props.code, props.afterMs, props.host)}</WarningCard>;
}

/** A plain text button, 44pt tall (返回登录, 取消请求, 换个邮箱). */
export function TextButton(props: { testID: string; label: string; onPress: () => void; disabled?: boolean; strong?: boolean }) {
  return (
    <View ref={touch(props.testID)} role="button" testID={props.testID} accessibilityLabel={props.label} disabled={props.disabled}
      onPress={() => { if (!props.disabled) props.onPress(); }}
      class="items-center justify-center px-2 active:opacity-60" classList={{ "opacity-[.45]": !!props.disabled }} style={{ minHeight: TOUCH, minWidth: TOUCH }}>
      <Text class="text-[15px] text-title" classList={{ "font-semibold": !!props.strong }}>{props.label}</Text>
    </View>
  );
}

/** A full-width pill; the primary one is the page's one main action. */
export function Wide(props: { testID: string; label: string; onPress: () => void; primary?: boolean; disabled?: boolean; leading?: JSX.Element }) {
  return (
    <View class="flex-row">
      <PillButton testID={props.testID} label={props.label} onPress={props.onPress} variant={props.primary ? "primary" : "secondary"}
        disabled={props.disabled} grow leading={props.leading} />
    </View>
  );
}

/** The 14pt-radius card of a big number or code: the sheet's confirmation digits, the joining side's copy of them. */
export function DigitsCard(props: { children: JSX.Element }) {
  return <View class="items-center gap-1.5 rounded-[14px] bg-fill-weak p-4">{props.children}</View>;
}

/** The six confirmation digits, large and in equal-width type so both devices line up ("482 913"). A screen reader says them one by one. */
export function BigDigits(props: { sas: string; testID: string }) {
  // 44pt as drawn on the board; narrower than that only when the digits would not fit the row (a 320pt phone): the whole code stays visible.
  const width = signal(0);
  const text = () => sasGroups(props.sas);
  const size = () => digitsSize(width(), text().length);
  return (
    <View class="w-full items-center" onLayout={({ bounds }) => width.set(bounds.size.width)}>
      <Text testID={props.testID} accessibilityLabel={sasSpoken(props.sas)} class="font-mono font-bold text-title"
        style={{ fontSize: size(), lineHeight: Math.round(size() * 52 / 44), letterSpacing: size() * 6 / 44 }}>{text()}</Text>
    </View>
  );
}

/** "请求将在 4:52 后过期", counting down in text (never in a colour). */
export function Countdown(props: { deadline: number; testID?: string; class?: string }) {
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1_000);
  cleanup(() => clearInterval(timer));
  return <Text testID={props.testID} class={props.class ?? "text-[13px] leading-[18px] text-description"}>{expiryText(props.deadline, now())}</Text>;
}

/** One of two pills sharing a row (拒绝 / 批准, 返回 / 恢复账号): each takes half. */
export function Half(props: { testID: string; label: string; onPress?: () => void; press?: PressProps; viewRef?: (view: ViewRef | null | undefined) => void; onLayout?: () => void; primary?: boolean; disabled?: boolean }) {
  return <PillButton testID={props.testID} label={props.label} onPress={props.onPress} press={props.press} viewRef={props.viewRef} onLayout={props.onLayout} variant={props.primary ? "primary" : "secondary"} disabled={props.disabled} grow />;
}
