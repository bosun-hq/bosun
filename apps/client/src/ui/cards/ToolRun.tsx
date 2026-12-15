// A run of two or more consecutive tool calls and thoughts as one quiet line (Desktop-Thread's 工作记录 line, with Orca's
// sentence): "读取 3 个文件、运行 2 个命令", in present tense while the run is live (and then the newest call by name), a
// count of the calls that failed or were cut short, and a quiet ✓ once everything settled well. Collapsed by default; a run
// holding a failed call opens by itself (the board). The rows are mounted only while it is open, and its open state lives in
// the store, so it survives the row being recycled. A single call is not a run: it is its own row (cards/ToolCalls). A run of
// more than 12 steps mounts a window of them (data/run-window.ts), and one that opened by itself shows only its failures.
// While the run is live and shut, its row is a ticker: the newest step (its glyph and one line) swaps in place with a short
// slide and fade, each step staying at least a moment so a burst does not strobe (data/run-ticker.ts); the row never changes
// height. Opened, the list shows the steps with their own state and ends in 收起. Reduced motion lands the swap without moving.
import { computed, createMotion, effect, platform, reduceMotion, signal, Text, untracked, View } from "nsh";
import { swapMotion, TICKER_IDLE, tickerStep, type TickerState } from "../../data/run-ticker";
import { lastThoughtId } from "../../data/thought-row";
import { callLabel, callState, runHeader, runMarks } from "../../data/tool-run";
import type { ToolCall, WorkLogItem } from "../../data/types";
import type { Store } from "../../store";
import { runOpening } from "./runOpen";
import { Icon, ink } from "../kit";
import { disclosure, DisclosureArrow, ThinkingDot } from "./CardMotion";
import { runLife } from "./runLive";
import { KindTile, StateMark, tileIcon, ToolCalls } from "./ToolCalls";

/** The live, shut run's current step. `latest` is its newest step's id while the run is live, and `null` otherwise (the
 * ticker then goes idle and schedules nothing). */
function Ticker(props: { id: string; calls: () => ToolCall[]; latest: () => string | null }) {
  const state = signal<TickerState>(TICKER_IDLE);
  const motion = createMotion();
  const shown = computed(() => {
    const calls = props.calls();
    return calls.find(call => call.id === state().shown) ?? calls.filter(call => !call.thought).at(-1);
  });
  effect(() => {
    props.latest();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const advance = () => {
      timer = undefined;
      const step = tickerStep(untracked(state), untracked(props.latest), Date.now());
      if (step.state.shown !== untracked(state).shown) state.set(step.state);
      // The newest step waits out the dwell, then wins: nothing queues.
      if (step.wait !== undefined) timer = setTimeout(advance, step.wait);
    };
    advance();
    return () => { if (timer !== undefined) clearTimeout(timer); };
  });
  effect(() => {
    if (state().shown === null) return;
    // NSH's own reduced-motion signal (`reduceMotion`): asked for less motion, the swap is a plain change.
    const spec = swapMotion(reduceMotion());
    if (spec) void motion.play(spec);
  });
  return (
    <If when={shown()}>
      {(call) => (
        <View class="h-5 min-w-0 flex-1 justify-center overflow-hidden">
          <View style={motion.style} class="flex-row items-center gap-1.5">
            <StateMark id={`run-latest-state:${props.id}`} state={() => callState(call(), true)} />
            <If when={tileIcon(call())}>{(icon) => <KindTile icon={icon()} />}</If>
            <Text testID={`run-latest:${props.id}`} class="min-w-0 flex-1 truncate text-xs text-helper">{callLabel(call())}</Text>
          </View>
        </View>
      )}
    </If>
  );
}

export function ToolRun(props: { item: () => WorkLogItem; store: Store }) {
  const s = props.store;
  const calls = () => props.item().calls ?? [];
  // Only a thought's frame is read from the live reasoning stream, so a run of plain calls is not woken by every chunk.
  const header = computed(() => {
    const list = calls();
    const hasRunning = list.some(call => call.status === "running");
    const waiting = Boolean(s.summary()?.waiting.length);
    const life = runLife(s, props.item().id, hasRunning);
    return runHeader(list, {
      live: !waiting && life.trailing,
      turn: !waiting && life.turn,
      waiting: waiting && life.turn,
      streaming: id => { const call = list.find(c => c.id === id); return !!s.reasoning().get(call ? lastThoughtId(call) : id)?.streaming; },
    });
  });
  // Open, opening by itself on a failure, and the held opening and shutting of the run (cards/runOpen.ts).
  const { open, byItself, toggle, close } = runOpening(s, () => props.item().id, calls);
  // The newest step while the run is live; a run with none (only a thought streams) has nothing to tick.
  const latest = computed(() => header().live ? calls().filter(call => !call.thought).at(-1)?.id ?? null : null);
  const details = disclosure(open, () => `${s.loadedId()}:${props.item().id}`);
  const marks = () => runMarks(header());
  const description = () => [header().sentence, marks(), header().succeeded ? "已完成" : ""].filter(Boolean).join("，");
  return (
    <View ref={details.ref} class="min-w-0 gap-1.5 overflow-hidden">
      <View
        role="button"
        testID={`worklog:${props.item().id}`}
        accessibilityLabel={description()}
        accessibilityState={{ expanded: open() }}
        onPress={() => void toggle()}
        class="min-h-6 max-w-full flex-row items-center gap-1.5 self-start"
      >
        <If when={header().succeeded} else={
          <If when={header().live} else={<DisclosureArrow open={open()} size={12} />}>
            <ThinkingDot />
          </If>
        }>
          <Icon name="check" size={13} color={ink.successFg} />
        </If>
        <If when={header().live} else={<Text testID={`run-sentence:${props.item().id}`} class="min-w-0 shrink text-sm text-description">{header().sentence}</Text>}>
          <Text testID={`run-sentence:${props.item().id}`} class="min-w-0 shrink text-sm tabular-nums text-body">{header().sentence}</Text>
        </If>
        <If when={header().failed > 0}><Text testID={`run-marks:${props.item().id}`} class="shrink-0 text-xs tabular-nums text-danger">{`· ${marks()}`}</Text></If>
        <If when={header().failed === 0 && (header().interrupted > 0 || (header().waiting > 0 && header().count > header().waiting))}>
          <Text testID={`run-marks:${props.item().id}`} class="shrink-0 text-xs tabular-nums text-description">{`· ${marks()}`}</Text>
        </If>
        <If when={header().succeeded || header().live}><DisclosureArrow open={open()} size={12} /></If>
        <If when={header().live && !open()}><Ticker id={props.item().id} calls={calls} latest={latest} /></If>
      </View>
      <If when={open() ? calls() : undefined}>
        {(rows) => (
          <View class="border-l border-hairline pl-2" style={platform.os === "macos" ? undefined : { opacity: details.opacity }}>
            <ToolCalls item={() => ({ kind: "tools", id: props.item().id, calls: rows() })} store={s} auto={byItself} onClose={close} />
          </View>
        )}
      </If>
    </View>
  );
}
