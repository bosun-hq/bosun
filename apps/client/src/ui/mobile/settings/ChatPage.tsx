// 聊天: the chat preferences of this device and account, over the store's preferences (commit-before-apply, the same
// repository the desktop page writes). The desktop-only rows (send shortcut, window title, 播报: nothing on the iPhone reads it) are not here.
import { signal, Text } from "nsh";
import type { Store } from "../../../store";
import { Block, PageFrame, PickerRow, Rule, SwitchRow } from "./parts";
import { duringRunOptions, onLimitOptions, subtaskTargetOptions, toolCallOptions } from "./settingsModel";

export function ChatPage(props: { store: Store; onBack: () => void }) {
  const { state, actions } = props.store.preferences;
  const device = () => state().value.device;
  const account = () => state().value.account;
  const deviceDisabled = () => !state().ready.device || state().busy.device;
  const accountDisabled = () => !actions?.hasAccount || !state().ready.account || state().busy.account;
  const limits = props.store.limits;
  const open = signal<string | null>(null);
  const picker = (id: string) => ({ testID: `chat-setting:${id}`, open: open() === id, setOpen: (on: boolean) => open.set(on ? id : null) });
  return (
    <PageFrame title="聊天" testID="settings-page:chat" onBack={props.onBack}>
      <>
        <If when={state().error}><Text testID="chat-settings-error" class="px-1 text-[15px] text-danger">无法读取或保存部分设置。请重试。</Text></If>
        <Block label="输入框">
          <SwitchRow label="跨设备同步草稿" testID="chat-setting:syncDrafts" checked={account().syncDrafts} disabled={accountDisabled()}
            onChange={(syncDrafts) => void actions?.setAccount({ syncDrafts })} />
        </Block>
        <Block label="回复生成中再发消息">
          <PickerRow {...picker("duringRun")} label="默认行为" choices={duringRunOptions} value={account().duringRun} disabled={accountDisabled()}
            onChange={(id) => void actions?.setAccount({ duringRun: id === "queue" ? "queue" : "steer" })} />
          <Rule />
          <PickerRow {...picker("subtaskReplyTarget")} label="回复子任务发给" choices={subtaskTargetOptions} value={account().subtaskReplyTarget} disabled={accountDisabled()}
            onChange={(id) => void actions?.setAccount({ subtaskReplyTarget: id === "parent" ? "parent" : "child" })} />
        </Block>
        <Block label="活动">
          <PickerRow {...picker("showToolCalls")} label="聊天中的工具调用" choices={toolCallOptions} value={account().toolDisplay} disabled={accountDisabled()}
            onChange={(id) => void actions?.setAccount({ toolDisplay: id === "failures" || id === "focus" ? id : "all" })} />
          <Rule />
          <SwitchRow label="显示执行位置" testID="chat-setting:showExecutionLocation" checked={device().showExecutionLocation} disabled={deviceDisabled()}
            onChange={(showExecutionLocation) => void actions?.setDevice({ showExecutionLocation })} />
        </Block>
        <Block label="达到用量上限时" footnote="不提供「自动改派」：换运行时会换权限、换账号、换计费，必须由你点一次。自动继续只会用原来的会话、原来的权限上限。">
          <PickerRow {...picker("onLimit")} label="处理方式" choices={onLimitOptions} value={limits.settings().onLimit} disabled={!limits.accountControlsAvailable()}
            onChange={(id) => void limits.setSettings({ onLimit: id === "auto" ? "auto" : "ask" })} />
          <Rule />
          <SwitchRow label="子任务也照此处理" testID="limit-setting:subtasks" checked={limits.settings().subtasks} disabled={!limits.accountControlsAvailable()}
            onChange={(subtasks) => void limits.setSettings({ subtasks })} />
          <Rule />
          <SwitchRow label="用量到 90% 时提醒" testID="limit-setting:remind" checked={limits.settings().remind}
            onChange={(remind) => void limits.setSettings({ remind })} />
        </Block>
      </>
    </PageFrame>
  );
}
