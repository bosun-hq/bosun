// 提问导航 (Desktop-Navigation): a rail of short ticks in the left gutter beside the timeline column
// (never over the text; hidden when the window leaves no gutter for it), one per message
// the user sent (replies to subtasks included). The current one is longer and darker, a faint bar
// marks the rows in view, and an orange dot follows a prompt that has something waiting after it.
// Hover shows who / where / when, the first two lines and the references; a click jumps there and
// highlights the message for a moment. ⌥↑ / ⌥↓ move between prompts.
import { computed, effect, type ListRef, signal, Text, View } from "nsh";
import { Tooltip } from "nsh/base";
import { splitRefs } from "../data/messageText";
import type { TimelineItem } from "../data/types";
import type { Store } from "../store";
import { Chip } from "./kit";
import { measured } from "./measure";
import { targetWho } from "../data/subtask-target";
import { bindShortcut } from "./shortcuts";

/** The timeline column's width (808pt, centred); the rail lives in the gutter left of it. */
export const COLUMN_WIDTH = 808;
const RAIL_LEFT = 12;
const RAIL_WIDTH = 24;
/** Clear space the rail keeps from the column; with less gutter than this it is hidden. */
const RAIL_CLEARANCE = 8;
/** Whether a view this wide has a gutter beside the timeline column that holds the rail. */
export const railFits = (viewWidth: number) =>
  (viewWidth - Math.min(viewWidth, COLUMN_WIDTH)) / 2 >= RAIL_LEFT + RAIL_WIDTH + RAIL_CLEARANCE;

export type Prompt = {
  /** Stable identity: the user message's id, or `<subtask id>#<n>` for its n-th reply. Replies to
   * one subtask share a timeline row, so the row index alone cannot tell them apart. */
  key: string;
  /** Row of the timeline it lives in (a user message, or the subtask card it replied to). */
  index: number;
  itemId: string;
  text: string;
  from: string;
  at: string;
  refs: string[];
  to?: string;
  /** Something waits for the user between this prompt and the next. */
  waiting: boolean;
};

const isWaiting = (i: TimelineItem) =>
  (i.kind === "approval" && i.state === "pending") ||
  ((i.kind === "question" || i.kind === "plan_review" || i.kind === "secret") && i.state === "waiting") ||
  (i.kind === "subtask" && (i.state === "waiting_approval" || i.state === "waiting_input"));

/** The prompts of a timeline, in order. */
export function prompts(items: readonly TimelineItem[], machineLabel: (machineId: string) => string): Prompt[] {
  // One pass: a waiting item marks the prompt before it.
  const out: Prompt[] = [];
  items.forEach((item, index) => {
    if (item.kind === "user") {
      const meta = item.meta ?? "";
      const split = splitRefs(item.md);
      out.push({
        key: item.id,
        index,
        itemId: item.id,
        text: split.text,
        from: item.from ?? /来自 ([^·]+?) ·/.exec(meta)?.[1] ?? "这台 Mac",
        at: item.at ?? /(\d{1,2}:\d{2})\s*$/.exec(meta)?.[1] ?? "",
        refs: item.quotes ?? split.refs,
        ...(item.to ? { to: item.to } : {}),
        waiting: false,
      });
    } else if (item.kind === "subtask") {
      const who = targetWho(item, machineLabel).line;
      for (const [n, r] of (item.replies ?? []).entries()) {
        out.push({ key: `${item.id}#${n}`, index, itemId: item.id, text: r.text, from: r.from, at: r.at, refs: r.refs ?? [], to: who, waiting: false });
      }
    }
    const last = out[out.length - 1];
    if (last && isWaiting(item)) last.waiting = true;
  });
  return out;
}

/** The prompt being read: the last one at or above the bottom of the view. */
export function currentPrompt(list: Prompt[], last: number): number {
  let cur = 0;
  list.forEach((p, k) => {
    if (p.index <= last) cur = k;
  });
  return cur;
}

const TICK_GAP = 28;
const MIN_GAP = 8;

export function PromptNav(props: { store: Store; list: () => ListRef | undefined; height: () => number; width: () => number }) {
  const s = props.store;
  const all = computed(() => prompts(s.displayItems(), s.machineLabel));
  /** The prompt the user jumped to: it stays current (even when it shares a row with other
   * replies) until the view scrolls on and its row leaves it, or the thread changes. */
  const picked = signal<{ thread: string | null; key: string; viewport: { first: number; last: number } } | null>(null);
  const cur = computed(() => {
    const list = all();
    const p = picked();
    const vp = s.viewport();
    if (p && p.thread === s.loadedId()) {
      const k = list.findIndex((x) => x.key === p.key);
      const row = list[k]?.index ?? -1;
      if (k >= 0 && (vp === p.viewport || (row >= vp.first && row <= vp.last))) return k;
    }
    return currentPrompt(list, vp.last);
  });
  const railH = () => Math.max(40, Math.min(props.height() - 48, all().length * TICK_GAP));
  /** Where a timeline row sits on the rail: by its position in the thread, never closer than MIN_GAP. */
  const y = (index: number) => (s.displayItems().length > 1 ? (index / (s.displayItems().length - 1)) * railH() : 0);
  const shown = computed(() => {
    // Long threads keep at most one tick per MIN_GAP points (the current one always shows).
    const list = all();
    const max = Math.max(2, Math.floor(railH() / MIN_GAP));
    if (list.length <= max) return list.map((p, k) => ({ p, k }));
    const step = list.length / max;
    const keep = new Set<number>([cur()]);
    for (let k = 0; k < max; k++) keep.add(Math.floor(k * step));
    return [...keep].sort((a, b) => a - b).map((k) => ({ p: list[k]!, k }));
  });
  const positions = computed(() => {
    let prev = -Infinity;
    return shown().map(({ p, k }) => {
      const at = Math.min(railH(), Math.max(y(p.index), prev + MIN_GAP));
      prev = at;
      return { p, k, at };
    });
  });
  const jump = (k: number) => {
    const p = all()[k];
    if (!p) return;
    props.list()?.scrollToIndex({ index: p.index, animated: true, viewPosition: 0.3 });
    picked.set({ thread: s.loadedId(), key: p.key, viewport: s.viewport() });
    s.flash(p.itemId);
  };
  const pickedNow = () => {
    const p = picked();
    return !!p && p.thread === s.loadedId() && all()[cur()]?.key === p.key;
  };
  // ⌥↑: the prompt before the current one; when the view sits inside a prompt that began above it
  // (and nothing was picked), first back to that prompt's start. ⌥↓: the next one.
  const up = () => jump(!pickedNow() && (all()[cur()]?.index ?? 0) < s.viewport().first ? cur() : Math.max(0, cur() - 1));
  const down = () => jump(Math.min(all().length - 1, cur() + 1));
  // Outside text fields always; from the composer too while it is empty (the keys edit nothing
  // there then), so sending a message and stepping back through prompts needs no click.
  const composerEmpty = computed(() => s.draft() === "");
  effect(() => {
    if (s.chatSettingsOpen()) return;
    const when = composerEmpty() ? "always" : undefined;
    const unbindUp = bindShortcut("prompt-previous", up, { when: when ?? "default" });
    const unbindDown = bindShortcut("prompt-next", down, { when: when ?? "default" });
    return () => { unbindUp(); unbindDown(); };
  });

  return (
    <If when={all().length > 1 && railFits(props.width())}>
      <View
        ref={measured("prompt-nav")}
        testID="prompt-nav"
        role="navigation"
        accessibilityLabel="提问导航"
        class="absolute left-3 w-6"
        style={{ height: railH() + 12, top: Math.max(16, (props.height() - railH()) / 2) }}
      >
        {/* The rows in view. */}
        <View
          testID="prompt-nav-viewport"
          class="absolute -left-1 w-0.5 rounded-sm bg-fill-strong"
          style={{
            top: Math.max(0, Math.min(railH(), y(s.viewport().first))),
            height: Math.max(8, Math.min(railH() + 6, y(s.viewport().last) - y(s.viewport().first) + 6)),
          }}
        />
        <Each of={positions()} key={(x) => x.p.key}>
          {(x) => (
            <View
              role="button"
              testID={`nav-tick:${x().k + 1}`}
              accessibilityLabel={`跳到第 ${x().k + 1} 条：${x().p.text.split("\n")[0]}`}
              accessibilityState={{ selected: x().k === cur() }}
              onPress={() => jump(x().k)}
              class="absolute left-0 h-3 w-6 justify-center"
              style={{ top: x().at }}
              tooltip={
                <Tooltip delay={150} placement="right" class="w-[300px] gap-1 rounded-2xl border border-hairline bg-popover px-3 py-2.5 shadow-lg">
                  <Text class="text-xs text-description">{`第 ${x().k + 1} / ${all().length} 条 · 你 · ${x().p.from}${x().p.at ? ` · ${x().p.at}` : ""}`}</Text>
                  <Text class="line-clamp-2 text-[13px] leading-5 text-title">{x().p.text}</Text>
                  <If when={x().p.refs.length > 0 || x().p.to}>
                    <View class="flex-row flex-wrap gap-1.5">
                      <Each of={x().p.refs} key="index">
                        {(r) => (
                          <View class="max-w-full">
                            <Chip>
                              <Text class="min-w-0 shrink truncate font-mono text-xs text-title">{r()}</Text>
                            </Chip>
                          </View>
                        )}
                      </Each>
                      <If when={x().p.to}>
                        {(to) => (
                          <View class="max-w-full">
                            <Chip>
                              <Text class="min-w-0 shrink truncate text-xs text-subtitle">{`→ ${to()}`}</Text>
                            </Chip>
                          </View>
                        )}
                      </If>
                    </View>
                  </If>
                </Tooltip>
              }
            >
              <View
                testID={x().k === cur() ? "nav-current" : undefined}
                class="h-0.5 rounded-sm"
                classList={{ "w-3.5 bg-title": x().k === cur(), "w-2 bg-border": x().k !== cur() }}
              />
              <If when={x().p.waiting}>
                <View testID={`nav-waiting:${x().k + 1}`} class="absolute left-[18px] h-1.5 w-1.5 rounded-full bg-warning" />
              </If>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
