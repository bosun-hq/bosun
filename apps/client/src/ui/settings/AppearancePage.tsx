import { colorScheme, Text, View } from "nsh";
import type { Appearance, AppearanceMode } from "../../appearance";
import { Section } from "./parts";

const modes: { value: AppearanceMode; label: string }[] = [
  { value: "light", label: "浅色" }, { value: "dark", label: "深色" }, { value: "system", label: "跟随系统" },
];

// Keep the preview colours stable when the current device scheme changes.
function Preview(props: { dark: boolean }) {
  const inverse = () => props.dark !== (colorScheme() === "dark");
  return <View class="min-w-0 flex-1 justify-center gap-1.5 px-3" classList={{ "bg-primary": inverse(), "bg-background": !inverse() }}>
    <View class="h-1 w-2/3 rounded-sm" classList={{ "bg-background": inverse(), "bg-primary": !inverse() }} />
    <View class="h-1 rounded-sm bg-helper opacity-60" />
    <View class="h-1 w-1/2 rounded-sm bg-helper opacity-40" />
  </View>;
}

export function AppearancePage(props: { appearance: Appearance }) {
  return <View testID="settings-appearance-page">
    <Section title="主题">
      <View role="radiogroup" testID="appearance-mode" accessibilityLabel="配色" class="flex-row gap-3">
        <Each of={modes}>{mode => {
          const on = () => mode().value === props.appearance.mode();
          return <View role="radio" testID={`appearance-mode:${mode().value}`} accessibilityLabel={mode().label}
            accessibilityState={{ checked: on(), selected: on() }} onPress={() => props.appearance.set(mode().value)}
            class="min-w-0 flex-1 gap-2 rounded-xl focus-visible:ring-2 focus-visible:ring-ring">
            <View class="h-16 flex-row overflow-hidden rounded-xl" classList={{ "border-2 border-primary": on(), "border border-border": !on() }}>
              <If when={mode().value !== "dark"}><Preview dark={false} /></If>
              <If when={mode().value !== "light"}><Preview dark /></If>
            </View>
            <Text class="text-center text-[13px] font-medium" classList={{ "text-title": on(), "text-description": !on() }}>{mode().label}</Text>
          </View>;
        }}</Each>
      </View>
    </Section>
  </View>;
}
