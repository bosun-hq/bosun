import { Text, token, View } from "nsh";
import { messageTimeParts } from "../data/reset-time";
import { runtimeMark, tileClasses } from "../data/runtime-registry";
import type { EventChip, ThreadEvent } from "../data/thread-events";
import { Icon, type IconName } from "./kit";

const icons: Record<Exclude<ThreadEvent["event"], "runtime">, IconName> = {
  model: "cpu", effort: "bulb", settings: "sliders", permission: "shield", stopped: "stop", interrupted: "wifiOff",
};

/** An old or new value of the change: text inside the row, never a control. */
function ValueTag(props: { chip: EventChip }) {
  const c = () => props.chip;
  return <View class="min-w-0 shrink flex-row items-center gap-1 rounded-md border px-2 py-0.5"
    classList={{ "bg-fill-weak border-hairline": !!c().old, "bg-card border-border": !c().old && !c().info, "bg-info-bg border-info-border": !!c().info }}>
    <If when={c().level}><View class="flex-row items-end gap-px">
      <Each of={[4,7,10,10]}>{(height, index) => <View style={{ width: 3, height: height(), backgroundColor:
        token(index() < (c().level ?? 0) ? c().old ? "description" : "title" : "fill-medium") }} />}</Each>
    </View></If>
    <Text class="min-w-0 shrink text-xs" classList={{ "font-mono": !!c().mono, "line-through text-description": !!c().old,
      "text-info-fg": !!c().info, "text-title": !c().old && !c().info }}>{c().text}</Text>
  </View>;
}

function Mark(props: { runtime: string }) {
  // Decorative: the row's own label names both runtimes.
  return <View class="h-8 w-8 items-center justify-center rounded-[9px]" classList={tileClasses(props.runtime)}>
    <Icon decorative name={runtimeMark(props.runtime).icon} color={token(runtimeMark(props.runtime).color)} />
  </View>;
}

export function ThreadEventRow(props: { item: () => ThreadEvent; machine?: string }) {
  const item = props.item;
  const boundary = () => item().event === "runtime", warning = () => item().event === "interrupted";
  const time = () => messageTimeParts(item().ts)?.compact ?? "";
  const note = () => item().offline && props.machine ? `${props.machine} 已离线` : item().note;
  const summary = () => {
    const row = item(), values = row.chips.map(c => c.text);
    const change = row.from ? `从 ${row.from} ${row.label}` : row.chips[0]?.old
      ? `${row.label}从 ${values[0]} 换成 ${values[1]}` : [row.label, ...values].join(" ");
    return [change, note(), time()].filter(Boolean).join("，");
  };
  return <View accessible accessibilityLabel={summary()} testID={`event:${item().event}:${item().id}`}
    class="flex-row flex-wrap items-center gap-2" classList={{
      "rounded-xl border border-warning-border bg-warning-bg px-3 py-2": warning(),
      "rounded-[14px] border border-border bg-card px-4 py-3.5": boundary(),
    }}>
    <If when={boundary()} else={<>
      <View class="h-[26px] w-[26px] items-center justify-center rounded-lg"
        classList={{ "bg-fill": !warning(), "bg-warning-border": warning() }}>
        <Icon decorative name={icons[item().event as keyof typeof icons]} size={15} color={token(warning() ? "warning-fg" : "subtitle")} />
      </View>
      <Text class="text-[13px] font-semibold" classList={{ "text-warning-fg": warning(), "text-subtitle": !warning() }}>{item().label}</Text>
      <Each of={item().chips}>{(chip, index) => <>
        <If when={index() === 1 && item().chips[0]?.old}><Icon decorative name="arrowRight" size={14} color={token("helper")} /></If>
        <ValueTag chip={chip()} />
      </>}</Each>
      <If when={note()}><Text class="shrink text-[13px] text-description">{note()}</Text></If>
      <View class="flex-1" />
    </>}>
      <Mark runtime={item().from ?? ""} /><Icon decorative name="arrowRight" size={14} color={token("helper")} /><Mark runtime={item().to ?? ""} />
      <View class="min-w-0 flex-1 gap-1"><Text class="text-sm font-semibold text-title">{item().label}</Text>
        <Text class="text-[13px] text-description">{note()}</Text></View>
    </If>
    <Text class="text-xs text-helper">{time()}</Text>
  </View>;
}
