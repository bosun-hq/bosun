// 批准新设备 (Mobile-Account-Flow 3): a bottom sheet over whatever page is open when another device asks to join. It is a view over the
// desktop's `sponsor()` flow, so every rule stays there: the request is pinned, the six digits come from the authenticated
// handshake, and "批准" is this device's own signed approval (`commitClient` / `commitMachine`); nothing else can approve.
//
// The platform's Face ID check before approving is not drawn: nsh has no biometric API, and the board's row only means
// something when it is real. It is a data gap, not a disabled row.
import { cleanup, computed, context, effect, Text, token, untracked, View } from "nsh";
import { Sheet } from "nsh/base";
import type { sponsor } from "../../../enrollment/sponsor";
import { closeGuard } from "../../closeGuard";
import { guardedSheet } from "../../closePolicy";
import { decisionGuard } from "../../decisionGuard";
import { Icon, Spinner } from "../../kit";
import type { MobileEnv } from "../env";
import { HeaderButton, MobileDiscardConfirm, PillButton, TOUCH } from "../kit";
import { approvalSheetDirty, approvalStep, sasGroups, type ApprovalStep } from "./model";
import { BigDigits, Countdown, DigitsCard, Half, WarningCard } from "./parts";
import { enrollmentMessage } from "../../../enrollment/adapter";

type Sponsor = ReturnType<typeof sponsor>;

/** The sponsor flow of the signed-in account, given by whoever mounts the shell (`MobileVerified`). Without it no sheet opens. */
export const ApprovalLink = context<{ flow: Sponsor } | undefined>(undefined);

/** Opens the approval sheet for a pairing request. The shell calls it when a request arrives (`attachApprovals`); a push
 * notification's handler calls it with the notice id. The sponsor pins its oldest pending request, so that is the one the sheet
 * works on; with none pending the sheet says the request has expired. */
export function presentApproval(env: MobileEnv, request: string): void {
  if (env.nav.sheet()?.kind === "approve-device") return;
  env.nav.present({ kind: "approve-device", request });
}

/** Called once by the shell: a request that arrives while the account is open opens its sheet, once per request. A request the
 * person dismissed is not forced back; it opens again from a notification's `presentApproval`. */
export function attachApprovals(env: MobileEnv): void {
  const link = ApprovalLink();
  if (!link) return;
  const shown = new Set<string>();
  effect(() => {
    const first = link.flow.inbox()[0];
    if (!first || shown.has(first.id) || env.nav.sheet()) return;
    shown.add(first.id);
    untracked(() => presentApproval(env, first.id));
  });
}

const deviceIcon = (platform: string) => /linux|server/i.test(platform) ? "server" : /iphone|ipad|ios|android/i.test(platform) ? "smartphone" : "laptop";

export function ApproveDeviceSheet(props: { env: MobileEnv; request: string }) {
  const link = ApprovalLink();
  if (!link) return null;
  const flow = link.flow;
  const busy = flow.task.busy;
  const machine = flow.inbox().find((item) => item.id === props.request)?.role === "machine" || flow.inbox()[0]?.role === "machine";
  // Opening the sheet starts the request: the sponsor pins the notice and the handshake gives the six digits. Nothing is approved by it.
  untracked(() => {
    flow.show("approval");
    if (flow.panel()?.kind === "approval") flow.startComparison();
    else flow.task.error.set("expired");
  });
  const step = () => approvalStep(flow.panel(), flow.task.error());
  const only = <K extends ApprovalStep["kind"]>(kind: K) => computed(() => {
    const current = step();
    return current.kind === kind ? current as Extract<ApprovalStep, { kind: K }> : null;
  });
  const sasStep = only("sas");
  const previewStep = only("preview");
  const clientStep = only("client");
  const machineStep = only("machine");
  // 拒绝 / 批准 / 添加 add a device or a machine to the account: each step's pair waits out the press delay from the moment that step shows,
  // and a press decides only with its press-down on that button.
  const decide = decisionGuard({
    key: () => {
      const s = step();
      if (s.kind === "preview") return `preview|${s.device}|${s.sas}|${s.expiresAt}|${s.wrongAttempts}`;
      return `${s.kind}|${JSON.stringify("sas" in s ? s.sas : "idCode" in s ? s.idCode : "")}`;
    },
  });
  const failure = computed(() => { const current = step(); return current.kind === "ended" ? current.error : null; });
  let open = true;
  cleanup(() => { open = false; });
  const close = () => {
    flow.task.error.set(null);
    flow.show(null);
    props.env.nav.dismiss();
  };
  // A request that is finished (approved, rejected) closes its sheet; a failed or expired one stays to say so.
  // The flow clears its panel a moment before it sets the error of a failed request, so the check waits for both to be written.
  effect(() => {
    const current = step();
    if (current.kind === "ended" && !current.error) {
      void Promise.resolve().then(() => {
        const settled = untracked(step);
        if (open && settled.kind === "ended" && !settled.error) close();
      });
    }
  });
  // A press on the scrim or a swipe does nothing (the request is forgotten when the sheet closes); the cross and Escape ask first
  // while the digits or a device to decide on are shown.
  const guard = closeGuard({ dirty: () => approvalSheetDirty(step().kind), busy, resetOn: () => step().kind, close });
  const title = machine ? "新机器请求加入" : "新设备请求加入";
  const subtitle = () => {
    const current = step();
    if (current.kind === "preview") return `${current.name} · ${current.platform}`;
    if (current.kind === "client") return `${current.name} · ${current.platform}`;
    if (current.kind === "machine") return current.detail ?? `${current.name} · ${current.platform}`;
    return undefined;
  };
  const icon = () => {
    const current = step();
    if (current.kind === "preview") return current.role === "machine" ? "server" : deviceIcon(current.platform);
    return machine ? "server" : current.kind === "client" ? deviceIcon(current.platform) : "laptop";
  };
  return (
    <Sheet open accessibilityLabel={title} grabber grabberClass="my-2.5 h-[5px] w-9 self-center rounded-full bg-fill-strong"
      {...guardedSheet}
      popupClass="rounded-t-2xl bg-surface px-6" popupStyle={{ paddingBottom: Math.max(24, props.env.bottomInset()) }} backdropClass="bg-overlay">
      <If when={guard.confirming()} else={
      <View testID="approve-sheet" class="gap-3.5">
        <View class="flex-row items-center gap-3">
          <View class="items-center justify-center rounded-xl bg-fill" style={{ width: TOUCH, height: TOUCH }}>
            <Icon name={icon()} size={24} color={token("title")} />
          </View>
          <View class="min-w-0 flex-1">
            <Text role="header" class="text-[17px] font-semibold leading-6 text-title">{title}</Text>
            <If when={subtitle()}>{(line) => <Text testID="approve-subtitle" class="text-[13px] leading-[18px] text-description">{line()}</Text>}</If>
            <If when={sasStep()}>{(current) => <Countdown deadline={current().expiresAt} testID="approve-expiry" />}</If>
            <If when={previewStep()}>{(current) => <Countdown deadline={current().expiresAt} testID="approve-expiry" />}</If>
          </View>
          <HeaderButton icon="x" label="关闭" testID="approve-close" disabled={busy()} onPress={() => guard.request("button")} />
        </View>
        <If when={step().kind === "connecting"}>
          <DigitsCard><View testID="approve-connecting" class="h-[52px] flex-row items-center gap-2.5"><Spinner size={18} /><Text class="text-sm text-subtitle">正在连接…</Text></View></DigitsCard>
        </If>
        <If when={previewStep()}>{(preview) => <>
          <DigitsCard>
            <Text class="text-sm text-subtitle">选择新设备上显示的数字</Text>
            <View class="w-full flex-row gap-2 pt-1" ref={decide.rowRef} onLayout={decide.onLayout}>
              <Each of={preview().choices} key="index">
                {(choice, index) => (
                  <View class="flex-1">
                    <PillButton testID={`approve-sas-choice-${index()}`} label={sasGroups(choice())} grow
                      disabled={busy() || decide.locked()}
                      press={decide.press(`choice-${index()}`, () => flow.chooseSas(choice()))} />
                  </View>
                )}
              </Each>
            </View>
          </DigitsCard>
          <If when={flow.task.error() === "mismatch_retry"}>
            <WarningCard testID="approve-retry" role="alert">{enrollmentMessage("mismatch_retry")}</WarningCard>
          </If>
          <View class="flex-row">
            <PillButton testID="approve-reject" label="这不是我" grow disabled={busy() || decide.locked()}
              press={decide.press("reject", () => flow.decide(false), { narrow: true })} />
          </View>
        </>}</If>
        <If when={sasStep()}>{(sas) => <>
          <DigitsCard>
            <Text class="text-sm text-subtitle">请确认新设备上显示的数字一致</Text>
            <BigDigits sas={sas().sas} testID="approve-sas" />
          </DigitsCard>
          <View class="flex-row gap-2">
            <Half testID="approve-reject" label="拒绝" disabled={busy() || decide.locked()} press={decide.press("reject", () => flow.decide(false), { narrow: true })} />
            <Half testID="approve-confirm" label={busy() ? "正在批准…" : "批准"} primary disabled={busy() || decide.locked()} press={decide.press("confirm", () => flow.decide(true))} viewRef={decide.rowRef} onLayout={decide.onLayout} />
          </View>
          <View class="flex-row items-center justify-center gap-1.5">
            <Icon name="alert" size={14} color={token("warning-fg")} />
            <Text class="text-[13px] leading-[18px] text-description">数字不一致？拒绝并检查网络环境</Text>
          </View>
        </>}</If>
        <If when={clientStep()}>
          <DigitsCard><Text class="text-center text-sm leading-5 text-subtitle">批准后，这台设备可以访问此账号的会话密钥。</Text></DigitsCard>
          <View class="flex-row gap-2">
            <Half testID="approve-reject" label="拒绝" disabled={busy() || decide.locked()} press={decide.press("reject", () => flow.commitClient(false), { narrow: true })} />
            <Half testID="approve-confirm" label={busy() ? "正在批准…" : "批准"} primary disabled={busy() || decide.locked()} press={decide.press("confirm", () => flow.commitClient(true))} viewRef={decide.rowRef} onLayout={decide.onLayout} />
          </View>
        </If>
        <If when={machineStep()}>{(item) => <>
          <If when={item().idCode}>{(code) => (
            <DigitsCard>
              <Text class="text-sm text-subtitle">识别码</Text>
              <Text testID="approve-id-code" class="text-center font-mono text-[15px] font-medium leading-6 text-title">{code().join(" · ")}</Text>
              <Text class="text-center text-[13px] leading-[18px] text-description">与终端里的识别码一致才添加。</Text>
            </DigitsCard>
          )}</If>
          <View class="flex-row gap-2">
            <Half testID="approve-reject" label="拒绝" disabled={busy() || decide.locked()} press={decide.press("reject", () => flow.declineMachine(), { narrow: true })} />
            <Half testID="approve-confirm" label={busy() ? "正在添加…" : "添加"} primary disabled={busy() || decide.locked()} press={decide.press("confirm", () => flow.commitMachine())} viewRef={decide.rowRef} onLayout={decide.onLayout} />
          </View>
        </>}</If>
        <If when={failure()}>{(code) => <>
          <WarningCard testID="approve-error" role="alert">{enrollmentMessage(code(), flow.task.retryAfter(), flow.task.host())}</WarningCard>
          <View class="flex-row"><PillButton testID="approve-done" label="完成" variant="primary" grow onPress={close} /></View>
        </>}</If>
      </View>
      }><MobileDiscardConfirm guard={guard} title="放弃验证?" keepLabel="继续核对" /></If>
    </Sheet>
  );
}
