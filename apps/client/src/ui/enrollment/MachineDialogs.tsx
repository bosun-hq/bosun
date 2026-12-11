// Desktop-Link-Machine: choose the machine type, then connect locally or verify a remote pairing.
// Pairing codes and commands stay in the sponsor panel and are never logged.
import { cleanup, Clipboard, signal, Text, token, View, windowSize, type JSX } from "nsh";
import { Dialog } from "nsh/base";
import type { sponsor } from "../../enrollment/sponsor";
import { closeGuard, DiscardConfirm } from "../closeGuard";
import { machineCodeDirty, sponsorPanelDirty } from "../../enrollment/dirty";
import { linuxInstallCommand, linuxPairingCommand, linuxRunLine, linuxStepHeight, type LinuxDaemonInstall } from "../../enrollment/linuxServer";
import { guardedDialog } from "../closePolicy";
import { decisionGuard } from "../decisionGuard";
import { Button, Icon, ink, type IconName } from "../kit";
import { ErrorText, SecretField } from "./parts";

type Sponsor = ReturnType<typeof sponsor>;

const WIDTH = 480;

/**
 * The board's dialog: 480pt, 16pt radius, 24pt inset; the title row is 32pt, the footer 40pt. A press on the scrim does nothing;
 * Escape goes through `closeGuard` (it asks first while `dirty`), and so does a footer button that is given as a function of
 * `request`. Every dialog here has its own Cancel, Reject or 返回 button, so there is no cross.
 */
function LinkDialog(props: {
  id: string; title: string; height: number; close: () => void;
  children: JSX.Element; footer: JSX.Element | ((request: () => void) => JSX.Element);
  /** Whether closing now loses a typed pairing code or a handshake in progress. */
  dirty?: () => boolean;
  discardTitle?: string;
  keepLabel?: string;
}) {
  const guard = closeGuard({ dirty: props.dirty, close: props.close });
  const request = () => guard.request("button");
  const footer = () => { const content = props.footer; return typeof content === "function" ? content(request) : content; };
  return (
    <Dialog
      open
      testID={props.id}
      animation="fade"
      accessibilityLabel={props.title}
      {...guardedDialog}
      backdropClass="bg-overlay"
      style={{
        width: Math.min(WIDTH, windowSize().width - 32),
        marginLeft: Math.max(16, (windowSize().width - WIDTH) / 2),
        marginTop: Math.max(32, (windowSize().height - props.height) / 2),
      }}
      class="rounded-2xl bg-surface px-6 pb-4 pt-4 shadow-lg"
    >
      <If when={guard.confirming()} else={<>
        <View class="h-8 justify-center">
          <Text class="text-[17px] font-semibold text-title">{props.title}</Text>
        </View>
        <View class="mt-3">{props.children}</View>
        <View class="mt-3 h-10 flex-row items-center justify-end gap-2">{footer()}</View>
      </>}><DiscardConfirm guard={guard} title={props.discardTitle} keepLabel={props.keepLabel} /></If>
    </Dialog>
  );
}

function Spinner() {
  return (
    <View class="h-[18px] w-[18px]">
      <View class="absolute inset-0 rounded-full border-2 border-fill-medium" />
      <View class="absolute inset-0 animate-spin">
        <Icon name="spinner" size={18} color={ink.subtitle} />
      </View>
    </View>
  );
}

function Step(props: { done: boolean; label: string }) {
  return (
    <View class="flex-row items-center gap-1">
      <If when={props.done}><Icon name="check" size={14} color={token("success")} /></If>
      <Text class={`text-xs ${props.done ? "font-medium text-title" : "text-helper"}`}>{props.label}</Text>
    </View>
  );
}

function platformName(platform: string) {
  return /^linux/i.test(platform) ? "Linux" : /^(darwin|mac)/i.test(platform) ? "macOS" : platform;
}

function ChoiceRow(props: { icon: IconName; label: string; last?: boolean; children: JSX.Element }) {
  return (
    <View class={`flex-row items-center gap-4 px-1 ${props.last ? "h-14" : "h-[57px] border-b border-hairline"}`}>
      <Icon name={props.icon} size={16} color={ink.description} />
      <View class="min-w-0 flex-1">
        <Text class="text-sm font-medium text-title">{props.label}</Text>
      </View>
      {props.children}
    </View>
  );
}

function CopyButton(props: { text: string; testID: string }) {
  const copied = signal(false);
  const failed = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => { if (timer !== undefined) clearTimeout(timer); });
  // Clipboard access can be denied; say so on the button instead of failing silently.
  const label = () => (failed() ? "复制失败" : copied() ? "已复制" : "复制");
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={label()}
      onPress={() => {
        void Clipboard.writeText(props.text).then(() => {
          failed.set(false);
          copied.set(true);
          if (timer !== undefined) clearTimeout(timer);
          timer = setTimeout(() => copied.set(false), 1_500);
        }, () => failed.set(true));
      }}
      class="h-7 items-center justify-center rounded-full bg-primary-foreground/15 px-3 active:bg-primary-foreground/25"
    >
      <Text class="text-sm font-medium text-primary-foreground">{label()}</Text>
    </View>
  );
}

function MachineCodeDialog(props: { flow: Sponsor; close: () => void }) {
  // The code is kept by the flow: a failed check returns to the choice and the code is still here on the next try.
  const code = props.flow.pairingCode;
  const busy = props.flow.task.busy;
  const submit = () => {
    if (busy() || !code().trim()) return;
    props.flow.prepareRemoteMachine(code());
  };
  return (
    <LinkDialog id="machine-code" title="添加远程机器" height={254} close={props.close} dirty={() => machineCodeDirty(code())}
      discardTitle="放弃配对码?" footer={(request) => (
      <>
        <Button testID="close-machine-code" label="取消" variant="tertiary" onPress={request} />
        <Button testID="submit-machine-code" label={busy() ? "正在连接…" : "验证"} variant="primary"
          disabled={busy() || !code().trim()} onPress={submit} />
      </>
    )}>
      <View class="gap-4">
        <Text class="text-sm leading-5 text-description">在目标机器上运行 bosun login（或 bosun join），然后粘贴配对码或配对链接。</Text>
        <SecretField id="remote-machine-code" label="配对码" autoFocus value={code()} set={code.set} disabled={busy()} submit={submit} />
      </View>
    </LinkDialog>
  );
}

/** A dark, copyable command, as in the board's Linux step. */
function CommandBox(props: { id: string; command: string; copyID: string }) {
  return (
    <View class="min-h-[60px] flex-row items-center gap-3 rounded-xl bg-primary px-4 py-3">
      <Text testID={props.id} class="min-w-0 flex-1 select-text font-mono text-[13px] leading-[18px] text-primary-foreground">{props.command}</Text>
      <CopyButton text={props.command} testID={props.copyID} />
    </View>
  );
}

/**
 * `linuxInstall` is the daemon installer's address; omitted, it is `LINUX_DAEMON_INSTALL` (null until the signed download is
 * provisioned). Only the validated command from `linuxInstallCommand` is ever drawn. Production passes nothing; a test injects one.
 */
export function MachineDialogs(props: { flow: Sponsor; linuxInstall?: LinuxDaemonInstall | null }) {
  const f = props.flow;
  const install = () => (props.linuxInstall === undefined ? linuxInstallCommand() : linuxInstallCommand(props.linuxInstall));
  const busy = f.task.busy;
  const close = () => f.show(null);
  const cancel = <Button testID="close-add-machine" label="取消" variant="tertiary" onPress={close} />;
  const connectLocal = () => {
    const current = f.panel();
    return current?.kind === "connect-local" ? current : null;
  };
  const linux = () => {
    const current = f.panel();
    return current?.kind === "linux" ? current : null;
  };
  const machineSas = () => {
    const current = f.panel();
    return current?.kind === "machine-sas" ? current : null;
  };
  const machine = () => {
    const current = f.panel();
    return current?.kind === "confirm-machine" ? current : null;
  };
  // Adding a remote machine to the account: each step's buttons wait out the press delay from the moment that step shows, and a press decides
  // only with its press-down on that button.
  const sasGuard = decisionGuard({ key: () => `machine-sas|${machineSas()?.sas ?? ""}` });
  const machineGuard = decisionGuard({ key: () => `confirm-machine|${machine()?.platform ?? ""}|${(machine()?.idCode ?? []).join(" ")}` });
  return (
    <>
      <If when={f.panel()?.kind === "add-machine"}>
        <LinkDialog id="add-machine" title="添加其他设备" height={240} close={close} footer={cancel}>
          <If when={f.task.error()}>{(code) => <View class="pb-3"><ErrorText code={code()} afterMs={f.task.retryAfter()} host={f.task.host()} /></View>}</If>
          <ChoiceRow icon="laptop" label="另一台 Mac 或 iPhone">
            <Button testID="pair-other-mac" label="了解" compact onPress={() => f.show("other-mac")} />
          </ChoiceRow>
          <ChoiceRow icon="server" label="Linux 服务器或虚拟机" last>
            <Button testID="pair-linux-machine" label="继续" compact disabled={busy()} onPress={f.canInvite ? f.inviteLinux : f.enterMachineCode} />
          </ChoiceRow>
        </LinkDialog>
      </If>
      <If when={connectLocal()}>
        {(item) => (
          <LinkDialog id="connect-local" title="连接这台电脑" height={184} close={close} footer={cancel}>
            <View class="h-10 flex-row items-center gap-2.5">
              <Spinner />
              <Text class="text-sm text-description">
                {item().stage === "starting" ? "正在连接本机守护进程…" : "正在关联到当前账号…"}
              </Text>
            </View>
          </LinkDialog>
        )}
      </If>
      <If when={f.panel()?.kind === "other-mac"}>
        <LinkDialog id="add-other-mac" title="添加另一台设备" height={208} close={close}
          footer={<><Button testID="close-other-mac" label="返回" onPress={() => f.show("add-machine")} /><Button testID="other-mac-code" label="输入配对码" variant="primary" onPress={f.enterMachineCode} /></>}>
          <Text class="text-sm leading-5 text-description">在另一台 Mac 或 iPhone 上打开 Bosun 并登录同一个账号，然后在这里对比 6 位验证码并批准一次即可完成。也可以在另一台机器上运行 bosun join 并验证配对码。</Text>
        </LinkDialog>
      </If>
      <If when={f.panel()?.kind === "machine-code"}>
        <MachineCodeDialog flow={f} close={close} />
      </If>
      <If when={linux()}>
        {(item) => (
          <LinkDialog id="add-linux" title="添加 Linux 服务器" height={linuxStepHeight(install(), item().command ?? "")} close={close} footer={cancel}>
            <If when={linuxRunLine(install())}>{line => <Text testID="linux-run" class="mb-3 text-sm leading-5 text-description">{line()}</Text>}</If>
            <If when={install()}>{(command) => <View class="mb-3"><CommandBox id="install-command" command={command()} copyID="copy-install-command" /></View>}</If>
            <If when={item().command} else={<View class="min-h-[60px] rounded-xl bg-primary" />}>
              {(command) => <CommandBox id="join-command" command={linuxPairingCommand(command(), install())} copyID="copy-join-command" />}
            </If>
            <View class="mt-4 h-5 flex-row items-center gap-2.5">
              <Spinner />
              <Text class="text-[13px] text-description">等待机器连接…</Text>
            </View>
          </LinkDialog>
        )}
      </If>
      <If when={machineSas()}>
        {(item) => (
          <LinkDialog id="machine-sas" title="核对验证码" height={236} close={close} dirty={() => sponsorPanelDirty("machine-sas")}
            discardTitle="放弃验证?" keepLabel="继续核对" footer={
            <>
              <Button testID="machine-sas-decline" label="拒绝" variant="tertiary" disabled={busy() || sasGuard.locked()} press={sasGuard.press("decline", () => f.decideMachineSas(false), { narrow: true })} />
              <Button testID="machine-sas-approve" label="继续" variant="primary" disabled={busy() || sasGuard.locked()} press={sasGuard.press("approve", () => f.decideMachineSas(true))} viewRef={sasGuard.rowRef} onLayout={sasGuard.onLayout} />
            </>
          }>
            <View class="h-[52px] flex-row items-center justify-between rounded-xl border border-hairline px-4">
              <Text class="text-xs text-description">验证码</Text>
              <Text testID="enrollment-sas" class="font-mono text-[15px] font-medium text-title">{item().sas}</Text>
            </View>
            <Text class="mt-3 text-xs leading-5 text-description">与终端里的数字一致，并在终端输入 y 后继续。</Text>
          </LinkDialog>
        )}
      </If>
      <If when={machine()}>
        {(item) => (
          <LinkDialog id="confirm-machine" title="添加这台机器？" height={284} close={close}
            dirty={() => sponsorPanelDirty("confirm-machine")} discardTitle="放弃验证?" keepLabel="继续核对"
            footer={
              <>
                <Button testID="decline-machine" label="拒绝" variant="tertiary" disabled={busy() || machineGuard.locked()} press={machineGuard.press("decline", () => f.declineMachine(), { narrow: true })} />
                <Button testID="commit-machine" label={item().idCode ? "识别码一致，添加" : "添加"} variant="primary" disabled={busy() || machineGuard.locked()} press={machineGuard.press("commit", () => f.commitMachine())} viewRef={machineGuard.rowRef} onLayout={machineGuard.onLayout} />
              </>
            }>
            <View class="gap-2.5 rounded-xl border border-hairline p-4">
              <View class="flex-row gap-3">
                <View class="pt-0.5">
                  <Icon name={/linux/i.test(item().platform) ? "server" : "monitor"} size={18} color={ink.description} />
                </View>
                <View class="min-w-0 flex-1">
                  <Text class="text-[15px] font-medium text-title">{item().name}</Text>
                  <Text class="text-xs leading-5 text-description">{item().detail ?? platformName(item().platform)}</Text>
                </View>
              </View>
              <If when={item().idCode}>
                {(code) => (
                  <View class="gap-1">
                    <Text class="text-xs text-description">识别码</Text>
                    <Text testID="machine-id-code" class="font-mono text-xs font-medium text-title">{code().join(" · ")}</Text>
                  </View>
                )}
              </If>
            </View>
            <If when={item().idCode}>
              <Text class="mt-3 text-xs leading-5 text-description">与终端里的识别码一致才添加。</Text>
            </If>
          </LinkDialog>
        )}
      </If>
    </>
  );
}
