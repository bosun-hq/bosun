// 隐私与加密 has no board. It uses the account page's rows and shows only what the product guarantees
// (AGENTS.md: end-to-end encryption, no telemetry) and what the client observes (relay connection, the
// DSH privacy report). A row without a value is not drawn, and no row carries a description.
import { Text, View } from "nsh";
import { UPDATE_PRIVACY_TEXT } from "../../data/runtime-updates";
import type { Store } from "../../store";
import { Button, Dot } from "../kit";
import { formatBytes } from "../media/model";
import { Section, SettingRow } from "./parts";
import { PRIVACY_RUNTIMES, type ClientRuntime } from "../../data/runtime-registry";

const connectionText = {
  connected: "在线", connecting: "正在连接", reconnecting: "重新连接中", offline: "离线", needs_recovery: "需要恢复同步",
} as const;

export function PrivacyPage(props: { store: Store; relay?: string }) {
  const connection = () => props.store.connection();
  return <View testID="settings-privacy-page" class="gap-7">
    <Section title="加密">
      <SettingRow label="端到端加密">
        <Text class="text-sm text-subtitle">已开启</Text>
      </SettingRow>
      <If when={props.relay}>{relay => <SettingRow label="中继">
        <View class="max-w-full flex-row flex-wrap items-center justify-end gap-x-2 gap-y-0.5">
          <Dot color={connection() === "connected" ? "bg-success" : "bg-fill-strong"} />
          <Text testID="settings-privacy-connection" class="shrink-0 text-xs text-description">{connectionText[connection()]}</Text>
          <Text class="min-w-0 shrink font-mono text-[13px] text-subtitle">{relay()}</Text>
        </View>
      </SettingRow>}</If>
      <SettingRow label="设备密钥" last>
        <Text class="text-sm text-subtitle">仅本机</Text>
      </SettingRow>
    </Section>
    <Section title="数据">
      <SettingRow label="使用数据和崩溃报告">
        <Text class="text-sm text-subtitle">不发送</Text>
      </SettingRow>
      <SettingRow label="本机缓存" last>
        <View class="flex-row items-center gap-2.5">
          <Text testID="settings-cache-size" class="text-sm text-subtitle">
            {`内存已加密 · ${formatBytes(props.store.previewCacheBytes())} / ${formatBytes(props.store.previewCacheMaxBytes)} · 退出后清除`}
          </Text>
          <Button
            testID="settings-cache-clear"
            compact
            variant="secondary"
            label="清空缓存"
            disabled={props.store.previewCacheBytes() === 0}
            onPress={() => props.store.clearPreviewCache()}
          />
        </View>
      </SettingRow>
    </Section>
    <Section title="CLI 版本检查">
      <Text testID="settings-privacy-updates" class="px-1 py-3 text-xs leading-4 text-description">{UPDATE_PRIVACY_TEXT}</Text>
    </Section>
    <Each of={PRIVACY_RUNTIMES}>{runtime => <RuntimePrivacy store={props.store} runtime={runtime()} />}</Each>
  </View>;
}

const state = (value: boolean | null | undefined) => value === false ? "已关闭" : value === true ? "已开启" : undefined;
const privacyLine = (privacy: { sessionLogUpload?: boolean | null; telemetry?: boolean | null }) => [
  state(privacy.sessionLogUpload) && `会话日志上传${state(privacy.sessionLogUpload)}`,
  state(privacy.telemetry) && `遥测${state(privacy.telemetry)}`,
].filter(Boolean).join("，");

/** What the machines report about one runtime's session logs and telemetry; nothing while none reports either. */
function RuntimePrivacy(props: { store: Store; runtime: ClientRuntime }) {
  const reports = () => props.store.machines().flatMap(machine => {
    const privacy = machine.runtimes?.find(runtime => runtime.id === props.runtime.id)?.privacy;
    return privacy && (privacy.sessionLogUpload !== undefined || privacy.telemetry !== undefined) ? [{ machine, privacy }] : [];
  });
  return <If when={reports().length > 0}>
    <Section title={props.runtime.label}>
      <Each of={reports()}>{(item, index) => <SettingRow label={item().machine.name} last={index() === reports().length - 1}>
        <Text class="text-sm text-subtitle">{privacyLine(item().privacy)}</Text>
      </SettingRow>}</Each>
    </Section>
  </If>;
}
