// Small parts of the usage-limit UI (Desktop-Usage-Limit): its icons and the 26pt `.btn-sm` pill.
// Kept apart from ./kit so the shared kit stays as it is.
import { Image, Text, View, windowSize } from "nsh";
import clock from "../../../assets/icons/clock.svg";
import errorCircle from "../../../assets/icons/error-circle.svg";
import gauge from "../../../assets/icons/gauge.svg";
import queue from "../../../assets/icons/queue.svg";
import { Icon, type IconName, ink } from "../kit";

const icons = { gauge, queue, clock, errorCircle };
export type LimitIconName = keyof typeof icons;

/** Theme colours the limit UI tints icons with (resolved when read, so dark mode follows). */
export const limitInk = {
  get warningFg() { return ink.warningFg; },
  get infoFg() { return ink.infoFg; },
  get successFg() { return ink.successFg; },
  get danger() { return ink.danger; },
  get title() { return ink.title; },
};

export function LimitIcon(props: { name: LimitIconName; size?: number; color?: string; label?: string }) {
  const size = props.size ?? 16;
  return (
    <Image
      src={icons[props.name]}
      accessibilityLabel={props.label}
      style={{ width: size, height: size, tintColor: props.color ?? ink.subtitle, flexShrink: 0 }}
    />
  );
}

export type SmallVariant = "primary" | "ghost" | "secondary" | "surface";

const smallClass: Record<SmallVariant, string> = {
  primary: "bg-primary active:bg-primary/85",
  ghost: "active:bg-fill-weak",
  secondary: "bg-fill active:bg-fill-medium",
  surface: "bg-surface active:bg-fill-weak",
};
const smallText: Record<SmallVariant, string> = {
  primary: "text-primary-foreground",
  ghost: "text-subtitle",
  secondary: "text-title",
  surface: "text-title",
};

/** `.btn.btn-sm`: a 26pt pill with 12pt text. */
export function SmallButton(props: {
  label: string;
  variant?: SmallVariant;
  onPress?: () => void;
  testID?: string;
  trailing?: IconName;
  disabled?: boolean;
}) {
  const v = () => props.variant ?? "ghost";
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={() => props.onPress?.()}
      class={`${windowSize().width < 640 ? "h-11" : "h-[26px]"} shrink-0 flex-row items-center gap-1 rounded-full px-2.5 focus-visible:ring-2 focus-visible:ring-ring ${smallClass[v()]}`}
      classList={{ "opacity-40": !!props.disabled }}
    >
      <Text class={`text-xs font-medium ${smallText[v()]}`}>{props.label}</Text>
      <If when={props.trailing}>{(t) => <View class="shrink-0"><Icon name={t()} size={12} color={v() === "primary" ? ink.onPrimary : ink.subtitle} /></View>}</If>
    </View>
  );
}
