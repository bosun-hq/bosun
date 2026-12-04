// Notification UI (BOS-408): in-app banners for what the system could not show (an unsigned dev
// build, permission not given), and full-page notification settings: on / off,
// 通知中显示内容, the system permission, and per-thread mute. Rows use the settings parts; there is no lock-screen
// or Live Activity control because the notifier has no operation for them.
import { platform, Scroll, Text, View, windowSize } from "nsh";
import { asGroup } from "./a11y";
import { parseLink } from "../notify/deeplink";
import type { Notifier } from "../notify/notifier";
import type { Store } from "../store";
import { threadDisplayTitle } from "../data/threadTitle";
import { Button, Icon, ink } from "./kit";
import { Section, SettingRow, Toggle } from "./settings/parts";

const permissionText = {
  default: "还没有允许系统通知；在那之前提醒显示在窗口里。",
  denied: "系统设置里关闭了 Bosun 的通知；提醒显示在窗口里。",
  unavailable: "这个版本不能发系统通知（未签名的开发版），提醒显示在窗口里。",
} as const;

export function NotificationSettings(props: { store: Store; notifier: Notifier }) {
  const s = props.store;
  const n = props.notifier;
  const linux = platform.os === "linux";
  // The permission is explained only while it is missing; a granted permission needs no sentence.
  const permissionDetail = () => {
    const permission = n.permission();
    if (permission === "granted") return undefined;
    return linux && permission === "unavailable" ? "桌面通知服务不可用，提醒显示在窗口里。" : permissionText[permission];
  };
  const canAsk = () => linux ? n.permission() === "unavailable" : n.permission() === "default";
  const thread = () => (s.view() === "thread" ? s.summary() : null);
  const mutedThreads = () => n.settings().muted.map((id) => ({ id, title: threadDisplayTitle({ title: s.threads().find((t) => t.id === id)?.title, id }) }));
  return (
    <View {...asGroup} testID="notification-settings" accessibilityLabel="通知设置" class="gap-7">
      <Section title="通知">
        <SettingRow label="桌面通知" detail={permissionDetail()}>
          <View class="flex-row items-center gap-3">
            <If when={canAsk()}>
              <Button testID="notify-permission" label={linux ? "重新检查桌面通知" : "允许系统通知"} onPress={() => void n.requestPermission()} />
            </If>
            <Toggle id="notify-enabled" label="桌面通知" value={n.settings().enabled} onChange={n.setEnabled} />
          </View>
        </SettingRow>
        <SettingRow label="通知中显示内容" last>
          <Toggle id="notify-content" label="通知中显示内容" value={n.settings().showContent} disabled={!n.settings().enabled} onChange={n.setShowContent} />
        </SettingRow>
      </Section>
      <If when={thread() || mutedThreads().length > 0}>
        <Section title="静音">
          <If when={thread()}>
            {(t) => (
              <SettingRow label="静音这个线程" detail={t().title} last={mutedThreads().length === 0}>
                <Toggle id="notify-mute-current" label={`静音「${t().title}」`} value={n.isMuted(t().id)} onChange={() => n.toggleMute(t().id)} />
              </SettingRow>
            )}
          </If>
          <Each of={mutedThreads()}>
            {(m, index) => (
              <View testID={`muted:${m().id}`}>
                <SettingRow label={m().title} last={index() === mutedThreads().length - 1}>
                  <Button testID={`unmute:${m().id}`} label="取消静音" onPress={() => n.toggleMute(m().id)} />
                </SettingRow>
              </View>
            )}
          </Each>
        </Section>
      </If>
    </View>
  );
}

/** In-app banners, newest on top: press to open the thread at the item. */
export function NotificationBanners(props: { notifier: Notifier }) {
  const n = props.notifier;
  return (
    <If when={n.banners().length > 0}>
      <Scroll class="absolute right-4 top-14 w-[340px]" style={{ maxHeight: Math.max(180, windowSize().height - 104) }} contentClass="gap-2">
        <Each of={n.banners()} key={(b) => b.id}>
          {(b) => {
            const link = () => parseLink(b().id);
            const threadId = () => {
              const l = link();
              return l?.kind === "thread" ? l.threadId : null;
            };
            return (
              // The banner is a container: pressing anywhere on it opens it, through a button laid under its content (a view that takes
              // a press is one accessibility element, and would hide the buttons inside it). The text above it lets the press through
              // and is read once, with that button.
              <View {...asGroup} testID={`banner:${b().key}`} class="relative gap-2 rounded-2xl border border-hairline bg-surface px-4 py-3 shadow-lg">
                <View
                  role="button"
                  testID={`banner-open-area:${b().key}`}
                  accessibilityLabel={`${b().title}：${b().body}`}
                  onPress={() => void n.open(b().id)}
                  class="absolute bottom-0 left-0 right-0 top-0 rounded-2xl active:bg-fill-weak"
                />
                <View style={{ pointerEvents: "box-none" }} class="flex-row items-start gap-2">
                  <View style={{ pointerEvents: "none" }} accessibilityElementsHidden class="min-w-0 flex-1 gap-0.5">
                    <Text class="truncate text-sm font-medium text-title">{b().title}</Text>
                    <Text class="text-[13px] leading-[18px] text-body">{b().body}</Text>
                  </View>
                  <View
                    role="button"
                    testID={`banner-close:${b().key}`}
                    accessibilityLabel="关闭提醒"
                    onPress={() => n.dismissBanner(b().id)}
                    class="h-6 w-6 shrink-0 items-center justify-center rounded-full active:bg-fill"
                  >
                    <Icon name="x" size={12} color={ink.description} />
                  </View>
                </View>
                <If when={threadId()}>
                  {(id) => (
                    <View style={{ pointerEvents: "box-none" }} class="flex-row flex-wrap gap-1.5">
                      <Button testID={`banner-open:${b().key}`} label="打开" compact onPress={() => void n.open(b().id)} />
                      <Button testID={`banner-mute:${b().key}`} label="静音这个线程" variant="tertiary" compact onPress={() => n.toggleMute(id())} />
                    </View>
                  )}
                </If>
              </View>
            );
          }}
        </Each>
      </Scroll>
    </If>
  );
}
