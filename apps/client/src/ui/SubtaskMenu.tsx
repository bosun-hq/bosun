// The "…" menu of a nested subtask row in the sidebar: 停止 / 取消 / 重新打开, the same signed commands as the card's pills
// (`store.runSubtaskControl`). Its entries are `store.subtaskControls`: only for the exact current attempt, on a writable thread
// whose writer serves the commands, while connected. A row with no entry has no "…" at all. The menu changes nothing about the
// row: it moves when the writer's verified task record does, and until then the entry says what is under way. A refusal stays in
// the menu, in words.
import { type Signal, signal, Text, View } from "nsh";
import { Popover } from "nsh/base";
import { taskActionProgress, type SubtaskControl } from "../data/subtask-actions";
import type { SubtaskSummary, ThreadId } from "../data/types";
import type { Store } from "../store";
import { Entry } from "./ThreadMenu";
import { Glyph } from "./settings/AccountPage";

export function SubtaskMenu(props: {
  store: Store; parent: ThreadId; subtask: SubtaskSummary; open?: Signal<boolean>; onFocusChange?: (focused: boolean) => void;
}) {
  const s = props.store;
  const menu = props.open ?? signal(false);
  const controls = () => s.subtaskControls(props.parent, props.subtask);
  const press = () => s.subtaskPress(props.parent, props.subtask);
  const held = () => press()?.phase === "busy" || press()?.phase === "applied";
  const run = async (control: SubtaskControl) => {
    await s.runSubtaskControl(props.parent, props.subtask, control.action);
    if (s.subtaskPress(props.parent, props.subtask)?.phase === "applied") menu.set(false);
  };
  const shown = () => press()?.phase === "failed" && press()?.retry === false ? [] : controls();
  return <If when={controls().length > 0}>
    <Popover open={menu()} onOpenChange={({ open }) => menu.set(open)} placement="bottom" align="end"
      trigger={<View testID={`subtask-menu:${props.subtask.id}`} role="button" accessibilityLabel={`${props.subtask.title} 的更多操作`} focusable
        onFocus={() => props.onFocusChange?.(true)} onBlur={() => props.onFocusChange?.(false)}
        class="h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-fill-weak active:bg-fill" classList={{ "bg-fill": menu() }}>
        <Glyph name="more" size={16} tint="subtitle" /></View>}
      popupClass="w-[220px] gap-0.5 rounded-xl border border-hairline bg-popover p-1 shadow-md">
      <Each of={shown()} key={(control) => control.action}>{(control) =>
        <Entry id={`subtask-menu-${control().action}:${props.subtask.id}`} disabled={held()}
          label={held() ? taskActionProgress[control().action] : control().label} onPress={() => void run(control())} />}</Each>
      <If when={press()?.phase === "failed" ? press()?.message : undefined}>
        {(message) => <Text testID={`subtask-menu-error:${props.subtask.id}`} class="px-2.5 pb-1.5 pt-1 text-xs text-danger">{message()}</Text>}
      </If>
    </Popover>
  </If>;
}
