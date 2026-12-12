import { Scroll, Text, token, View, type ViewRef } from "nsh";
import { imeComposing } from "../ime";
import { Icon } from "../kit";
import { touch } from "../mobile/touch";
import { segmentGlide, segmentLabel } from "../segments";

/** Scope radios and question tabs share a rail, preserving their different
 * semantics. Long sets scroll horizontally instead of moving the footer. */
export function CardSegments<T>(props: {
  items: readonly T[];
  label: (item: T, index: number) => string;
  id: (item: T, index: number) => string;
  selected: (item: T, index: number) => boolean;
  select: (item: T, index: number) => void;
  done?: (item: T) => boolean;
  phone?: boolean;
  disabled?: boolean;
  tabs?: boolean;
}) {
  const glide = segmentGlide(props.phone ? 4 : 0, !!props.phone);
  const buttons = new Map<number, ViewRef>();
  const select = (index: number) => {
    if (props.disabled || index < 0 || index >= props.items.length) return;
    props.select(props.items[index]!, index);
  };
  const rail = {
    horizontal: true,
    class: "max-w-full shrink self-start",
    contentClass: props.phone ? "flex-row items-center gap-0.5 px-0.5" : glide.railClass,
  };
  const controls = () => (
    <>
      <If when={props.phone}><View class={`absolute inset-x-0 inset-y-0.5 ${glide.railClass}`} style={{ pointerEvents: "none" }} /></If>
      <View class={glide.thumbClass} style={glide.style()} />
      <Each of={props.items} key="index">
        {(item, index) => {
          const id = () => props.id(item(), index());
          const label = () => props.label(item(), index());
          const selected = () => props.selected(item(), index());
          const binding = glide.item(selected, () => !!props.disabled);
          const target = props.phone ? touch(id()) : undefined;
          return (
            <View role={props.tabs ? "tab" : "radio"} testID={id()} accessibilityLabel={label()}
              ref={node => {
                target?.(node);
                if (node) buttons.set(index(), node);
                else buttons.delete(index());
              }}
              accessibilityState={{ selected: selected(), checked: props.tabs ? undefined : selected(), disabled: props.disabled }}
              disabled={props.disabled} onPress={() => select(index())}
              captureKeys={["left", "right", "home", "end"]}
              onKeyDown={event => {
                if (event.repeat || imeComposing() || props.disabled) return;
                const count = props.items.length;
                const next = event.key === "ArrowRight" ? (index() + 1) % count
                  : event.key === "ArrowLeft" ? (index() + count - 1) % count
                  : event.key === "Home" ? 0 : event.key === "End" ? count - 1 : -1;
                if (next < 0) return;
                select(next);
                buttons.get(next)?.focus();
                buttons.get(next)?.reveal({ animated: false });
              }}
              focusVisibleStyle={{ outlineWidth: 2, outlineOffset: -1, outlineColor: token("ring") }}
              {...binding}
              class={`shrink-0 flex-row items-center justify-center gap-1 ${props.phone ? "h-11 min-w-11 rounded-[8px] px-3" : "h-7 rounded-[6px] px-2.5"}`}
              classList={{ "hover:bg-fill": !selected() && !props.disabled, "opacity-40": !!props.disabled }}>
              <If when={!selected() && props.done?.(item())}><Icon name="check" size={12} color={token("success-fg")} /></If>
              <Text class={`${props.phone ? "text-[15px]" : "text-xs"} ${segmentLabel(selected())}`}>{label()}</Text>
            </View>
          );
        }}
      </Each>
    </>
  );
  return props.tabs
    ? <Scroll {...rail} role="tablist" accessibilityLabel="问题">{controls()}</Scroll>
    : <Scroll {...rail} role="radiogroup" accessibilityLabel="记住范围">{controls()}</Scroll>;
}
