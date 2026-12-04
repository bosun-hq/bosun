// 审批提醒: this device's notification settings (the notifier's own model: on or off, content in the notification, the
// system permission, muted threads). The notifier has no sound or lock-screen operation, so none is drawn.
import { platform, Text } from "nsh";
import type { Notifier } from "../../../notify/notifier";
import type { Store } from "../../../store";
import { threadDisplayTitle } from "../../../data/threadTitle";
import { GroupRow } from "../kit";
import { Block, PageFrame, Rule, SwitchRow, ValueRow } from "./parts";

export function AlertsPage(props: { store: Store; notifier: Notifier; onBack: () => void }) {
  const n = props.notifier;
  const linux = platform.os === "linux";
  const canAsk = () => linux ? n.permission() === "unavailable" : n.permission() === "default";
  const muted = () => n.settings().muted.map((id) => ({ id, title: threadDisplayTitle({ title: props.store.threads().find((t) => t.id === id)?.title, id }) }));
  return (
    <PageFrame title="审批提醒" testID="settings-page:alerts" onBack={props.onBack}>
      <>
        <Block footnote={n.permission() === "denied" ? "系统设置里关闭了 Bosun 的通知。" : undefined}>
          <SwitchRow label="通知" testID="notify-enabled" checked={n.settings().enabled} onChange={n.setEnabled} />
          <Rule />
          <SwitchRow label="在通知中显示内容" testID="notify-content" checked={n.settings().showContent} disabled={!n.settings().enabled} onChange={n.setShowContent} />
          <If when={canAsk()}>
            <Rule />
            <ValueRow label={linux ? "重新检查桌面通知" : "允许系统通知"} testID="notify-permission" onPress={() => void n.requestPermission()} />
          </If>
        </Block>
        <If when={muted().length > 0}>
          <Block label="静音">
            <Each of={muted()} key={(m) => m.id}>{(m, index) => (
              <>
                <If when={index() > 0}><Rule /></If>
                <GroupRow plain onPress={() => n.toggleMute(m().id)} testID={`unmute:${m().id}`} label={`取消静音 ${m().title}`}>
                  <Text class="min-h-12 min-w-0 flex-1 truncate py-3.5 text-[17px] text-body">{m().title}</Text>
                  <Text class="shrink-0 text-[15px] text-description">取消静音</Text>
                </GroupRow>
              </>
            )}</Each>
          </Block>
        </If>
      </>
    </PageFrame>
  );
}
