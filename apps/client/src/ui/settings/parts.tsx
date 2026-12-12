import { computed, Scroll, Text, token, View, windowSize, type JSX, type ViewRef } from "nsh";
import { Select, Switch } from "nsh/base";
import { switchPosition } from "../kit";
import { popupMotion } from "../motion";
import { segmentGlide, segmentRail, segmentLabel } from "../segments";
import { SettingsIcon } from "./icons";

export function SettingRow(props: { label: string; detail?: string; /** A description with inline code, drawn in place of `detail`. */ note?: JSX.Element; children: JSX.Element; last?: boolean; dense?: boolean }) {
  return (
    <View class={`${windowSize().width < 640 ? "items-start gap-2" : "flex-row items-center gap-[18px]"} ${props.dense ? "min-h-10" : "min-h-[64px] py-[15px]"} ${props.last ? "" : "border-b border-hairline"}`}>
      <View class="min-w-0 gap-0.5" classList={{ "flex-1": windowSize().width >= 640 }}>
        <Text class="text-sm font-medium leading-5 text-title">{props.label}</Text>
        <If when={props.detail}><Text class="text-[12.5px] leading-[18px] text-description">{props.detail}</Text></If>
        {props.note}
      </View>
      <View class="max-w-full shrink-0">{props.children}</View>
    </View>
  );
}

export function Section(props: { title: string; children: JSX.Element; action?: JSX.Element }) {
  return <View class="gap-3">
    <View class="min-h-5 flex-row items-center justify-between gap-2">
      <Text class="min-w-0 shrink text-[15px] font-medium leading-6 text-title">{props.title}</Text>
      <If when={props.action}><View class="shrink-0">{props.action}</View></If>
    </View>
    <View>{props.children}</View>
  </View>;
}

export function Toggle(props: { id: string; label: string; value: boolean; disabled?: boolean; onChange: (value: boolean) => void }) {
  const translate = switchPosition(() => props.value, 16);
  return <Switch testID={props.id} accessibilityLabel={props.label} checked={props.value}
    disabled={props.disabled} onChange={({ checked }) => props.onChange(checked)}
    trackClass="h-[22px] w-[38px] justify-center rounded-full bg-fill-strong checked:bg-primary disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring"
    thumbClass="ml-0.5 h-[18px] w-[18px] origin-left rounded-full bg-subtitle checked:bg-primary-foreground shadow-xs checked:origin-right transition-transform duration-100 motion-reduce:transition-none motion-reduce:active:scale-x-100 active:scale-x-[1.1111]"
    thumbStyle={{ translate }} />;
}

export function Choice<T extends string>(props: {
  id: string; label: string; value: T; disabled?: boolean; fullWidth?: boolean;
  /** Shown while `value` matches no option: a value this client has not read is drawn as a dash, never as a default. */
  empty?: string;
  options: { value: T; label: string; disabled?: boolean }[]; onChange: (value: T) => void;
  /** The menu opened: what it shows now is what a pick answers. */
  onOpen?: () => void;
}) {
  const popup = computed(() => popupMotion("bottom", "end"));
  return <Select value={props.value} accessibilityLabel={props.label} disabled={props.disabled}
    items={props.options.map(({ value, label, disabled }) => ({ value, title: label, disabled }))}
    onOpenChange={({ open }) => { if (open) props.onOpen?.(); }}
    placement="bottom" align="end" cover={false}
    popupStyle={popup().style} popupStartingStyle={popup().start} popupEndingStyle={popup().end}
    popupClass="min-w-[150px] max-w-[300px] rounded-xl border border-hairline bg-popover p-1 shadow-md"
    itemClass="h-8 justify-center rounded-lg px-2.5 focus:bg-fill"
    onChange={({ value }) => {
      const selected = props.options.find(option => option.value === value && !option.disabled);
      if (selected) props.onChange(selected.value);
    }}
    trigger={<View testID={props.id}
      class={`h-8 ${props.fullWidth ? "w-full" : "min-w-[140px] max-w-[240px]"} flex-row items-center justify-between gap-2 rounded-[9px] border border-border bg-surface pl-3 pr-2.5 disabled:opacity-40 active:bg-fill-medium focus-visible:ring-2 focus-visible:ring-ring`}>
      <Text class="min-w-0 shrink truncate text-[13px] font-medium text-title">{props.options.find(option => option.value === props.value)?.label ?? props.empty ?? ""}</Text>
      <View class="shrink-0"><SettingsIcon name="chevrons" size={12} color={token("subtitle")} /></View>
    </View>}
    renderItem={option => <Text testID={`${props.id}:${option.value}`} class="truncate text-sm text-body">{option.title}</Text>} />;
}

export function Unavailable(props: { children: JSX.Element }) {
  return <Text class="px-1 text-[12.5px] leading-[18px] text-description">{props.children}</Text>;
}

export function Segments<T extends string>(props: {
  id: string; label: string; value: T; disabled?: boolean; tabs?: boolean;
  options: readonly { value: T; label: string; disabled?: boolean }[];
  onChange: (value: T) => void;
}) {
  const refs = new Map<T, ViewRef>();
  const glide = segmentGlide();
  const move = (key: string) => {
    if (props.disabled) return;
    const choices = props.options.filter(option => !option.disabled);
    const current = choices.findIndex(option => option.value === props.value);
    const count = choices.length;
    const index = key === "Home" ? 0 : key === "End" ? count - 1
      : key === "ArrowLeft" ? (current + count - 1) % count : key === "ArrowRight" ? (current + 1) % count : -1;
    const next = choices[index];
    if (!next || next.value === props.value) return;
    props.onChange(next.value);
    queueMicrotask(() => refs.get(next.value)?.focus());
  };
  const choices = () => <>
    <View testID={`${props.id}:${props.value}:thumb`} class={glide.thumbClass} style={glide.style()} />
    <Each of={props.options} key={item => item.value}>{option => {
      const on = () => option().value === props.value;
      const binding = glide.item(on);
      const disabled = () => !!props.disabled || !!option().disabled;
      return <View {...binding} role={props.tabs ? "tab" : "radio"} testID={`${props.id}:${option().value}`} accessibilityLabel={`${props.label}：${option().label}`}
        ref={ref => { if (ref) refs.set(option().value, ref); else refs.delete(option().value); }}
        focusable={on()} captureKeys={["left", "right", "home", "end"]} onKeyDown={event => move(event.key)}
        accessibilityState={props.tabs ? {selected: on()} : {checked: on(), selected: on()}} disabled={disabled()}
        onPress={() => { if (!disabled() && !on()) props.onChange(option().value); }}
        class="h-7 shrink-0 items-center justify-center rounded-[6px] px-2.5 focus-visible:ring-2 focus-visible:ring-ring">
        <Text class={`text-[12.5px] ${segmentLabel(on())}`} classList={{ "opacity-40": !!option().disabled }}>{option().label}</Text>
      </View>;
    }}</Each>
  </>;
  return <If when={props.tabs} else={
    <Scroll horizontal scrollbar={false} role="radiogroup" testID={props.id} accessibilityLabel={props.label}
      class="h-8 max-w-full shrink-0 self-start" contentClass={segmentRail} classList={{ "opacity-50": !!props.disabled }}>
      {choices()}
    </Scroll>
  }>
    <Scroll horizontal scrollbar={false} role="tablist" testID={props.id} accessibilityLabel={props.label}
      class="h-8 max-w-full shrink-0 self-start" contentClass={segmentRail} classList={{ "opacity-50": !!props.disabled }}>
      {choices()}
    </Scroll>
  </If>;
}

export function MachineTabs(props: {
  id: string; machines: { id: string; name: string }[]; value: string; onChange: (id: string) => void;
}) {
  return <If when={props.machines.length > 1}>
    <Segments tabs id={props.id} label="选择机器" value={props.value}
      options={props.machines.map(m => ({ value: m.id, label: m.name }))} onChange={props.onChange} />
  </If>;
}
