// A bottom sheet with one list of choices: the machine and project filters of Mobile-Home, and the pickers other screens
// open. 44pt rows, the chosen one marked with a check; a press chooses and closes. `variant="card"` is the composer's own
// look (Mobile-Composer): a grabber, a 22pt title, the choices in one rounded card, as its model and permission sheets.
import { safeArea, Scroll, Text, token, View, type JSX } from "nsh";
import { Sheet } from "nsh/base";
import { Icon } from "../kit";
import { RuntimeLogo } from "../RuntimeLogo";
import { TOUCH } from "./kit";
import { touch } from "./touch";

/** `description` is a line under the label; `note` a second one in the warning color; a `disabled` row says why in `note`. */
export type Choice = { id: string | null; label: string; runtime?: string; detail?: string; description?: string; note?: string; disabled?: boolean };

export function ChoiceSheet(props: {
  open: boolean;
  title: string;
  choices: readonly Choice[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  onClose: () => void;
  testID?: string;
  variant?: "card";
  /** Drawn under the choices, for a sheet that shows something besides (or instead of) them. */
  children?: JSX.Element;
}) {
  const card = () => props.variant === "card";
  const rows = () => <ChoiceRows choices={props.choices} selected={props.selected} card={card()}
    onSelect={(id) => { props.onSelect(id); props.onClose(); }} />;
  return (
    <Sheet open={props.open} accessibilityLabel={props.title} closeOnSwipe
      grabber={card()} grabberAccessibilityLabel="拖动关闭" grabberClass="mb-1 mt-1.5 h-[5px] w-9 self-center rounded-full bg-fill-strong"
      popupClass={card() ? "max-h-[75%] rounded-t-[20px] bg-background px-4" : "max-h-[75%] rounded-t-[20px] bg-background"}
      popupStyle={{ paddingBottom: Math.max(safeArea().bottom, 20) }}
      backdropClass="bg-overlay"
      onOpenChange={(event) => { if (!event.open) props.onClose(); }}>
      <View testID={props.testID} class="min-h-0 shrink">
        <View class="flex-row items-center gap-2" classList={{ "px-1": card(), "px-5": !card() }} style={{ minHeight: 52 }}>
          <Text role="header" class="min-w-0 flex-1 truncate font-bold text-title">{props.title}</Text>
          <View ref={touch("choice-close")} role="button" testID="choice-close" accessibilityLabel="关闭" onPress={props.onClose}
            class="shrink-0 items-center justify-center" style={{ width: TOUCH, height: TOUCH }}>
            <View class="h-[30px] w-[30px] items-center justify-center rounded-full bg-fill"><Icon name="x" size={14} color={token("description")} /></View>
          </View>
        </View>
        <Scroll class="min-h-0 shrink" classList={{ "px-5": !card() }}>
          <If when={card()} else={rows()}>
            <View class="mb-3 overflow-hidden rounded-2xl border border-hairline bg-surface">{rows()}</View>
          </If>
          {props.children}
        </Scroll>
      </View>
    </Sheet>
  );
}


export function ChoiceRows(props: {
  choices: readonly Choice[];
  selected: string | null;
  card: boolean;
  onSelect: (id: string | null) => void;
}) {
  const card = () => props.card;
  return (
    <Each of={props.choices} key={(choice) => choice.id ?? "all"}>
      {(choice, i) => (
        <View ref={touch(`choice:${choice().id ?? "all"}`)} role="button" testID={`choice:${choice().id ?? "all"}`} accessibilityLabel={choice().label}
          accessibilityState={{ selected: props.selected === choice().id, disabled: !!choice().disabled }} disabled={choice().disabled}
          onPress={() => { if (choice().disabled) return; props.onSelect(choice().id); }}
          class="flex-row items-center gap-3 py-2.5 active:bg-fill-weak"
          classList={{ "border-b border-hairline": !card(), "border-t border-hairline": card() && i() > 0 }} style={{ minHeight: card() ? 48 : TOUCH, paddingHorizontal: card() ? 16 : 0 }}>
          <If when={choice().runtime}>{runtime => <RuntimeLogo runtime={runtime()} size={18} />}</If>
          <If when={choice().description || choice().note} else={
            <Text class="min-w-0 flex-1 text-[17px] text-title" classList={{ "font-medium": props.selected === choice().id, "opacity-40": !!choice().disabled }}>{choice().label}</Text>
          }>
            <View class="min-w-0 flex-1 gap-0.5" classList={{ "opacity-40": !!choice().disabled }}>
              <Text class="text-[17px] text-title" classList={{ "font-medium": props.selected === choice().id }}>{choice().label}</Text>
              <If when={choice().description}>{(line) => <Text class="text-[13px] leading-[18px] text-description">{line()}</Text>}</If>
              <If when={choice().note}>{(line) => <Text class="text-[13px] leading-[18px] text-warning-fg">{line()}</Text>}</If>
            </View>
          </If>
          <If when={choice().detail}>{(detail) => <Text class="shrink-0 text-[13px] text-description">{detail()}</Text>}</If>
          <If when={props.selected === choice().id}><View class="shrink-0"><Icon name="check" size={18} color={token("title")} /></View></If>
        </View>
      )}
    </Each>
  );
}
