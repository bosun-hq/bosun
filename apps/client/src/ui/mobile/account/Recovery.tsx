// 恢复码 (Mobile-Account-Flow 2) and its confirmation (Desktop-Onboarding 5). The eight groups are secret material: they are
// shown on this page only, copied or handed to the password manager only on a press, never logged, never in an accessibility
// label, and the page keeps no copy of them (the flow clears its own when the account is created, as on the desktop).
import { cleanup, Clipboard, Image, Share, signal, Text, token, View } from "nsh";
import { Checkbox } from "nsh/base";
import copyGlyph from "../../../../assets/icons/copy.svg";
import { describeError } from "../../../enrollment/diagnostics";
import type { onboarding } from "../../../enrollment/onboarding";
import { Icon, ink } from "../../kit";
import { PillButton, TOUCH } from "../kit";
import { touch } from "../touch";
import { cleanGroup, recoveryText } from "./model";
import { AccountPage, ErrorCard, Field, Lead, PageTitle, WarningCard } from "./parts";

type Flow = ReturnType<typeof onboarding>;

/** The failure lines: only a failure gets a line of its own, success shows on the button. */
const failureText = {
  copy: "无法复制到剪贴板，请稍后再试。",
  share: "无法打开密码管理器，请改用复制。",
} as const;

export function RecoveryPage(props: { form: Flow; groups: readonly string[] }) {
  const status = signal("");
  const copied = signal(false);
  const working = signal(false);
  // The share sheet is offered only where the platform has one and the app may show it (the `share` capability).
  const canShare = signal(false);
  void Share.available().then(canShare.set, () => canShare.set(false));
  let alive = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => { alive = false; clearTimeout(timer); });
  const run = async (action: "copy" | "share") => {
    if (working()) return;
    working.set(true);
    status.set("");
    const text = recoveryText(props.groups);
    try {
      if (action === "copy") {
        await Clipboard.writeText(text);
        if (alive) {
          copied.set(true);
          clearTimeout(timer);
          timer = setTimeout(() => copied.set(false), 2_000);
        }
      } else await Share.show({ title: "Bosun 恢复码", text });
    } catch (error) {
      // The real cause goes to the app log; the code itself never does.
      console.error(`recovery ${action} failed: ${describeError(error).split(text).join("[redacted]").split(text.replaceAll("-", "")).join("[redacted]")}`);
      if (alive) status.set(failureText[action]);
    } finally { if (alive) working.set(false); }
  };
  return (
    <AccountPage testID="account-recovery">
      <View class="gap-3.5">
        <PageTitle>保存你的恢复码</PageTitle>
        <Lead>只会显示这一次。用于在所有设备都不可用时找回账号。</Lead>
        <View testID="recovery-code" class="gap-3 rounded-xl bg-fill-weak px-[18px] py-4">
          <Each of={[0, 1, 2, 3]} key="index">
            {(row) => (
              <View class="flex-row gap-4">
                <Each of={[row() * 2, row() * 2 + 1]} key="index">
                  {(n) => (
                    <View class="flex-1 gap-0.5">
                      <Text class="text-[11px] leading-[14px] text-description">{n() + 1}</Text>
                      <Text testID={`recovery-group:${n() + 1}`} class="font-mono text-[17px] font-semibold leading-[26px] text-title"
                        style={{ letterSpacing: 1 }}>{props.groups[n()]}</Text>
                    </View>
                  )}
                </Each>
              </View>
            )}
          </Each>
        </View>
        <View class="flex-row gap-2.5">
          <PillButton testID="recovery-copy" label={copied() ? "已复制" : "复制"} grow disabled={working()} onPress={() => void run("copy")}
            leading={<Image src={copyGlyph} style={{ width: 16, height: 16, tintColor: token("title") }} />} />
          <If when={canShare()}>
            <PillButton testID="recovery-share" label="存到密码管理器" grow disabled={working()} onPress={() => void run("share")}
              leading={<Icon name="key" size={16} color={token("title")} />} />
          </If>
        </View>
        <If when={status()}>{(line) => <Text testID="recovery-export-status" role="alert" class="px-1 text-[13px] text-warning-fg">{line()}</Text>}</If>
        <WarningCard>
          <Text class="font-semibold">这是找回账号的唯一方式。</Text>所有设备都丢失且没有恢复码时，任何人（包括我们）都无法恢复你的数据。
        </WarningCard>
        <Checkbox ref={touch("recovery-saved-checkbox")} testID="recovery-saved-checkbox" accessibilityLabel="我已妥善保存" checked={props.form.saved()} disabled={working()}
          onChange={({ checked }) => props.form.saved.set(checked)} class="flex-row items-center gap-3" style={{ minHeight: TOUCH }}
          focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("focus") }}
          indicatorClass="h-[22px] w-[22px] items-center justify-center rounded-md border border-input checked:border-primary checked:bg-primary"
          indicator={<If when={props.form.saved()}><Icon name="check" size={16} color={ink.onPrimary} /></If>}>
          <Text class="text-base text-title">我已妥善保存</Text>
        </Checkbox>
        <View class="flex-row justify-end">
          <View class="w-24 flex-row">
            <PillButton testID="enrollment-saved" label="继续" variant="primary" grow disabled={!props.form.saved() || working()} onPress={props.form.confirmSaved} />
          </View>
        </View>
      </View>
    </AccountPage>
  );
}

/** 确认恢复码: two of the eight groups are asked back, so the person must have kept it. Wrong input is reported in place and kept. */
export function ConfirmRecoveryPage(props: { form: Flow }) {
  // The groups live in the flow: "返回查看" and coming back keeps them, and the flow clears them with the code they belong to.
  const groups = () => props.form.challengeGroups();
  const third = () => props.form.drafts().third;
  const sixth = () => props.form.drafts().sixth;
  const busy = props.form.task.busy;
  const submit = () => props.form.confirmGroups(third(), sixth());
  const edit = (field: "third" | "sixth", value: string) => {
    const groupNumber = field === "third" ? groups()[0] : groups()[1];
    props.form.setDraft(field, cleanGroup(value, groupNumber));
    if (props.form.task.error()) props.form.task.error.set(null);
  };
  return (
    <AccountPage testID="account-confirm">
      <View class="gap-3.5">
        <PageTitle>确认恢复码</PageTitle>
        <If when={props.form.replacesLocalData()}>
          <Text testID="enrollment-replace-data" class="text-sm text-subtitle">
            确认后会清除旧账号在这台设备上的历史、草稿和通知。
          </Text>
        </If>
        <View class="flex-row gap-3">
          <View class="flex-1">
            <Field testID={`recovery-group-${groups()[0]}`} label={`第 ${groups()[0]} 组`} value={third()} onChange={(value) => edit("third", value)} onSubmit={submit}
              autoFocus mono capitalize="characters" disabled={busy()} />
          </View>
          <View class="flex-1">
            <Field testID={`recovery-group-${groups()[1]}`} label={`第 ${groups()[1]} 组`} value={sixth()} onChange={(value) => edit("sixth", value)} onSubmit={submit}
              mono capitalize="characters" disabled={busy()} />
          </View>
        </View>
        <If when={props.form.task.error()}>{(code) => <ErrorCard code={code()} afterMs={props.form.task.retryAfter()} host={props.form.task.host()} />}</If>
        <View class="flex-row gap-2.5">
          <PillButton testID="recovery-review" label="返回查看" grow disabled={busy()} onPress={props.form.reviewRecovery} />
          <PillButton testID="enrollment-confirm-secret" label="确认" variant="primary" grow disabled={busy()} onPress={submit} />
        </View>
      </View>
    </AccountPage>
  );
}
