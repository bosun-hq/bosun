// 外观: the colour scheme, kept on this device. Font size and density have no preference on this client, so they are not drawn.
import { View } from "nsh";
import type { Appearance, AppearanceMode } from "../../appearance";
import { Choice, Section, SettingRow } from "./parts";

const modes: { value: AppearanceMode; label: string }[] = [
  { value: "system", label: "跟随系统" }, { value: "light", label: "浅色" }, { value: "dark", label: "深色" },
];

export function AppearancePage(props: { appearance: Appearance }) {
  return <View testID="settings-appearance-page" class="gap-7">
    <Section title="主题">
      <SettingRow label="配色" last>
        <Choice id="appearance-mode" label="配色" value={props.appearance.mode()} options={modes} onChange={props.appearance.set} />
      </SettingRow>
    </Section>
  </View>;
}
