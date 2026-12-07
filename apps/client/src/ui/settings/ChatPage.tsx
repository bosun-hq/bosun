import { platform, signal, Text, View } from "nsh";
import type { Store } from "../../store";
import type { WindowTitlePreference } from "../../windowTitle";
import { UsageLimitSettings } from "../limits/Settings";
import { Choice, Section, SettingRow, Toggle } from "./parts";
import { shortcutHint, shortcutKeys } from "../shortcuts";

export function ChatPage(props: { store: Store; windowTitle?: WindowTitlePreference }) {
  const { state, actions } = props.store.preferences;
  const device = () => state().value.device;
  /** The sending keys of the chosen send shortcut, as the registry binds them. */
  const sending = () => ({ commandEnter: device().sendShortcut === "command_enter" });
  const account = () => state().value.account;
  const deviceDisabled = () => !state().ready.device || state().busy.device;
  const accountDisabled = () => !actions?.hasAccount || !state().ready.account || state().busy.account;
  const titleError = signal(false);
  return <View testID="settings-chat-page" class="gap-8">
    <If when={state().error || titleError()}>
      <Text testID="chat-settings-error" class="text-sm text-danger">无法读取或保存部分设置。请重试。</Text>
    </If>
    <Section title="输入框">
      <If when={platform.desktop}>
        <SettingRow label="发送快捷键" detail={`${shortcutHint("send", sending())} 发送，${shortcutHint("newline", sending())} 换行`}>
          <Choice id="chat-setting:sendShortcut" label="发送快捷键" value={device().sendShortcut} disabled={deviceDisabled()}
            options={[{ value: "enter", label: "Enter 发送" }, { value: "command_enter", label: `${shortcutKeys("send", { commandEnter: true })} 发送` }]}
            onChange={sendShortcut => void actions?.setDevice({ sendShortcut })} />
        </SettingRow>
      </If>
      <SettingRow label="跨设备同步草稿" detail="在 iPhone 上打了一半的消息，打开 Mac 后会出现在同一个输入框里，并标出来自哪台设备。" last>
        <Toggle id="chat-setting:syncDrafts" label="跨设备同步草稿" value={account().syncDrafts} disabled={accountDisabled()}
          onChange={syncDrafts => void actions?.setAccount({ syncDrafts })} />
      </SettingRow>
    </Section>
    <Section title="回复生成中再发消息">
      <SettingRow label="默认行为" detail={`插话会让当前回复立刻参考新消息；排队会等这轮结束再发。按 ${shortcutHint("alternate-send", sending())} 对单条消息用另一种。`}>
        <Choice id="chat-setting:duringRun" label="默认行为" value={account().duringRun} disabled={accountDisabled()}
          options={[{ value: "steer", label: "插话" }, { value: "queue", label: "排队" }]}
          onChange={duringRun => void actions?.setAccount({ duringRun })} />
      </SettingRow>
      <SettingRow label="回复子任务时的默认目标" detail="引用了子任务产生的 diff 或输出时，消息默认发给谁。" last>
        <Choice id="chat-setting:subtaskReplyTarget" label="回复子任务时的默认目标" value={account().subtaskReplyTarget} disabled={accountDisabled()}
          options={[{ value: "child", label: "引用内容的来源" }, { value: "parent", label: "主线程" }]}
          onChange={subtaskReplyTarget => void actions?.setAccount({ subtaskReplyTarget })} />
      </SettingRow>
    </Section>
    <Section title="活动">
      <SettingRow label="聊天中的工具调用" detail="隐藏成功的调用时仍保留失败项；专注模式只显示最终回答。审批、提问、子任务卡片和错误始终显示。">
        <Choice id="chat-setting:showToolCalls" label="聊天中的工具调用" value={account().toolDisplay} disabled={accountDisabled()}
          options={[{ value: "all", label: "全部显示" }, { value: "failures", label: "隐藏成功的调用" }, { value: "focus", label: "专注模式" }]}
          onChange={toolDisplay => void actions?.setAccount({ toolDisplay })} />
      </SettingRow>
      <SettingRow label="显示执行位置" detail="每条回复下方显示机器和运行时，比如「Mac mini · Claude Code」。" last>
        <Toggle id="chat-setting:showExecutionLocation" label="显示执行位置" value={device().showExecutionLocation} disabled={deviceDisabled()}
          onChange={showExecutionLocation => void actions?.setDevice({ showExecutionLocation })} />
      </SettingRow>
    </Section>
    <Section title="屏幕阅读器">
      <SettingRow label="播报" detail="播报当前线程的开始、等你处理和结束。「状态和消息」还会读出最后一条回复。">
        <Choice id="chat-setting:announceReplies" label="播报" value={!device().announceReplies ? "off" : device().announceMessages ? "messages" : "status"} disabled={deviceDisabled()}
          options={[{ value: "status", label: "仅状态" }, { value: "messages", label: "状态和消息" }, { value: "off", label: "关闭" }]}
          onChange={value => void actions?.setDevice({ announceReplies: value !== "off", announceMessages: value === "messages" })} />
      </SettingRow>
      <If when={props.windowTitle}>
        <SettingRow label="把状态放进窗口标题" detail="例如「等你批准 · 支付回调偶发 500」，切换应用时先读到。Dock、共享屏幕也会显示。" last>
          <Toggle id="chat-setting:windowTitle" label="把状态放进窗口标题" value={props.windowTitle?.mode() === "status"}
            disabled={!props.windowTitle || props.windowTitle.mode() === null}
            onChange={value => { titleError.set(false); void props.windowTitle?.set(value ? "status" : "thread").catch(() => titleError.set(true)); }} />
        </SettingRow>
      </If>
    </Section>
    <UsageLimitSettings store={props.store} />
  </View>;
}
