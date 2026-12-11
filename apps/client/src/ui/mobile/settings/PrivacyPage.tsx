// 隐私与加密: what the product guarantees (end-to-end encryption, no telemetry) and what the client observes (the relay
// connection, each machine's DSH privacy report). The same facts as the desktop page, in the phone's rows.
import { Text, View } from "nsh";
import { UPDATE_PRIVACY_TEXT } from "../../../data/runtime-updates";
import type { ConnectionState } from "../../../data/types";
import type { Store } from "../../../store";
import { Dot } from "../../kit";
import { measured } from "../../measure";
import { formatBytes } from "../../media/model";
import { GroupRow, PillButton } from "../kit";
import { Block, LabelValue, PageFrame, Rule, ValueText } from "./parts";
import { privacyText } from "./settingsModel";
import { PRIVACY_RUNTIMES, type ClientRuntime } from "../../../data/runtime-registry";

const connectionText: Record<ConnectionState, string> = {
  connected: "在线", connecting: "正在连接", reconnecting: "重新连接中", offline: "离线", needs_recovery: "需要恢复同步",
};

/** A fact of the page: its label and value. `status` (with its dot) stays whole beside the value; only `value`, a host name or a report,
 * gives way when the line is short (`middle` keeps both ends of an address). The full text is the row's accessibility label. */
function Fact(props: { label: string; value?: string; status?: string; dot?: string; middle?: boolean; wrap?: boolean; testID?: string }) {
  const shown = () => [props.status, props.value].filter(Boolean).join(" · ");
  return (
    <GroupRow testID={props.testID} label={[props.label, shown()].filter(Boolean).join("，")}>
      <LabelValue label={props.label} measure={props.testID}>
        <If when={props.dot}>{(color) => <Dot color={color()} />}</If>
        <If when={props.status}><Text ref={props.testID ? measured(`row:${props.testID}:status`) : undefined} class="shrink-0 text-[17px] text-description">{props.value ? `${props.status} ·` : props.status}</Text></If>
        <If when={props.value}><ValueText middle={props.middle} wrap={props.wrap}>{props.value!}</ValueText></If>
      </LabelValue>
    </GroupRow>
  );
}

/** What the machines report about one runtime's session logs and telemetry; nothing while none reports either. */
function RuntimePrivacy(props: { store: Store; runtime: ClientRuntime }) {
  const reports = () => props.store.machines().flatMap((machine) => {
    const text = privacyText(machine.runtimes?.find((runtime) => runtime.id === props.runtime.id)?.privacy);
    return text ? [{ machine, text }] : [];
  });
  return (
    <If when={reports().length > 0}>
      <Block label={props.runtime.label}>
        <Each of={reports()} key={(item) => item.machine.id}>{(item, index) => <>
          <If when={index() > 0}><Rule /></If>
          <Fact label={item().machine.name} value={item().text} testID={`privacy-${props.runtime.id}:${item().machine.id}`} />
        </>}</Each>
      </Block>
    </If>
  );
}

export function PrivacyPage(props: { store: Store; relay?: string; onBack: () => void }) {
  return (
    <PageFrame title="隐私与加密" testID="settings-page:privacy" onBack={props.onBack}>
      <>
        <Block label="加密">
          <Fact label="端到端加密" value="已开启" testID="privacy-e2e" />
          <If when={props.relay}>{(relay) => <>
            <Rule />
            <Fact label="中继" testID="privacy-relay" dot={props.store.connection() === "connected" ? "bg-success" : "bg-fill-strong"}
              status={connectionText[props.store.connection()]} value={relay()} wrap />
          </>}</If>
          <Rule />
          <Fact label="设备密钥" value="仅本机" />
        </Block>
        <Block label="数据">
          <Fact label="使用数据和崩溃报告" value="不发送" />
          <Rule />
          <GroupRow testID="settings-cache-row" label={`本机缓存，内存已加密，${formatBytes(props.store.previewCacheBytes())}，退出后清除`}>
            <LabelValue label="本机缓存">
              <View class="min-w-0 max-w-full flex-row flex-wrap items-center gap-2">
                <Text testID="settings-cache-size" class="min-w-0 shrink text-sm text-subtitle">
                  {`内存已加密 · ${formatBytes(props.store.previewCacheBytes())} · 退出后清除`}
                </Text>
                <If when={props.store.previewCacheBytes() > 0}>
                  <PillButton
                    testID="settings-cache-clear"
                    label="清空缓存"
                    onPress={() => props.store.clearPreviewCache()}
                  />
                </If>
              </View>
            </LabelValue>
          </GroupRow>
        </Block>
        <Block label="CLI 版本检查" testID="privacy-updates" footnote={UPDATE_PRIVACY_TEXT} hideCard><View /></Block>
        <Each of={PRIVACY_RUNTIMES}>{(runtime) => <RuntimePrivacy store={props.store} runtime={runtime()} />}</Each>
      </>
    </PageFrame>
  );
}
