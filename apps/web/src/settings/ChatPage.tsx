import React from "react";
import type { BosunDataSource } from "@bosun/client-core";
import { ChoiceSelect } from "../components/FormControls.tsx";
import { Toggle } from "../components/kit.tsx";
import { UsageLimitSettings } from "../components/UsageLimits.tsx";
import { DesktopSegGroup } from "../screens/UsageTab.tsx";
import { usePreferences, type AnnouncePreference, type SubtaskReplyTarget, type ToolDisplayPreference } from "../state/preferences.tsx";
import { shortcutHint } from "../state/shortcuts.ts";
import { canListen } from "../voice/microphone.ts";
import { Row, Section } from "./parts.tsx";
import { VoiceSection } from "./VoiceSettings.tsx";

export const TOOL_DISPLAYS: readonly { id: ToolDisplayPreference; label: string }[] = [
  { id: "all", label: "全部显示" }, { id: "failures", label: "隐藏成功的调用" }, { id: "focus", label: "专注模式" },
];
export const SUBTASK_REPLIES: readonly { id: SubtaskReplyTarget; label: string }[] = [
  { id: "child", label: "子任务" }, { id: "parent", label: "主线程" },
];
export const DRAFT_SYNC_NOTE = "在 iPhone 上打了一半的消息，打开 Mac 后会出现在同一个输入框里，并标出来自哪台设备。两台设备都要打开这一项。";
const ANNOUNCEMENTS: readonly { value: AnnouncePreference; label: string }[] = [
  { value: "status", label: "仅状态" }, { value: "messages", label: "状态和消息" }, { value: "off", label: "关闭" },
];

/** 对话与通知 › 对话 */
export function ChatPage({ source }: { source: BosunDataSource }) {
  const { sendKey, duringRun, setDuringRun, chat, setChat } = usePreferences();
  return (
    <div data-testid="settings-chat-page" className="bosun-settings-body">
      <Section title="输入框">
        <Row label="跨设备同步草稿" detail={DRAFT_SYNC_NOTE} last>
          <Toggle testId="chat-setting:syncDrafts" label="跨设备同步草稿" checked={chat.syncDrafts} onChange={syncDrafts => setChat({ syncDrafts })} />
        </Row>
      </Section>
      {canListen() && <VoiceSection />}
      <Section title="回复生成中再发消息">
        <Row label="默认行为"
          detail={`插话会让当前回复立刻参考新消息；排队会等这轮结束再发。按 ${shortcutHint("alternate-send", { modEnter: sendKey === "mod_enter" })} 对单条消息用另一种。`}>
          <DesktopSegGroup label="默认行为" testId="chat-setting:duringRun" value={duringRun} onChange={setDuringRun}
            options={[{ id: "steer", label: "插话" }, { id: "queue", label: "排队" }]} />
        </Row>
        <Row label="回复子任务时的默认目标" detail="给子任务的改动写批注时，默认发给谁。发送前还可以改。" last>
          <DesktopSegGroup label="回复子任务时的默认目标" testId="chat-setting:subtaskReplyTarget" value={chat.subtaskReplies}
            onChange={subtaskReplies => setChat({ subtaskReplies })} options={SUBTASK_REPLIES} />
        </Row>
      </Section>
      <Section title="活动">
        <Row label="聊天中的工具调用" detail="隐藏成功的调用时仍保留失败项；专注模式只显示最终回答。审批、提问、子任务卡片和错误始终显示。">
          <ChoiceSelect ariaLabel="聊天中的工具调用" testId="chat-setting:showToolCalls" value={chat.toolDisplay}
            options={TOOL_DISPLAYS.map(({ id, label }) => ({ value: id, label }))} onChange={toolDisplay => setChat({ toolDisplay })} />
        </Row>
        <Row label="显示执行位置" detail="每条回复下方显示机器和运行时，比如「Mac mini · Claude Code」。" last>
          <Toggle testId="chat-setting:showExecutionLocation" label="显示执行位置" checked={chat.executionLocation}
            onChange={executionLocation => setChat({ executionLocation })} />
        </Row>
      </Section>
      <Section title="屏幕阅读器">
        <Row label="播报" detail="播报当前线程的开始、等你处理和结束。「状态和消息」还会读出最后一条回复。" last>
          <ChoiceSelect ariaLabel="播报" testId="chat-setting:announceReplies" value={chat.announce}
            options={ANNOUNCEMENTS} onChange={announce => setChat({ announce })} />
        </Row>
      </Section>
      <Section title="达到用量上限时">
        <UsageLimitSettings source={source} />
      </Section>
    </div>
  );
}
