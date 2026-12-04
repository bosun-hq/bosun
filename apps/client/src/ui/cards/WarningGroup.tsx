// Runtime warnings (`notice`, level warning, a runtime's own code): one quiet line in the 工作记录 row's style, "⚠ › 2 条配置警告"
// (the phone's: text, then the chevron), collapsed; opened it is ONE card with a block per warning (data/warning-blocks.ts): the
// first sentence as the title with how often it repeated as a small chip on its first line, the rest as a description, `code` in
// mono without its backticks, and the keys a warning lists per file each once with the file (and its scope) under them. The small
// amber icon is the only difference from a tool run, so a warning is not mistaken for one. Not a conversation card: it never
// competes with it. Errors keep their own Notice card. The text can hold paths: it is shown here and nowhere else (never logged);
// the writer's home directory shows as ~ only when the writer reported it. A block longer than eight lines starts cut, with
// 展开全文; ⌘C on a selection inside a block copies the original text. Opening keeps the tapped row where it is on screen.
import { cleanup, Clipboard, computed, effect, keymap, signal, Text, View, type ViewRef } from "nsh";
import { blockLines, foldHeight, parseWarning, rawFor, reading, selectionAfter, type SelectionOwner, type Span } from "../../data/warning-blocks";
import type { WarningGroupItem } from "../../data/types";
import { warningSummary } from "../../data/warning-group";
import type { Store } from "../../store";
import { Icon, ink } from "../kit";
import { frameOf, measured } from "../measure";
import { touch } from "../mobile/touch";
import { toggleInPlace } from "./open-in-place";

/** A block shows this many lines of text before 展开全文. */
export const BLOCK_LINES = 8;

/** The gap above each kind of line, as the draft has it (a key stands 6 from what is above it, the others 4). */
const GAP = { title: 0, text: 4, key: 6, file: 4 } as const;

function Runs(props: { spans: readonly Span[] }) {
  return (
    <Each of={props.spans} key="index">
      {(span) => <Text class={span().mono ? "font-mono text-title" : ""}>{span().text}</Text>}
    </Each>
  );
}

/** Who holds the selection of the blocks (the one that wrote it last). */
const selection = signal<SelectionOwner>(null);
let blocks = 0;

function Block(props: { item: () => WarningGroupItem; line: () => WarningGroupItem["lines"][number]; first: boolean; home: () => string | undefined; store: Store; phone?: boolean }) {
  const store = props.store;
  const block = computed(() => parseWarning(props.line().text, props.line().count, props.home()));
  const lines = computed(() => blockLines(block()));
  const phone = () => !!props.phone;
  // How many lines each line drew and how tall it was when laid out whole (clipping does not change them), to count the block's lines.
  const drawn = signal<Record<string, { lines: number; height: number }>>({});
  const note = (key: string, patch: Partial<{ lines: number; height: number }>) => drawn.update((all) => {
    const now = all[key] ?? { lines: 0, height: 0 };
    return now.lines === (patch.lines ?? now.lines) && now.height === (patch.height ?? now.height) ? all : { ...all, [key]: { ...now, ...patch } };
  });
  const measure = (key: string) => ({
    onTextLayout: (e: { lines: readonly unknown[] }) => note(key, { lines: e.lines.length }),
    onLayout: (e: { bounds: { size: { height: number } } }) => note(key, { height: Math.round(e.bounds.size.height * 100) / 100 }),
  });
  const parts = () => lines().map((line) => ({ lines: drawn()[line.key]?.lines ?? 0, height: drawn()[line.key]?.height ?? 0, gap: GAP[line.kind] }));
  // Counted once every line has reported both (a line that has not been laid out yet is not a line that is not there).
  const ready = () => parts().every((part) => part.lines > 0 && part.height > 0);
  const long = () => ready() && parts().reduce((sum, part) => sum + part.lines, 0) > BLOCK_LINES;
  const full = () => store.card<boolean>(props.item().id, `full:${props.line().id}`, false);
  const folded = () => long() && !full();
  // Selecting and copying give the original text: while a selection is inside this block, and no text field has the keyboard, ⌘C
  // writes it as the runtime wrote it. The selection is the last block's to hold; it is dropped when the block reports nothing
  // selected or goes away. The phone's own copy sheet is the platform's and gives what is drawn.
  const me = `warning-block:${++blocks}`;
  effect(() => {
    const held = selection();
    if (!held || held.id !== me) return;
    return keymap.bind("mod+c", () => { Clipboard.writeText(rawFor(block(), held.text)).catch(() => {}); }, { when: "notEditing" });
  });
  // A selection made in a message (the store keeps one for a quote) is a newer selection than this block's: let go of it.
  effect(() => { if (store.messageSelection()) selection.update((held) => selectionAfter(held, me, "")); });
  cleanup(() => selection.update((held) => selectionAfter(held, me, "")));
  const title = {
    class: "min-w-0 flex-1 font-semibold text-title",
    classList: { "text-[15px] leading-[22px]": phone(), "text-sm leading-5": !phone() },
  };
  return (
    <View testID={`warning-line:${props.line().id}`} class="px-3.5 py-3" classList={{ "border-t border-hairline": !props.first }}>
      <View
        ref={measured(`warning-row:block:${props.line().id}`)}
        selectable
        accessible
        accessibilityLabel={reading(block())}
        onSelectionChange={(e) => selection.update((held) => selectionAfter(held, me, e.text))}
        class="overflow-hidden"
        style={folded() ? { height: foldHeight(parts(), BLOCK_LINES) } : undefined}
      >
        <Each of={lines()} key={(line) => line.key}>
          {(line) => (
            <If
              when={line().kind === "title"}
              else={
                <Text
                  {...measure(line().key)}
                  class="text-[13px] text-description"
                  classList={{ "mt-1": line().kind !== "key", "mt-1.5": line().kind === "key", "leading-5": line().kind === "key", "leading-[19px]": line().kind !== "key" }}
                >
                  <Runs spans={line().spans} />
                </Text>
              }
            >
              <View class="flex-row items-start gap-2">
                <Text testID={`warning-title:${props.line().id}`} {...measure(line().key)} {...title}>
                  <Runs spans={line().spans} />
                </Text>
                <If when={block().chip}>
                  {(chip) => (
                    <View testID={`warning-count:${props.line().id}`} class="h-5 shrink-0 justify-center rounded-full bg-fill px-2" classList={{ "mt-px": phone() }}>
                      <Text class="text-xs font-medium text-description">{chip()}</Text>
                    </View>
                  )}
                </If>
              </View>
            </If>
          )}
        </Each>
      </View>
      <If when={long()}>
        <View
          ref={props.phone ? touch(`warning-full:${props.line().id}`) : undefined}
          role="button"
          testID={`warning-full:${props.line().id}`}
          accessibilityState={{ expanded: full() }}
          accessibilityLabel={full() ? "收起" : "展开全文"}
          onPress={() => store.setCard(props.item().id, { [`full:${props.line().id}`]: !full() })}
          class="self-start justify-center"
          classList={{ "min-h-11": phone(), "h-7": !phone() }}
        >
          <Text class="text-[13px] font-medium text-subtitle">{full() ? "收起" : "展开全文"}</Text>
        </View>
      </If>
    </View>
  );
}

export function WarningGroup(props: { item: () => WarningGroupItem; store: Store; phone?: boolean }) {
  const open = () => props.store.expanded().has(props.item().id);
  const many = () => props.item().lines.length > 1;
  // The writer's own home directory, as its verified inventory reports it: absent until it does, and then paths stay as written.
  const home = () => {
    const machine = props.store.summary()?.location.machineId;
    return machine ? props.store.machine(machine)?.homeDirectory : undefined;
  };
  // One warning is its own text on the row (cut to a line while closed); several are a count and a list.
  const headline = () => {
    const [only] = props.item().lines;
    return `${warningSummary(props.item())}${!many() && only && only.count > 1 ? ` ×${only.count}` : ""}`;
  };
  let row: ViewRef | undefined;
  const register = props.phone ? touch(props.item().id) : measured(`warning-row:${props.item().id}`);
  return (
    <View class="gap-1.5">
      <View
        ref={(view) => { row = view ?? undefined; register?.(view); }}
        role="button"
        testID={props.item().id}
        accessibilityState={{ expanded: open() }}
        onPress={() => toggleInPlace(props.item().id, {
          open: () => props.store.expanded().has(props.item().id),
          toggle: () => props.store.toggleWorkLog(props.item().id),
          list: props.store.timeline.ref,
          current: (list) => props.store.timeline.ref === list,
          last: () => props.store.displayItems().at(-1)?.id,
          frameOfRow: async (id) => {
            const frame = await frameOf(`timeline-row:${id}`);
            return frame && { y: frame.y, height: frame.height };
          },
          row: () => row,
          index: () => props.store.displayItems().findIndex((entry) => entry.id === props.item().id),
          afterLayout: (next) => requestAnimationFrame(() => requestAnimationFrame(next)),
        })}
        class="min-w-0 max-w-full self-start"
      >
        <View class="min-w-0 flex-row items-center gap-1.5" classList={{ "min-h-11": !!props.phone }}>
          <View class="shrink-0"><Icon name="alert" size={14} color={ink.warningFg} /></View>
          <If when={props.phone} else={
            <Text testID={`${props.item().id}:summary`} class="min-w-0 shrink text-sm text-description" classList={{ truncate: !open() && !many() }}>
              {`${open() ? "⌄" : "›"} ${headline()}`}
            </Text>
          }>
            <Text testID={`${props.item().id}:summary`} class="min-w-0 shrink text-[15px] text-subtitle" classList={{ truncate: !open() && !many() }}>
              {headline()}
            </Text>
            <View class="shrink-0"><Icon name={open() ? "chevronDown" : "chevronRight"} size={12} color={ink.subtitle} /></View>
          </If>
        </View>
      </View>
      <If when={open() && many()}>
        <View
          role="list"
          accessibilityLabel={warningSummary(props.item())}
          testID={`${props.item().id}:lines`}
          class="overflow-hidden rounded-2xl border border-hairline bg-surface"
        >
          <Each of={props.item().lines} key={(line) => line.id}>
            {(line, index) => <Block item={props.item} line={line} first={index() === 0} home={home} store={props.store} phone={props.phone} />}
          </Each>
        </View>
      </If>
    </View>
  );
}
