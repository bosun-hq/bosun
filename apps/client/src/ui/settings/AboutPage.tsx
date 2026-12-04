// 关于: what this build is. A row without a value is left out. There is no update row: the client has no update operation.
import { appInfo, Text, View } from "nsh";
import type { AppInfo } from "nsh";
import { Section, SettingRow } from "./parts";

type Row = { id: string; label: string; value: string };

export function AboutPage(props: { info?: Pick<AppInfo, "version" | "build" | "development"> }) {
  const info = props.info ?? appInfo();
  const rows = (): Row[] => {
    const build = [info.build !== null ? String(info.build) : null, info.development ? "开发版" : null].filter(Boolean).join(" · ");
    const list: Row[] = [];
    if (info.version) list.push({ id: "version", label: "版本", value: info.version });
    if (build) list.push({ id: "build", label: "构建", value: build });
    return list;
  };
  return <View testID="settings-about-page" class="gap-7">
    <If when={rows().length > 0}>
      <Section title="Bosun">
        <Each of={rows()}>{(row, index) => <View testID={`about-row:${row().id}`}><SettingRow label={row().label} last={index() === rows().length - 1}>
          <Text testID={`about-${row().id}`} class="font-mono text-[13px] text-subtitle">{row().value}</Text>
        </SettingRow></View>}</Each>
      </Section>
    </If>
  </View>;
}
