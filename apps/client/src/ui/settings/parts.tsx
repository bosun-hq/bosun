import { Text, token, View, windowSize, type JSX } from "nsh";
import { Select, Switch } from "nsh/base";
import { SettingsIcon } from "./icons";

export function SettingRow(props: { label: string; detail?: string; /** A description with inline code, drawn in place of `detail`. */ note?: JSX.Element; children: JSX.Element; last?: boolean; dense?: boolean }) {
  return (
    <View class={`px-1 ${windowSize().width < 640 ? "items-start gap-4" : "flex-row items-center gap-[34px]"} ${props.dense ? "min-h-10" : props.last ? "min-h-[64px] py-3" : "min-h-[65px] py-3"} ${props.last ? "" : "border-b border-hairline"}`}>
      <View class="min-w-0 gap-0.5" classList={{ "flex-1": windowSize().width >= 640 }}>
        <Text class="text-sm font-medium leading-5 text-title">{props.label}</Text>
        <If when={props.detail}><Text class="text-xs leading-4 text-description">{props.detail}</Text></If>
        {props.note}
      </View>
      <View class="max-w-full shrink-0">{props.children}</View>
    </View>
  );
}

export function Section(props: { title: string; children: JSX.Element; action?: JSX.Element }) {
  return <View class="gap-2">
    <View class="min-h-5 flex-row items-center justify-between gap-2 px-1">
      <Text class="min-w-0 shrink text-base font-medium leading-6 text-title">{props.title}</Text>
      <If when={props.action}><View class="shrink-0">{props.action}</View></If>
    </View>
    <View>{props.children}</View>
  </View>;
}

export function Toggle(props: { id: string; label: string; value: boolean; disabled?: boolean; onChange: (value: boolean) => void }) {
  return <Switch testID={props.id} accessibilityLabel={props.label} checked={props.value}
    disabled={props.disabled} onChange={({ checked }) => props.onChange(checked)}
    trackClass="h-5 w-9 justify-center rounded-full bg-fill-strong checked:bg-primary disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring"
    thumbClass="ml-0.5 h-4 w-4 rounded-full bg-surface shadow-xs checked:translate-x-4" />;
}

export function Choice<T extends string>(props: {
  id: string; label: string; value: T; disabled?: boolean;
  /** Shown while `value` matches no option: a value this client has not read is drawn as a dash, never as a default. */
  empty?: string;
  options: { value: T; label: string; disabled?: boolean }[]; onChange: (value: T) => void;
  /** The menu opened: what it shows now is what a pick answers. */
  onOpen?: () => void;
}) {
  return <Select value={props.value} accessibilityLabel={props.label} disabled={props.disabled}
    items={props.options.map(({ value, label, disabled }) => ({ value, title: label, disabled }))}
    onOpenChange={({ open }) => { if (open) props.onOpen?.(); }}
    placement="bottom" align="end" cover={false}
    popupClass="min-w-[150px] max-w-[300px] rounded-xl border border-hairline bg-popover p-1 shadow-md"
    itemClass="h-8 justify-center rounded-lg px-2.5 focus:bg-fill"
    onChange={({ value }) => {
      const selected = props.options.find(option => option.value === value && !option.disabled);
      if (selected) props.onChange(selected.value);
    }}
    trigger={<View testID={props.id}
      class="h-7 min-w-[150px] max-w-[240px] flex-row items-center justify-between gap-2 rounded-full bg-fill pl-3.5 pr-2.5 disabled:opacity-40 active:bg-fill-medium focus-visible:ring-2 focus-visible:ring-ring">
      <Text class="min-w-0 shrink truncate text-[13px] font-medium text-title">{props.options.find(option => option.value === props.value)?.label ?? props.empty ?? ""}</Text>
      <View class="shrink-0"><SettingsIcon name="chevrons" size={12} color={token("subtitle")} /></View>
    </View>}
    renderItem={option => <Text testID={`${props.id}:${option.value}`} class="truncate text-sm text-body">{option.title}</Text>} />;
}

export function Unavailable(props: { children: JSX.Element }) {
  return <Text class="px-1 text-xs leading-4 text-description">{props.children}</Text>;
}
