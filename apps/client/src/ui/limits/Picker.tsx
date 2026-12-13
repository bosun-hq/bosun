// C6: the reassign picker. Every (machine, account) of the account snapshot by share left; limited
// ones stay in the list, disabled, saying why. Reassigning is always one click of the user's: it
// changes permissions, account and billing (#116 §8).
import { Scroll, Text, View, windowSize } from "nsh";
import { Popover, Sheet } from "nsh/base";
import type { PickerOption, ResumeTarget } from "../../data/limits";
import type { Store } from "../../store";
import { Button, type ButtonVariant, seriesColor } from "../kit";
import { RuntimeLogo } from "../RuntimeLogo";
import { SmallButton, type SmallVariant } from "./parts";

function Toggle(props: { on: boolean; label: string; testID?: string; onPress: () => void }) {
  return (
    <View
      role="switch"
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.on }}
      onPress={props.onPress}
      class="min-h-11 flex-row items-center gap-2.5 rounded-[10px] px-2.5 hover:bg-fill-weak active:bg-fill focus-visible:ring-2 focus-visible:ring-ring"
    >
      <View class={`h-4 w-7 shrink-0 justify-center rounded-full px-0.5 ${props.on ? "items-end bg-primary" : "items-start bg-fill-strong"}`}>
        <View class="h-3 w-3 rounded-full bg-primary-foreground" />
      </View>
      <Text class="min-w-0 flex-1 text-[13px] text-subtitle">{props.label}</Text>
    </View>
  );
}

function OptionRow(props: { option: () => PickerOption; first: boolean; onPick: () => void }) {
  const o = () => props.option();
  const usedPct = () => Math.round(Math.max(0, Math.min(1, 1 - (o().left ?? 0))) * 100);
  return (
    <If
      when={!o().disabled}
      else={
        <View
          accessible
          testID={`pick:${o().key}`}
          accessibilityLabel={`${o().title}，${o().disabled}，不可选`}
          accessibilityState={{ disabled: true }}
          class="min-h-9 flex-row items-center gap-2 rounded-[10px] px-2.5 py-2 opacity-55"
        >
          <RuntimeLogo runtime={o().account.runtime} size={14} />
          <Text class="min-w-0 flex-1 text-[13px] text-title">{o().title}</Text>
          <Text class="shrink-0 text-xs text-warning-fg">{o().disabled ?? ""}</Text>
        </View>
      }
    >
      <View
        role="button"
        testID={`pick:${o().key}`}
        accessibilityLabel={`改派到 ${o().title}，${o().detail}`}
        onPress={props.onPick}
        class="flex-row items-center gap-2 rounded-[10px] px-2.5 py-2 hover:bg-fill-weak active:bg-fill focus-visible:ring-2 focus-visible:ring-ring"
        classList={{ "bg-fill-weak": props.first }}
      >
        <RuntimeLogo runtime={o().account.runtime} size={14} />
        <View class="min-w-0 flex-1 gap-1">
          <Text class="text-[13px] text-title">{o().online ? o().title : `${o().title} · 离线`}</Text>
          <If
            when={o().left !== null}
            else={<Text class="text-xs text-description">{o().online ? o().detail : `${o().detail} · 上线后开始`}</Text>}
          >
            <View class="flex-row items-center gap-1.5">
              <View class="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-fill">
                <View class={`h-1.5 rounded-full ${seriesColor(o().account.runtime)}`} style={{ width: `${usedPct()}%` }} />
              </View>
              <Text class="w-[70px] shrink-0 text-right text-xs text-description">{o().detail}</Text>
            </View>
          </If>
        </View>
      </View>
    </If>
  );
}

/** The picker's list (C6), for the attempts or the run the store's `picker` names. */
export function PickerList(props: { store: Store }) {
  const l = props.store.limits;
  const isRun = () => !!l.picker()?.targets.some((t) => "run" in t);
  const firstEnabled = () => l.pickerOptions().find((o) => !o.disabled)?.key;
  return (
    <View testID="reassign-picker" class="gap-0.5">
      <Text class="px-2.5 pb-1 pt-2 text-xs font-semibold text-description">
        {isRun() ? "换个运行时" : (l.picker()?.targets.length ?? 0) > 1 ? `改派 ${l.picker()!.targets.length} 个子任务到` : "改派到"}
      </Text>
      <Each of={l.pickerOptions()} key={(o) => o.key}>
        {(o) => (
          <OptionRow
            option={o}
            first={o().key === firstEnabled()}
            onPick={() => void l.reassign({ machineId: o().machineId, account: o().account.account })}
          />
        )}
      </Each>
      <View class="mx-1.5 my-1 h-px bg-hairline" />
      <Toggle testID="pick-carry" label="带上子会话摘要和已改文件" on={l.carry()} onPress={() => l.carry.update((v) => !v)} />
    </View>
  );
}

/** A button that opens the picker for `targets`, anchored to itself. */
export function ReassignTrigger(props: {
  store: Store;
  thread: string;
  targets: ResumeTarget[];
  anchor: string;
  label: string;
  testID: string;
  variant?: ButtonVariant;
  small?: SmallVariant;
  /** A chevron after the label: the strip's 换个运行时 has one, the card and group buttons do not. */
  chevron?: boolean;
}) {
  const l = props.store.limits;
  if (!l.source.canReassign) return null;
  const open = () => l.picker()?.anchor === props.anchor;
  const toggle = () => (open() ? l.closePicker() : l.openPicker({ thread: props.thread, targets: props.targets, anchor: props.anchor }));
  const trigger = () => <If when={props.small}
    else={<Button testID={props.testID} label={props.label} variant={props.variant ?? "tertiary"} onPress={toggle} />}>
    {v => <SmallButton testID={props.testID} label={props.label} variant={v()} trailing={props.chevron ? "chevronDown" : undefined} onPress={toggle} />}
  </If>;
  // A phone-width window has no room for a popover beside the button: the same list in a bottom sheet.
  return <If when={windowSize().width < 768} else={
    <Popover open={open()}
      // The trigger's own press drives the store; the popover reports the other ways it closes.
      onOpenChange={({ open: o, reason }) => { if (!o && reason !== "triggerPress" && open()) l.closePicker(); }}
      placement="bottom" align="start" offset={6}
      popupClass="w-[360px] max-w-full rounded-[14px] border border-hairline bg-popover p-1.5 shadow-md"
      trigger={trigger()}>
      <Scroll style={{ maxHeight: Math.max(200, windowSize().height - 120) }}>
        <PickerList store={props.store} />
      </Scroll>
    </Popover>
  }>
    {trigger()}
    <Sheet open={open()} accessibilityLabel="改派到" side="bottom" closeOnSwipe
      onOpenChange={({ open: o }) => { if (!o) l.closePicker(); }}
      popupClass="rounded-t-[20px] bg-surface p-3 shadow-lg" backdropClass="bg-overlay"
      popupStyle={{ maxHeight: windowSize().height - 32 }}>
      <Scroll class="shrink" contentClass="pb-3"><PickerList store={props.store} /></Scroll>
      <Button label="关闭" variant="secondary" onPress={() => l.closePicker()} />
    </Sheet>
  </If>;
}
