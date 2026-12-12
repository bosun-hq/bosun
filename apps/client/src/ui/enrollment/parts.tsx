import { cleanup, Image, signal, Text, token, View, windowSize, type JSX } from "nsh";
import { Dialog, Input } from "nsh/base";
import mark from "../../../assets/brand/bosun-mark-on-dark.svg";
import { enrollmentMessage, type EnrollmentError } from "../../enrollment/adapter";
import { closeGuard, DiscardConfirm } from "../closeGuard";
import { guardedDialog } from "../closePolicy";
import { Icon, IconButton, ink } from "../kit";

/** The brand tile of Desktop-Onboarding: the signal flag on a dark tile (Logo-Final, "字标与侧边栏"). */
export function LogoTile(props: { size: number }) {
  return (
    <View class="items-center justify-center bg-primary dark:border dark:border-hairline dark:bg-surface"
      style={{ width: props.size, height: props.size, borderRadius: Math.round(props.size * 0.25) }}>
      <Image src={mark} accessibilityLabel="Bosun" style={{ width: Math.round(props.size * 0.72), height: Math.round(props.size * 0.72) }} />
    </View>
  );
}

export const recoveryWarning = "如果所有可信设备都丢失且没有恢复码，任何人都无法恢复你的数据。";

/** Board dialog title: 18px on a 24px line, so the first glyph sits where the board puts it. */
export function DialogTitle(props: { children: JSX.Element }) {
  return <Text class="text-lg font-semibold leading-6 text-title">{props.children}</Text>;
}

export function Body(props: { children: JSX.Element }) {
  return <Text class="text-sm leading-5 text-description">{props.children}</Text>;
}

export function ErrorText(props: { code: EnrollmentError; afterMs?: number; host?: string }) {
  return (
    <View class="flex-row items-start gap-2 rounded-[10px] border border-danger-border bg-danger-bg px-3 py-2.5">
      <View class="mt-0.5 shrink-0">
        <Icon name="alert" size={14} color={ink.danger} />
      </View>
      <Text testID="enrollment-error" class="min-w-0 flex-1 text-xs leading-[18px] text-danger">
        {enrollmentMessage(props.code, props.afterMs, props.host)}
      </Text>
    </View>
  );
}

export function Actions(props: { children: JSX.Element }) {
  return <View class="flex-row flex-wrap items-center gap-2 pt-1">{props.children}</View>;
}

export function SecretField(props: {
  id: string; label: string; value: string; set: (value: string) => void; submit: () => void; disabled: boolean;
  masked?: boolean;
  /** Focus the field when it is drawn, so it is focused again after 继续填写. */
  autoFocus?: boolean;
  /** 44pt tall, for the phone. */
  tall?: boolean;
  /** Shown while the field is empty; never a value. */
  placeholder?: string;
}) {
  return (
    <View style={{ gap: 6 }}>
      <Text class="text-xs font-semibold text-subtitle">{props.label}</Text>
      <Input
        testID={props.id}
        accessibilityLabel={props.label}
        value={props.value}
        placeholder={props.placeholder}
        onChange={({ value }) => props.set(value)}
        onSubmit={props.submit}
        disabled={props.disabled}
        autoFocus={props.autoFocus}
        autoCorrect={false}
        autoCapitalize="none"
        masked={props.masked ?? true}
        focusStyle={{ borderColor: token("focus"), borderWidth: 2 }}
        class={`${props.tall ? "h-11" : "h-9"} rounded-[10px] border border-input bg-surface px-3 font-mono text-sm text-title`}
      />
    </View>
  );
}

export function SasCode(props: { code: string }) {
  return (
    // Two groups of three, as on Desktop-Join-Approval: heavy monospace digits, the groups far apart.
    <View accessible testID="enrollment-sas" accessibilityLabel={props.code} class="flex-row items-center justify-center gap-6 py-2">
      <Text class="font-mono text-4xl font-bold text-title">{props.code.slice(0, 3)}</Text>
      <Text class="font-mono text-4xl font-bold text-title">{props.code.slice(3)}</Text>
    </View>
  );
}

export function SasExpiry(props: { expiresAt: number }) {
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1_000);
  cleanup(() => clearInterval(timer));
  const label = () => {
    const seconds = Math.max(0, Math.ceil((props.expiresAt - now()) / 1_000));
    return `请求 ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} 后过期`;
  };
  return <View class="items-center"><Body>{label()}</Body></View>;
}

/**
 * A dialog over the account page. A press on the scrim does nothing. Escape and the close button (the 32pt cross, absent when the
 * dialog has its own 完成 or 取消) go through `closeGuard`: with something to lose (`dirty`) they ask "放弃…?" first.
 * `children` may be a function of `request`, for a footer button that closes the same way.
 */
export function EnrollmentDialog(props: {
  id: string; title: string; busy: boolean; close: () => void;
  children: JSX.Element | ((request: () => void) => JSX.Element);
  /** Whether closing now loses a handshake in progress. */
  dirty?: () => boolean;
  /** No cross: the dialog's own footer button closes it. */
  hideClose?: boolean;
  discardTitle?: string;
  keepLabel?: string;
}) {
  const guard = closeGuard({ dirty: props.dirty, busy: () => props.busy, close: props.close });
  const request = () => guard.request("button");
  // Read once: a child that is an element is made on each read of `props.children`.
  const body = () => { const children = props.children; return typeof children === "function" ? children(request) : children; };
  return (
    <Dialog
      open
      testID={props.id}
      animation="fade"
      accessibilityLabel={props.title}
      {...guardedDialog}
      backdropStyle={{ backgroundColor: token("overlay") }}
      style={{ boxShadow: "0 12px 24px -4px rgba(0,0,0,.06), 0 0 1px rgba(0,0,0,.1)", width: Math.min(420, windowSize().width - 32), marginLeft: Math.max(16, (windowSize().width - 420) / 2), marginTop: 110 }}
      class="gap-4 rounded-2xl bg-surface p-6"
    >
      <If when={guard.confirming()} else={<>
        <DialogTitle>{props.title}</DialogTitle>
        {body()}
        {/* Last, so nothing later in the dialog is drawn over it. */}
        <If when={!props.hideClose}>
          <View class="absolute right-3 top-3">
            <IconButton testID={`${props.id}-close`} icon="x" label="关闭" disabled={props.busy} onPress={request} />
          </View>
        </If>
      </>}><DiscardConfirm guard={guard} title={props.discardTitle} keepLabel={props.keepLabel} /></If>
    </Dialog>
  );
}
