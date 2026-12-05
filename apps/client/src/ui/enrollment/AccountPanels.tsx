import { Text, View } from "nsh";
import type { VerifiedEnrollment } from "../../enrollment/adapter";
import type { LinuxDaemonInstall } from "../../enrollment/linuxServer";
import type { sponsor } from "../../enrollment/sponsor";
import { decisionGuard } from "../decisionGuard";
import { Button, Icon, ink } from "../kit";
import { sponsorPanelDirty } from "../../enrollment/dirty";
import { MachineDialogs } from "./MachineDialogs";
import { Actions, Body, EnrollmentDialog, ErrorText, recoveryWarning, SasCode, SasExpiry } from "./parts";

type Sponsor = ReturnType<typeof sponsor>;

export function AccountPanels(props: { account: VerifiedEnrollment; flow: Sponsor; linuxInstall?: LinuxDaemonInstall | null }) {
  const f = props.flow;
  const busy = f.task.busy;
  const close = () => f.show(null);
  const error = () => <If when={f.task.error()}>{(code) => <ErrorText code={code()} afterMs={f.task.retryAfter()} host={f.task.host()} />}</If>;
  const sas = () => {
    const current = f.panel();
    return current?.kind === "sas" ? current : null;
  };
  const client = () => {
    const current = f.panel();
    return current?.kind === "confirm-client" ? current : null;
  };
  // Letting a new device in: each step's buttons wait out the press delay from the moment that step shows, and a press decides only with
  // its press-down on that button (the device is added to the account: a higher stake than a command).
  const approvalGuard = decisionGuard({ key: () => `join-approval|${f.panel()?.kind ?? ""}` });
  const sasGuard = decisionGuard({ key: () => `join-sas|${sas()?.sas ?? ""}|${sas()?.expiresAt ?? ""}` });
  const clientGuard = decisionGuard({ key: () => `confirm-client|${client()?.name ?? ""}|${client()?.device ?? ""}` });
  return (
    <>
      <If when={!f.panel() && (f.inbox().length > 0 || f.task.error())}>
        <View class="absolute bottom-4 right-4 w-[320px] gap-3 rounded-2xl border border-hairline bg-surface p-4 shadow-lg">
          {error()}
          <Actions>
            <If when={f.task.error()}>
              <Button label="关闭" onPress={() => f.task.error.set(null)} />
            </If>
            <If when={f.inbox().length > 0}>
              <Button testID="review-join-notice" label={f.inbox()[0]?.role === "machine" ? "新机器请求加入" : "新设备请求加入"} variant="primary" onPress={() => f.show("approval")} />
            </If>
          </Actions>
        </View>
      </If>
      <If when={f.panel()?.kind === "account"}>
        <EnrollmentDialog id="account-settings" title="账号与加密" busy={false} close={close} hideClose>
          <View class="gap-1 rounded-xl bg-fill-weak p-3.5">
            <Text class="text-sm font-medium text-title">{props.account.accountLabel}</Text>
            <Body>{`当前可信客户端 · ${props.account.deviceLabel}`}</Body>
          </View>
          <Text class="text-sm font-medium text-title">加入新的客户端</Text>
          <Body>在新设备上登录同一个账号，然后在可信设备上对比验证码并批准。你也可以在新设备上使用恢复码。</Body>
          <Body>{recoveryWarning}</Body>
          <Actions>
            <Button testID="account-add-machine" label="添加机器" onPress={() => f.show("add-machine")} />
            <Button label="完成" onPress={close} />
          </Actions>
        </EnrollmentDialog>
      </If>
      <If when={f.panel()?.kind === "approval"}>
        <EnrollmentDialog id="join-approval" title="新设备请求加入" busy={false} close={close}>
          <Body>如果你刚在新设备上登录，请开始验证并对比两台设备的验证码。</Body>
          <Actions>
            <Button testID="sponsor-decline" label="拒绝" press={approvalGuard.press("decline", () => f.decide(false), { narrow: true })} disabled={busy() || approvalGuard.locked()} viewRef={approvalGuard.rowRef} onLayout={approvalGuard.onLayout} />
            <Button testID="sponsor-compare" label={busy() ? "正在连接…" : "开始验证"} variant="primary"
              onPress={f.startComparison} disabled={busy()} />
          </Actions>
        </EnrollmentDialog>
      </If>
      <If when={sas()}>
        {(item) => (
          // 取消验证 abandons a handshake that cannot be resumed, so it asks like Escape does.
          <EnrollmentDialog id="join-sas" title="新设备请求加入" busy={busy()} close={close} hideClose
            dirty={() => sponsorPanelDirty("sas")} discardTitle="放弃验证?" keepLabel="继续核对">
            {(request) => <>
              <Body>请确认新设备上显示的数字一致。</Body>
              <SasCode code={item().sas} />
              <SasExpiry expiresAt={item().expiresAt} />
              <Actions>
                <Button testID="sponsor-sas-cancel" label="取消验证" variant="tertiary" onPress={request} disabled={busy()} />
                <Button testID="sponsor-sas-decline" label="拒绝" press={sasGuard.press("decline", () => f.decide(false), { narrow: true })} disabled={busy() || sasGuard.locked()} />
                <Button testID="sponsor-sas-approve" label="数字相同" variant="primary" press={sasGuard.press("approve", () => f.decide(true))} disabled={busy() || sasGuard.locked()} viewRef={sasGuard.rowRef} onLayout={sasGuard.onLayout} />
              </Actions>
              <View class="flex-row items-center gap-1.5"><Icon name="alert" size={12} color={ink.warningFg} /><Text class="text-xs leading-4 text-description">数字不一致？拒绝并检查网络环境</Text></View>
            </>}
          </EnrollmentDialog>
        )}
      </If>
      <If when={client()}>
        {(item) => (
          <EnrollmentDialog id="confirm-client" title="批准这台设备加入？" busy={busy()} close={close}
            dirty={() => sponsorPanelDirty("confirm-client")} discardTitle="放弃验证?" keepLabel="继续核对">
            <Text class="text-sm font-medium text-title">{item().name}</Text>
            <Body>{`${item().platform} · ${item().device}`}</Body>
            <Body>批准后，这台设备可以访问此账号的会话密钥。</Body>
            <Actions>
              <Button testID="decline-client" label="拒绝" press={clientGuard.press("decline", () => f.commitClient(false), { narrow: true })} disabled={busy() || clientGuard.locked()} />
              <Button testID="commit-client" label="批准加入" variant="primary" press={clientGuard.press("commit", () => f.commitClient(true))} disabled={busy() || clientGuard.locked()} viewRef={clientGuard.rowRef} onLayout={clientGuard.onLayout} />
            </Actions>
          </EnrollmentDialog>
        )}
      </If>
      <MachineDialogs flow={f} linuxInstall={props.linuxInstall} />
    </>
  );
}
