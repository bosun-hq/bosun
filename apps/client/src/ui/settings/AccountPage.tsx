import { cleanup, Image, Scroll, signal, Text, token, View, windowSize, type JSX } from "nsh";
import { Dialog, Popover } from "nsh/base";
import type { ConnectionState } from "../../data/types";
import { relayChangeFailureText } from "../../enrollment/relay-choice";
import type { RemovalOutcome } from "../../enrollment/removal-outcome";
import { closeGuard, DiscardConfirm } from "../closeGuard";
import { recoveryTestDirty, relayDirty, renameDirty } from "../../enrollment/dirty";
import { LocalAccountDetachError } from "../../enrollment/local-mode";
import { guardedDialog } from "../closePolicy";
import { Actions, SecretField } from "../enrollment/parts";
import { Button, Dot, Icon } from "../kit";
import { measured } from "../measure";
import circleCheck from "./assets/circle-check.svg";
import github from "./assets/github.svg";
import key from "./assets/key.svg";
import mail from "./assets/mail.svg";
import mini from "./assets/mini.svg";
import more from "./assets/more.svg";
import notebook from "./assets/notebook.svg";
import phone from "./assets/phone.svg";
import server from "./assets/server.svg";
import { Section } from "./parts";
import { removalLines, REMOVING, type RemovalState, type RemovalTracker, visibleRemoval } from "./removal-model";
import { removalTracker } from "./removal-tracker";

export type { SettingsAccount, SettingsDevice } from "./account-types";
import type { SettingsAccount, SettingsDevice } from "./account-types";
import { isPlaceholderName, UNNAMED_MACHINE } from "../../data/machine-name";

const glyphs = { circleCheck, github, key, mail, mini, more, notebook, phone, server };
export type GlyphName = keyof typeof glyphs;

/** A board glyph tinted with a theme token. */
export function Glyph(props: { name: GlyphName; size?: number; tint?: "description" | "helper" | "subtitle" | "success-fg" }) {
  const size = props.size ?? 20;
  return <Image src={glyphs[props.name]} style={{ width: size, height: size, flexShrink: 0, tintColor: token(props.tint ?? "description") }} />;
}

/**
 * The settings dialogs. A press on the scrim does nothing; Escape and the Cancel button (the children may take `request` to call
 * it) go through `closeGuard`: while `dirty` they ask "放弃…?" first, and nothing typed is dropped silently. `dismissable={false}`
 * is a request in flight, which Escape waits for.
 */
export function Modal(props: {
  id: string; title: string; close: () => void; children: JSX.Element | ((request: () => void) => JSX.Element);
  footer?: JSX.Element;
  height?: number; constrainHeight?: boolean; dismissable?: boolean;
  /** Whether closing now loses a typed value. Absent: the dialog holds nothing. */
  dirty?: () => boolean;
  discardTitle?: string;
}) {
  const guard = closeGuard({ dirty: props.dirty, busy: () => props.dismissable === false, close: props.close });
  const request = () => guard.request("button");
  // Read once: a child that is an element is made on each read of `props.children`.
  const body = () => { const children = props.children; return typeof children === "function" ? children(request) : children; };
  const dialogW = () => Math.min(420, Math.max(280, windowSize().width - 32));
  const maxH = () => Math.max(200, windowSize().height - 48);
  const estH = () => Math.min(props.height ?? 240, maxH());
  const contentHeight = () => props.constrainHeight ? estH() : maxH();
  return <Dialog open testID={props.id} animation="fade" accessibilityLabel={props.title}
    {...guardedDialog}
    backdropClass="bg-overlay"
    style={{ width: dialogW(), maxHeight: contentHeight(), marginLeft: Math.max(16, (windowSize().width - dialogW()) / 2), marginTop: Math.max(24, (windowSize().height - estH()) / 2) }}
    class="rounded-2xl bg-surface px-6 py-5 shadow-lg">
    <View ref={measured(`desk:modal:${props.id}`)} class="min-h-0 shrink gap-3.5" style={{ maxHeight: Math.max(160, contentHeight() - 40) }}>
    <If when={guard.confirming()} else={<>
      <Text class="shrink-0 text-lg font-medium leading-[26px] text-title">{props.title}</Text>
      <Scroll ref={measured(`desk:modal-scroll:${props.id}`)} class="min-h-0 shrink" contentClass="gap-3.5">
        {body()}
      </Scroll>
      {props.footer}
    </>}><DiscardConfirm guard={guard} title={props.discardTitle} /></If>
    </View>
  </Dialog>;
}

/** The dialogs' consequence list: a 6pt dot per line. */
export function Bullets(props: { lines: (string | undefined)[] }) {
  return <View class="gap-2">
    <Each of={props.lines.filter((line): line is string => !!line)}>{line => <View class="flex-row items-start gap-3">
      <View class="mt-2 rounded-full bg-helper" style={{ width: 6, height: 6, flexShrink: 0 }} />
      <Text class="min-w-0 flex-1 text-sm leading-[22px] text-subtitle">{line()}</Text>
    </View>}</Each>
  </View>;
}

/** `.btn-danger`: the destructive confirmation pill. */
export function DangerButton(props: { id: string; label: string; text?: string; busy?: boolean; disabled?: boolean; onPress: () => void }) {
  return <View ref={measured(`desk:danger:${props.id}`)} testID={props.id} role="button" accessibilityLabel={props.label} disabled={props.disabled} onPress={props.onPress}
    class="h-8 min-w-0 max-w-full shrink items-center justify-center rounded-full bg-danger-bg px-3.5" classList={{ "opacity-40": !!props.busy }}>
    <Text class="min-w-0 max-w-full truncate text-sm font-medium text-danger">{props.text ?? props.label}</Text>
  </View>;
}

/** The board's quiet header and row actions (管理登录方式, 更改): medium title-colour text, no fill. */
export function TextButton(props: { id: string; label: string; onPress: () => void }) {
  return <View testID={props.id} role="button" accessibilityLabel={props.label} onPress={props.onPress}
    class="h-7 shrink-0 items-center justify-center rounded-full px-2 hover:bg-fill-weak active:bg-fill">
    <Text class="text-[13px] font-medium text-title">{props.label}</Text>
  </View>;
}

function RelayDialog(props: { change: (address: string) => Promise<void>; close: () => void }) {
  const value = signal("");
  const busy = signal(false);
  const error = signal<string | null>(null);
  const confirm = async () => {
    const address = value().trim();
    if (!address || busy()) return;
    busy.set(true);
    error.set(null);
    try { await props.change(address); props.close(); }
    catch (failure) {
      // Only this client's own fixed wording: never the relay's or the runtime's message.
      error.set(relayChangeFailureText(failure));
      busy.set(false);
    }
  };
  return <Modal id="settings-relay-dialog" title="更改服务器？" close={props.close} height={380} dismissable={!busy()}
    dirty={() => relayDirty(value())} discardTitle="放弃服务器地址?">{(request) => <>
    <SecretField id="settings-relay-input" label="服务器地址" autoFocus value={value()} masked={false}
      set={next => { value.set(next); if (error()) error.set(null); }} submit={() => void confirm()} disabled={busy()} />
    <Bullets lines={["这台设备上的登录信息和密钥会被清除", "之后用新服务器重新登录；原服务器上的账号不受影响"]} />
    <If when={error()}>{message => <Text testID="settings-relay-error" class="text-sm text-danger">{message()}</Text>}</If>
    <View class="mt-1.5 flex-row items-center justify-end gap-2">
      <View class="shrink-0"><Button testID="settings-relay-cancel" label="取消" variant="tertiary" onPress={request} disabled={busy()} /></View>
      <DangerButton id="settings-relay-confirm" label="更改并退出登录" text={busy() ? "正在检查…" : "更改并退出登录"} busy={busy() || !value().trim()}
        onPress={() => { if (!busy()) void confirm(); }} />
    </View>
  </>}</Modal>;
}

function RenameDialog(props: { device: SettingsDevice; rename: (name: string) => Promise<void>; close: () => void }) {
  // The stand-in word for a machine with no name is not a name anybody chose: the field starts empty and says it as a placeholder.
  const start = isPlaceholderName(props.device.name) ? "" : props.device.name;
  const value = signal(start);
  const failed = signal(false);
  const canSave = () => { const name = value().trim(); return name !== "" && name !== props.device.name; };
  const save = async () => {
    if (!canSave()) return;
    try { await props.rename(value()); props.close(); } catch { failed.set(true); }
  };
  return <Modal id="settings-rename-dialog" title="重命名" close={props.close} height={220}
    dirty={() => renameDirty(value(), start)} discardTitle="放弃修改?">{(request) => <>
    <SecretField id="settings-rename-input" label="名称" autoFocus value={value()} set={value.set} submit={() => void save()} disabled={false} masked={false}
      placeholder={start === "" ? UNNAMED_MACHINE : undefined} />
    <If when={failed()}><Text class="text-sm text-danger">名称未能保存，请重试。</Text></If>
    <Actions>
      <View class="flex-1" />
      <Button testID="settings-rename-cancel" label="取消" variant="tertiary" onPress={request} />
      <Button testID="settings-rename-save" label="保存" variant="primary" disabled={!canSave()} onPress={() => void save()} />
    </Actions>
  </>}</Modal>;
}

function SecurityCodeDialog(props: { device: SettingsDevice; code: string[]; close: () => void }) {
  return <Modal id="settings-security-dialog" title={`${props.device.name} 的安全码`} close={props.close} height={240}>
    <View testID="settings-security-code" class="self-start rounded-xl bg-fill-weak px-5 py-3">
      <Text class="font-mono text-base font-semibold text-title">{props.code.slice(0, 4).join(" ")}</Text>
      <Text class="font-mono text-base font-semibold text-title">{props.code.slice(4).join(" ")}</Text>
    </View>
    <Actions><View class="flex-1" /><Button testID="settings-security-close" label="完成" variant="primary" onPress={props.close} /></Actions>
  </Modal>;
}

function RecoveryTestDialog(props: { test: (code: string) => Promise<boolean>; close: () => void }) {
  const value = signal("");
  const state = signal<"idle" | "busy" | "ok" | "no">("idle");
  cleanup(() => value.set(""));
  const submit = async () => {
    const code = value().trim();
    if (!code || state() === "busy" || state() === "ok") return;
    state.set("busy");
    try {
      const matches = await props.test(code);
      if (matches) value.set("");
      state.set(matches ? "ok" : "no");
    } catch { state.set("no"); }
  };
  return <Modal id="settings-recovery-dialog" title="测试恢复码" close={props.close} height={260}
    dirty={() => recoveryTestDirty(value(), state())} discardTitle="放弃恢复码?">{(request) => <>
    <SecretField id="settings-recovery-input" label="恢复码" autoFocus value={value()} set={next => { value.set(next); if (state() === "no") state.set("idle"); }}
      submit={() => void submit()} disabled={state() === "busy" || state() === "ok"} />
    <If when={state() === "ok"}><Text testID="settings-recovery-ok" class="text-sm font-medium text-success-fg">恢复码有效</Text></If>
    <If when={state() === "no"}><Text testID="settings-recovery-mismatch" class="text-sm text-danger">恢复码不匹配，请检查你保存的那份。</Text></If>
    <Actions>
      <View class="flex-1" />
      <If when={state() !== "ok"} else={<Button testID="settings-recovery-close" label="完成" variant="primary" onPress={props.close} />}>
        <Button testID="settings-recovery-cancel" label="取消" variant="tertiary" onPress={request} />
        <Button testID="settings-recovery-submit" label={state() === "busy" ? "正在检查…" : "测试"} variant="primary"
          disabled={state() === "busy" || !value().trim()} onPress={() => void submit()} />
      </If>
    </Actions>
  </>}</Modal>;
}

function SignOutDialog(props: { signOut: () => Promise<void>; close: () => void }) {
  const busy = signal(false);
  const failed = signal<string | null>(null);
  const confirm = async () => {
    busy.set(true);
    failed.set(null);
    try { await props.signOut(); }
    catch (error) {
      failed.set(error instanceof LocalAccountDetachError ? error.message : "退出未完成，请重试。");
      busy.set(false);
    }
  };
  return <Modal id="settings-signout-dialog" title="退出登录？" close={props.close} height={260} dismissable={!busy()}>
    <Bullets lines={["这台设备上的登录信息和密钥会被清除", "草稿原文保留在本机，重新登录同一账号后可查看", "之后需要重新登录，并由可信设备批准或使用恢复码"]} />
    <If when={failed()}>{message => <Text class="text-sm text-danger">{message()}</Text>}</If>
    <View class="mt-1.5 flex-row items-center justify-end gap-2">
      <View class="shrink-0"><Button testID="settings-signout-cancel" label="取消" variant="tertiary" onPress={props.close} disabled={busy()} /></View>
      <DangerButton id="settings-signout-confirm" label="退出登录" text={busy() ? "正在退出…" : "退出登录"} busy={busy()}
        onPress={() => { if (!busy()) void confirm(); }} />
    </View>
  </Modal>;
}

function RemoveDialog(props: { device: SettingsDevice; remove: () => void; close: () => void; note?: string | undefined }) {
  const name = () => props.device.name;
  return <Modal id="settings-remove-dialog" title={`移除 ${name()}？`} close={props.close} height={320}>
    <Bullets lines={removalLines(props.device)} />
    <If when={props.note}>{(text) => <Text testID="settings-remove-note" class="text-sm text-warning-fg">{text()}</Text>}</If>
    <View class="mt-1.5 flex-row items-center justify-end gap-2">
      <View class="shrink-0"><Button testID="settings-remove-cancel" label="取消" variant="tertiary" onPress={props.close} /></View>
      <DangerButton id="settings-remove-confirm" label={`移除 ${name()}`} onPress={props.remove} />
    </View>
  </Modal>;
}

function glyphOf(device: SettingsDevice): GlyphName {
  if (device.kind === "machine") return "server";
  if (device.platform?.startsWith("iOS")) return "phone";
  return /mini/i.test(device.name) ? "mini" : "notebook";
}

export function MenuItem(props: { id: string; label: string; danger?: boolean; onPress: () => void }) {
  return <View testID={props.id} role="button" accessibilityLabel={props.label} onPress={props.onPress}
    class="h-8 justify-center rounded-lg px-2.5 hover:bg-fill-weak active:bg-fill-weak">
    <Text class="text-sm" classList={{ "text-title": !props.danger, "text-danger": !!props.danger }}>{props.label}</Text>
  </View>;
}

function DeviceRow(props: {
  device: SettingsDevice; first?: boolean; rename?: () => void; securityCode?: () => void; remove?: () => void;
  removal?: RemovalState;
}) {
  const menu = signal(false);
  const choose = (action?: () => void) => () => { menu.set(false); action?.(); };
  const removed = () => !!props.device.removed;
  const detail = () => [props.device.kind === "machine" ? "机器" : props.device.machine ? "客户端 · 机器" : "客户端",
    props.device.platform, props.device.removed ? `已于 ${props.device.removed}移除` : props.device.added ? `添加于 ${props.device.added}` : undefined].filter(Boolean).join(" · ");
  // A removal in flight, or one that did not finish, belongs to a device the verified roster still lists; once it lists it removed, the row is 已移除.
  const removal = () => visibleRemoval(props.device, props.removal);
  const pending = () => removal()?.state === "pending";
  const status = () => removed() ? "已移除" : pending() ? REMOVING : props.device.online === true ? "在线" : props.device.online === false ? (props.device.lastSeen ? `${props.device.lastSeen}在线` : "离线") : undefined;
  const failure = () => { const r = removal(); return r?.state === "failed" ? r.text : undefined; };
  const retry = () => { const r = removal(); return r?.state === "failed" && r.retry; };
  const hasMenu = () => !removed() && !pending() && !!(props.rename || props.securityCode || props.remove);
  return <View testID={`settings-device:${props.device.id}`} class="min-h-[58px] flex-row items-center gap-3.5 px-1 py-2.5"
    classList={{ "border-t border-hairline": !props.first }}>
    <Glyph name={glyphOf(props.device)} tint={removed() ? "helper" : "description"} />
    <View class="min-w-0 flex-1">
      <View class="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
        <Text class="min-w-0 shrink text-sm font-medium leading-[22px]" classList={{ "text-title": !removed(), "text-helper": removed() }}>{props.device.name}</Text>
        <If when={props.device.current}><View class="h-5 shrink-0 justify-center rounded-full bg-fill-weak px-2"><Text class="text-xs font-medium text-subtitle">这台设备</Text></View></If>
      </View>
      <Text class="text-xs leading-[18px]" classList={{ "text-description": !removed(), "text-helper": removed() }}>{detail()}</Text>
      <If when={failure()}>{text => <Text testID={`settings-device-removal:${props.device.id}`} class="text-xs leading-[18px] text-danger">{text()}</Text>}</If>
    </View>
    <If when={retry() && props.remove}>
      <View class="shrink-0"><Button testID={`settings-device-retry:${props.device.id}`} label="重试" variant="tertiary" compact onPress={props.remove} /></View>
    </If>
    <If when={status()}>{text => <View testID={pending() ? `settings-device-removing:${props.device.id}` : undefined} class="shrink-0 flex-row items-center gap-1.5">
      <If when={!removed() && !pending()}><Dot color={props.device.online ? "bg-success" : "bg-fill-strong"} /></If>
      <Text class="text-xs text-description">{text()}</Text>
    </View>}</If>
    <If when={hasMenu()} else={<If when={removed() || pending()}><View class="w-8 shrink-0" /></If>}>
      <Popover open={menu()} onOpenChange={({ open }) => menu.set(open)} placement="bottom" align="end"
        trigger={<View testID={`settings-device-menu:${props.device.id}`} role="button" accessibilityLabel={`${props.device.name} 的更多操作`}
          class="h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill"><Glyph name="more" size={18} tint="subtitle" /></View>}
        popupClass="w-[184px] rounded-xl border border-hairline bg-popover p-1 shadow-md">
        <If when={props.rename}>
          <MenuItem id={`settings-device-rename:${props.device.id}`} label="重命名" onPress={choose(props.rename)} />
        </If>
        <If when={props.securityCode}>
          <MenuItem id={`settings-device-security:${props.device.id}`} label="查看安全码" onPress={choose(props.securityCode)} />
        </If>
        <If when={props.remove}>
          <MenuItem id={`settings-device-remove:${props.device.id}`} label="移除设备" danger onPress={choose(props.remove)} />
        </If>
      </Popover>
    </If>
  </View>;
}

const relayState: Record<ConnectionState, string> = {
  connected: "在线", connecting: "正在连接", reconnecting: "重新连接中", offline: "离线", needs_recovery: "需要恢复同步",
};

const groups = [
  { id: "clients", title: "客户端", filter: (d: SettingsDevice) => d.kind === "client" && !d.removed },
  { id: "machines", title: "机器", filter: (d: SettingsDevice) => d.kind === "machine" && !d.removed },
  { id: "removed", title: "已移除", filter: (d: SettingsDevice) => !!d.removed },
];

export function AccountPage(props: { account?: SettingsAccount; addDevice?: () => void; /** 管理登录方式: opens the in-app 登录方式 page. */ openLoginMethods?: () => void;
  /** More to say before removing a device. */ removalNote?: (device: string) => string | undefined }) {
  type Overlay = { kind: "rename" | "security" | "remove"; device: SettingsDevice } | { kind: "recovery" | "signout" | "relay" };
  const overlay = signal<Overlay | null>(null);
  const close = () => overlay.set(null);
  const device = (kind: "rename" | "security" | "remove") => { const o = overlay(); return o && o.kind === kind && "device" in o ? o.device : null; };
  // An entry is read only while the verified roster still lists the device (DeviceRow), so it clears by itself.
  const removals = props.account?.removals ?? removalTracker();
  const removeNow = (target: SettingsDevice) => {
    const run = props.account?.removeDevice;
    return run ? removals.run(target, device => run(device as SettingsDevice)) : Promise.resolve();
  };
  const grouped = () => groups.map(group => ({ ...group, items: props.account?.devices?.filter(group.filter) ?? [] })).filter(group => group.items.length > 0);
  const initial = () => (props.account?.name ?? props.account?.email ?? "").slice(0, 1).toUpperCase();
  return <View testID="settings-account-page" class="gap-8 pt-4">
    <If when={props.account?.name || props.account?.email}>
      <View class="flex-row items-center gap-3.5">
        <View class="h-12 w-12 shrink-0 items-center justify-center rounded-full bg-fill">
          <Text class="text-lg font-semibold text-title">{initial()}</Text>
        </View>
        <View class="min-w-0 flex-1">
          <If when={props.account?.name}><Text testID="settings-account-name" class="text-[17px] font-semibold leading-6 text-title">{props.account?.name}</Text></If>
          <If when={props.account?.email}><Text class="text-[13px] leading-[22px] text-subtitle">{props.account?.email}</Text></If>
          <If when={props.account?.loginMethods}><Text class="text-xs leading-[22px] text-description">{`登录方式：${props.account?.loginMethods}`}</Text></If>
        </View>
        <If when={props.openLoginMethods}><TextButton id="settings-manage-login" label="管理登录方式" onPress={() => props.openLoginMethods?.()} /></If>
      </View>
    </If>
    <If when={props.account?.relay}>{relay => <Section title="服务器">
      <View class="min-h-[58px] flex-row items-center gap-3.5 px-1 py-2.5">
        <Glyph name="server" />
        <View class="min-w-0 flex-1">
          <Text testID="settings-relay" class="font-mono text-sm font-medium leading-[22px] text-title">{relay()}</Text>
          <Text class="text-xs leading-[18px] text-description">中继只转发加密后的数据，看不到对话内容</Text>
        </View>
        <If when={props.account?.connection}>{state => <View testID="settings-relay-state" class="shrink-0 flex-row items-center gap-1.5">
          <Dot color={state() === "connected" ? "bg-success" : "bg-fill-strong"} />
          <Text class="text-xs text-description">{relayState[state()]}</Text>
        </View>}</If>
        <If when={props.account?.changeRelay}><TextButton id="settings-relay-change" label="更改" onPress={() => overlay.set({ kind: "relay" })} /></If>
      </View>
    </Section>}</If>
    <If when={props.account?.recoverySaved || props.account?.testRecovery}>
      <Section title="恢复码">
        <View class="min-h-[71px] flex-row items-center gap-3.5 rounded-[14px] border border-hairline bg-surface px-4 py-3.5 shadow-xs">
          <If when={props.account?.recoverySaved}><Glyph name="circleCheck" tint="success-fg" /></If>
          <View class="min-w-0 flex-1">
            <If when={props.account?.recoverySaved}>{saved => <Text testID="settings-recovery-status" class="text-sm font-medium leading-[22px] text-title">{`已于 ${saved()}确认保存`}</Text>}</If>
            <Text class="text-xs leading-[18px] text-description">恢复码创建后无法再次查看。可以随时输入它，确认手里那份仍然有效。</Text>
          </View>
          <If when={props.account?.testRecovery}>
            <View class="shrink-0"><Button testID="settings-recovery-test" label="测试恢复码" compact onPress={() => overlay.set({ kind: "recovery" })} /></View>
          </If>
        </View>
      </Section>
    </If>
    <If when={grouped().length > 0 || props.addDevice}>
      <Section title="设备" action={<If when={props.addDevice}><Button testID="settings-add-device" label="添加设备" compact variant="primary"
        leading={<Icon name="plus" size={14} color={token("primary-foreground")} />} onPress={props.addDevice} /></If>}>
        <Each of={grouped()} key={group => group.id}>{(group, groupIndex) => <View>
          <Text class="px-1 pb-0.5 text-[11px] font-semibold tracking-[0.04em] text-description" classList={{ "pt-1.5": groupIndex() === 0, "pt-4": groupIndex() !== 0 }}>{group().title}</Text>
          <Each of={group().items} key={device => device.id}>{(item, index) => <DeviceRow device={item()} first={index() === 0}
            rename={props.account?.rename ? () => overlay.set({ kind: "rename", device: item() }) : undefined}
            securityCode={props.account?.securityCode?.(item().id) ? () => overlay.set({ kind: "security", device: item() }) : undefined}
            removal={removals.of(item().id)}
            remove={props.account?.removeDevice && !item().current ? () => overlay.set({ kind: "remove", device: item() }) : undefined} />}</Each>
        </View>}</Each>
        <View class="flex-row flex-wrap items-center px-1 pt-3">
          <Text class="text-xs leading-[18px] text-description">Mac / iPhone：在新设备上登录后到这里批准。Linux 机器：运行</Text>
          <View class="ml-1 rounded-[5px] bg-fill-weak px-1.5"><Text class="font-mono text-xs leading-[18px] text-subtitle">bosun join</Text></View>
          <Text class="text-xs leading-[18px] text-description">。</Text>
        </View>
      </Section>
    </If>
    <If when={props.account?.signOut}>
      <View class="border-t border-hairline pt-5">
        <View class="self-start"><Button testID="settings-signout" label="退出登录" variant="tertiary" onPress={() => overlay.set({ kind: "signout" })} /></View>
      </View>
    </If>
    <If when={device("rename")}>{item => <RenameDialog device={item()} close={close}
      rename={name => props.account!.rename!(item().id, name)} />}</If>
    <If when={device("security")}>{item => <SecurityCodeDialog device={item()} close={close} code={props.account?.securityCode?.(item().id) ?? []} />}</If>
    <If when={overlay()?.kind === "recovery" ? props.account?.testRecovery : undefined}>{test => <RecoveryTestDialog test={test()} close={close} />}</If>
    <If when={overlay()?.kind === "relay" ? props.account?.changeRelay : undefined}>{change => <RelayDialog change={change()} close={close} />}</If>
    <If when={overlay()?.kind === "signout" ? props.account?.signOut : undefined}>{signOut => <SignOutDialog signOut={signOut()} close={close} />}</If>
    <If when={props.account?.removeDevice ? device("remove") : null}>{target => <RemoveDialog device={target()} close={close} note={props.removalNote?.(target().id)}
      remove={() => { const chosen = target(); close(); void removeNow(chosen); }} />}</If>
  </View>;
}
