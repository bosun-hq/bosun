import React from "react";
import { Button } from "../components/kit.tsx";
import { VOICE_LANGUAGES, VOICE_PRIVACY } from "../components/VoiceInput.tsx";
import { DesktopSegGroup } from "../screens/UsageTab.tsx";
import { usePreferences } from "../state/preferences.tsx";
import { shortcutKeys } from "../state/shortcuts.ts";
import { megabytes, SPEECH } from "../voice/models.ts";
import { useVoiceModels } from "../voice/useVoiceModels.ts";
import { Row, Section } from "./parts.tsx";
import { Group, PickerRow } from "./phone-kit.tsx";

const MODELS = [{ language: "zh", label: "中文模型" }, { language: "en", label: "英文模型" }] as const;

type Models = ReturnType<typeof useVoiceModels>;

const state = ({ kept }: Models, language: "zh" | "en") =>
  `${megabytes(SPEECH[language].bytes)} MB${kept ? (kept.has(language) ? "，已下载" : "，第一次使用时下载") : ""}`;

const Remove = ({ models, language, label }: { models: Models; language: "zh" | "en"; label: string }) =>
  models.kept?.has(language)
    ? <Button compact variant="tertiary" label="删除" ariaLabel={`删除${label}`} testId={`voice-model-remove:${language}`} onClick={() => models.remove(language)} />
    : null;

/** 对话 › 语音输入, on a desktop. */
export function VoiceSection() {
  const { chat, setChat } = usePreferences();
  const models = useVoiceModels();
  return (
    <Section title="语音输入">
      <Row label="识别语言" detail={`自动识别会先判断说的是中文还是英文。${VOICE_PRIVACY}`}>
        <DesktopSegGroup label="识别语言" testId="chat-setting:voiceLanguage" value={chat.voiceLanguage} options={VOICE_LANGUAGES}
          onChange={voiceLanguage => setChat({ voiceLanguage })} />
      </Row>
      <Row label="快捷键" detail="开始录音，再按一次完成。"><kbd className="set-keys">{shortcutKeys("voice")}</kbd></Row>
      {MODELS.map(({ language, label }) => (
        <Row key={language} label={label} detail={state(models, language)} last={language === "en"}>
          <Remove models={models} language={language} label={label} />
        </Row>
      ))}
    </Section>
  );
}

/** The same on a phone. */
export function PhoneVoiceGroup() {
  const { chat, setChat } = usePreferences();
  const models = useVoiceModels();
  return (
    <Group label="语音输入" note={VOICE_PRIVACY}>
      <PickerRow testId="settings-voice-language" label="识别语言" value={chat.voiceLanguage} choices={VOICE_LANGUAGES}
        onChange={voiceLanguage => setChat({ voiceLanguage })} />
      {MODELS.map(({ language, label }) => (
        <div key={language} className="settings-row">
          <span className="settings-row__title">{label}</span>
          <span className="settings-row__value">{state(models, language)}</span>
          <Remove models={models} language={language} label={label} />
        </div>
      ))}
    </Group>
  );
}
