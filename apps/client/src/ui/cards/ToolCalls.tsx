// 工具调用 (tool_call / command): one line each, failed ones open by themselves, running ones spin; arguments are
// summarized as readable text, never shown as raw JSON. A line is the verb and its target (the file's base name, the
// full path in the accessibility label and tooltip), the command's exit code when it is not zero, the duration the record
// carries and a chevron; its result is paired into the same row. The runtime's reasoning in a run is a row of the same
// kind (思考过程), its text read from the live frames while they arrive. A row opens to a monospaced output preview.
// Long output expands into the enclosing timeline. A command also offers 查看终端输出. A command and a browser
// or computer-use step have a neutral glyph tile (a terminal, a globe, a monitor: no app's own art) before the line; a step's
// line is its one-line title (data/tool-steps.ts) and its detail starts with its arguments as readable rows. A list of more
// than eight rows sits in a scroll area of its own with faded edges where there is more, and follows its end while the run
// goes on, unless the reader scrolled away from it.
import { computed, effect, platform, Scroll, type ScrollEvent, type ScrollRef, signal, Text, token, untracked, View, type ViewRef } from "nsh";
import { asGroup } from "../a11y";
import { ApprovalReceipt } from "./ApprovalReceipt";
import {
  followTail, holdTail, lineLabel, lineText, pinsLabel, pinsText, reveal, revealPins, revealStep, showAll, windowLabel, windowOf, type WindowLine, type WindowState, type WindowStep,
  WINDOW_CARD,
} from "../../data/run-window";
import { edgesOf, fadeGradient, listScrolls, nextFollowing, PIN_MS, START_EDGES, STEP_AREA_HEIGHT, STEP_FADE } from "../../data/step-scroll";
import { lastThoughtId, opens, thoughtPartsRow } from "../../data/thought-row";
import { callState, type CallState } from "../../data/tool-run";
import type { ThoughtPart, ToolCall, ToolCallsItem } from "../../data/types";
import type { Store } from "../../store";
import { measured } from "../measure";
import { pathInProject } from "../links";
import { Button, Icon, type IconName, ink } from "../kit";
import { TimelineAttachmentThumbnails } from "../media/ResourceImages";
import { disclosure, DisclosureArrow, foldLayout, stepArrivals } from "./CardMotion";
import { CopyToolText, readGroups, ToolCallGroup } from "./ToolCallGroup";
import { runLife } from "./runLive";

const OUTPUT_HEAD = 1_200;
const OUTPUT_HEAD_LINES = 10;

/** Bound the preview by both characters and lines, keeping surrogate pairs together. */
function outputHead(text: string): string {
  const lines = text.slice(0, OUTPUT_HEAD).split("\n", OUTPUT_HEAD_LINES + 1);
  if (text.length <= OUTPUT_HEAD && lines.length <= OUTPUT_HEAD_LINES) return text;
  const head = lines.slice(0, OUTPUT_HEAD_LINES).join("\n");
  const end = /[\uD800-\uDBFF]$/.test(head) ? head.length - 1 : head.length;
  return `${head.slice(0, end)}\n…`;
}

const stateWords: Record<CallState, string> = { running: "进行中", ok: "已完成", failed: "失败", interrupted: "已中断", unknown: "未完成" };

export function StateMark(props: { id: string; state: () => CallState }) {
  return (
    <View testID={`${props.id}:${props.state()}`} class="w-3.5 items-center justify-center">
      <If when={props.state() === "ok"}>
        <Icon name="check" size={14} color={ink.successFg} />
      </If>
      <If when={props.state() === "failed"}>
        <Icon name="x" size={14} color={ink.danger} />
      </If>
      <If when={props.state() === "running"}>
        <View class="animate-spin motion-reduce:animate-none">
          <Icon name="spinner" size={14} color={ink.infoFg} />
        </View>
      </If>
      <If when={props.state() === "interrupted"}>
        <Icon name="stopCircle" size={14} color={ink.description} />
      </If>
      {/* The record never settled and the turn is over: neither a spinner nor a check. */}
      <If when={props.state() === "unknown"}>
        <View class="h-1.5 w-1.5 rounded-full border border-helper" />
      </If>
    </View>
  );
}

/** Keep output in the run's scroll surface. A nested native scroll view can mount a blank preview when a call reopens. */
function Output(props: { store: Store; item: string; call: ToolCall; text: string; failed: boolean }) {
  const s = props.store;
  const key = `${props.call.id}:full`;
  const all = () => s.card<boolean>(props.item, key, false);
  const head = computed(() => outputHead(props.text));
  const clipped = () => head() !== props.text;
  return (
    <>
      <View class="flex-row items-center justify-between">
        <Text class="text-xs text-description">输出</Text>
        <View class="flex-row items-center gap-1">
          <If when={clipped() && all()}>
            <Button compact testID={`output-less:${props.item}:${props.call.id}`} label="收起输出"
              onPress={() => s.setCard(props.item, { [key]: false })} />
          </If>
          <CopyToolText id={`copy-output:${props.item}:${props.call.id}`} label="复制输出" text={props.text} />
        </View>
      </View>
      <View {...asGroup} testID={`call-output-box:${props.item}:${props.call.id}`} accessibilityLabel={`${props.call.code ?? props.call.summary} 的输出`}
        class="min-w-0 rounded-lg bg-fill-weak px-2.5 py-2" selectable={all() || !clipped()}>
        <Text class="font-mono text-xs leading-[18px]" classList={{ "text-danger": props.failed, "text-subtitle": !props.failed }}>
          {all() ? props.text : head()}
        </Text>
      </View>
      <If when={clipped() && !all()}>
        <View class="self-start">
          <Button compact testID={`output-all:${props.item}:${props.call.id}`} label="显示全部输出"
            onPress={() => s.setCard(props.item, { [key]: true })} />
        </View>
      </If>
      <If when={props.call.outputTruncated && (all() || !clipped())}>
        <Text testID={`output-cut:${props.item}:${props.call.id}`} class="text-xs text-description">输出在记录中已截断</Text>
      </If>
    </>
  );
}


/** The glyph of a row that has one: a command's terminal, a step's browser or computer. Neutral drawings of the app's kind,
 * never an app's own icon. */
export function tileIcon(call: Pick<ToolCall, "kind" | "app" | "thought">): IconName | undefined {
  if (call.thought) return undefined;
  if (call.kind === "shell") return "terminalPrompt";
  if (call.kind === "step") return call.app === "browser" ? "globe" : "monitor";
  return undefined;
}

export function KindTile(props: { icon: IconName; testID?: string }) {
  return (
    <View testID={props.testID} class="h-[18px] w-[18px] shrink-0 items-center justify-center rounded-md bg-fill">
      <Icon name={props.icon} size={12} color={ink.description} />
    </View>
  );
}

/** A step's arguments as readable rows (mono values, long ones scrolling in a box of at most 10rem), never raw JSON. */
function Args(props: { id: string; rows: [string, string][] }) {
  return (
    <Scroll testID={props.id} class="rounded-lg bg-fill-weak" style={{ maxHeight: 160 }}>
      <View selectable class="gap-0.5 px-2.5 py-2">
        <Each of={props.rows} key={(row) => row[0]}>
          {(row) => (
            <Text class="text-xs leading-[18px]">
              <Text class="text-description">{`${row()[0]}  `}</Text>
              <Text class="font-mono text-subtitle">{row()[1]}</Text>
            </Text>
          )}
        </Each>
      </View>
    </Scroll>
  );
}

/**
 * The rows of a run (or of one call). A run of more than 12 steps mounts its newest 8 and its failed and running steps only
 * (data/run-window.ts): the steps between are a `前面 N 步` / `中间 N 步` line that shows 50 more a press. The window's state
 * is the store's card state of the run (`shown`, `from`, `all`), so it survives the row being recycled.
 * `auto`: the run opened by itself because a step failed (and the reader has not chosen yet): it shows only the failures until
 * 查看全部. `onClose`: a 收起 line closes the run from its end (a single call has none).
 */
export function ToolCalls(props: { item: () => ToolCallsItem; store: Store; auto?: () => boolean; onClose?: () => void }) {
  const s = props.store;
  // A thought row may be several consecutive thoughts (data/work-groups.ts `thoughtParts`): it streams while the last part does.
  const frame = (c: ToolCall) => c.thought ? s.reasoning().get(lastThoughtId(c)) : undefined;
  const parts = (c: ToolCall): ThoughtPart[] =>
    c.thoughtParts ?? [{ id: c.id, ...(c.output !== undefined && { text: c.output }), ...(c.thoughtMs !== undefined && { ms: c.thoughtMs }) }];
  const live = () => !s.summary()?.waiting.length && runLife(s, props.item().id, props.item().calls.some(c => c.status === "running")).turn;
  const state = (c: ToolCall): CallState => callState(c, live(), !!frame(c)?.streaming);
  // A thought is `思考了 12 秒` (`思考中` while it streams); one with no text has nothing to open (plain text), and one with
  // neither text nor a duration is no row (data/thought-row.ts).
  const thoughtOf = (c: ToolCall) => c.thought ? thoughtPartsRow(parts(c), id => s.reasoning().get(id)) : undefined;
  const canOpen = (c: ToolCall) => { const row = thoughtOf(c); return !row || opens(row); };
  const rows = computed(() => props.item().calls.filter(c => thoughtOf(c)?.mode !== "none"));
  const summary = (c: ToolCall) => { const row = thoughtOf(c); return row ? (row.mode === "none" ? "" : row.label) : c.summary; };
  const body = (c: ToolCall) => {
    if (!c.thought) return c.output || undefined;
    const row = thoughtOf(c);
    return row && opens(row) ? row.text : undefined;
  };
  const open = (c: ToolCall) => canOpen(c) && s.card<boolean>(props.item().id, c.id, c.status === "failed");
  const exit = (c: ToolCall) => c.exitCode !== undefined && c.exitCode !== 0 ? c.exitCode : undefined;
  // The line as text (for assistive technology, where nothing is cut off): what the runtime said the step does, a step's title,
  // else the verb and target.
  const line = (c: ToolCall) => (c.description ? `${c.description}${c.code ? `，命令 ${c.code}` : ""}` : undefined) ?? c.title ?? (c.verb ? `${c.verb} ${c.target ?? ""}`.trim() : `${summary(c)}${c.code ?? ""}${c.after ?? ""}`);
  const label = (c: ToolCall) => [
    line(c), c.path ? `路径 ${c.path}` : "", stateWords[state(c)], exit(c) !== undefined ? `退出码 ${exit(c)}` : "", c.duration,
  ].filter(Boolean).join("，");
  // The window: which of the rows are mounted. A short run has them all.
  const runId = () => props.item().id;
  const steps = computed((): WindowStep[] => rows().map(c => ({ id: c.id, failed: c.status === "failed", running: c.status === "running" && live() })));
  const windowState = (): WindowState => ({
    shown: s.card<readonly string[] | undefined>(runId(), WINDOW_CARD.shown, undefined),
    from: s.card<string | undefined>(runId(), WINDOW_CARD.from, undefined),
    all: s.card<boolean>(runId(), WINDOW_CARD.all, false),
    pins: s.card<number | undefined>(runId(), WINDOW_CARD.pins, undefined),
  });
  const auto = () => !!props.auto?.();
  const view = computed(() => windowOf(steps(), windowState(), auto()));
  const shownRows = computed(() => {
    const byId = new Map(rows().map(c => [c.id, c]));
    return view().ids.flatMap(id => byId.get(id) ?? []);
  });
  const lineBefore = computed(() => new Map(view().lines.map(line => [line.before, line])));
  const patch = (next: WindowState) => s.setCard(runId(), { [WINDOW_CARD.shown]: next.shown, [WINDOW_CARD.from]: next.from, [WINDOW_CARD.all]: next.all, [WINDOW_CARD.pins]: next.pins });
  // Rows without a glyph keep the column when another row has one, so the lines stay aligned.
  const tiled = () => shownRows().some(c => tileIcon(c));
  const nodes = new Map<string, ViewRef>();
  const place = (id: string) => (ref: ViewRef | null | undefined) => { if (ref) nodes.set(id, ref); else nodes.delete(id); };

  // A search hit or a jump to a step that is not shown extends the window to hold exactly that step and brings it into view.
  // Once per jump, remembered in the store with the run's window: the highlight fading out while the hit stays marked, or the run
  // being mounted again (scrolled out and in, shut and reopened) while a search is active, must not centre the list again.
  effect(() => {
    const target = s.highlight() ?? s.match()?.itemId;
    const done = () => s.card<string | undefined>(runId(), WINDOW_CARD.jump, undefined);
    if (!target) {
      if (untracked(done)) s.setCard(runId(), { [WINDOW_CARD.jump]: undefined });
      return;
    }
    if (untracked(done) === target) return;
    const here = untracked(steps);
    if (!here.some(step => step.id === target)) return;
    s.setCard(runId(), { [WINDOW_CARD.jump]: target });
    const state = untracked(windowState);
    const next = revealStep(here, state, target, untracked(auto));
    if (next !== state) patch(next);
    const frameId = requestAnimationFrame(() => nodes.get(target)?.reveal({ vertical: "center", animated: false }));
    return () => cancelAnimationFrame(frameId);
  });

  const marked = (id: string) => s.highlight() === id || s.match()?.itemId === id;
  const groups = computed(() => readGroups(shownRows(), id => lineBefore().has(id),
    !!props.onClose && shownRows().length === rows().length));
  const groupKey = (id: string) => `read-group:${id}`;
  // Revealing older steps moves a group's first visible id. Retain the
  // reader's choice on the members, without joining across a hidden gap.
  const expanded = computed(() => {
    const result = new Set<string>();
    for (const group of new Set(groups().values())) {
      const saved = group.calls.map(call => s.card<boolean | undefined>(runId(), groupKey(call.id), undefined))
        .find(choice => choice !== undefined);
      if (group.calls.some(call => marked(call.id)) || (saved ?? group.calls.some(open))) result.add(group.id);
    }
    return result;
  });
  const groupOpen = (id: string) => {
    const group = groups().get(id);
    return !group || expanded().has(group.id);
  };
  let listPanel: ViewRef | undefined;
  const toggleGroup = (id: string) => {
    const group = groups().get(id);
    if (!group) return;
    foldLayout(listPanel);
    const next = !groupOpen(id);
    s.setCard(runId(), Object.fromEntries(group.calls.map(call => [groupKey(call.id), next])));
  };
  const visible = computed(() => shownRows().filter(c => groups().get(c.id)?.id === c.id || groupOpen(c.id)));
  const arrivalFor = stepArrivals(() => `${s.loadedId()}:${runId()}`, rows);
  // Desktop workspace-panel is a surface. NavPage uses the window background.
  const backdrop = () => token(platform.desktop ? "surface" : "background");
  // A long list scrolls in an area of its own. Its edges fade where there is more behind them, and the end is followed while
  // the run goes on unless the reader scrolled away from it.
  const scrolls = computed(() => listScrolls(visible().length));
  const edges = signal(START_EDGES);
  let area: ScrollRef | undefined;
  let following = true;
  // A list mounted afresh starts at its end, following it: a block held by an earlier mount (the reader was away from the end
  // when the run was shut or scrolled out) is let go, so a run that grew meanwhile does not mount all of it again.
  effect(() => untracked(() => {
    const state = windowState();
    const fresh = followTail(state);
    if (fresh !== state) patch(fresh);
  }));
  let lastY = 0;
  let pinnedUntil = 0;
  const onScroll = (e: ScrollEvent) => {
    const next = edgesOf(e.offset.y, e.size.height, e.contentSize.height);
    // Only the reader's scrolling decides whether the end is followed (data/step-scroll.ts `nextFollowing`).
    const was = following;
    following = nextFollowing(following, { moved: e.offset.y !== lastY, edges: next, pinned: Date.now() < pinnedUntil });
    lastY = e.offset.y;
    if (next.top !== edges().top || next.bottom !== edges().bottom) edges.set(next);
    // Away from the end, a step that arrives is added below the rows being read (the newest block grows); at the end it slides.
    if (following !== was) {
      const state = untracked(windowState);
      const held = following ? followTail(state) : holdTail(untracked(steps), state);
      if (held !== state) patch(held);
    }
  };
  // Scroll only a long list. Open details are stored by call id across the threshold.
  effect(() => { if (scrolls()) edges.set(START_EDGES); });
  let seen = 0;
  effect(() => {
    const count = rows().length;
    const grew = count > seen;
    const first = seen === 0;
    seen = count;
    if (!scrolls() || !live() || !(grew || first) || !following) return;
    const frameId = requestAnimationFrame(() => {
      pinnedUntil = Date.now() + PIN_MS;
      area?.scrollToEnd({ animated: false });
    });
    return () => cancelAnimationFrame(frameId);
  });

  // A press on a line: the next 50 hidden steps are shown. The reader is now reading older steps, not following the end, so the
  // newest block stops sliding (a step that arrives is added below) and the list is not carried to the end.
  const more = (key: string) => {
    const here = untracked(steps);
    following = false;
    patch(holdTail(here, reveal(here, untracked(windowState), key, untracked(auto))));
  };
  // A press on the pins line: 50 more failed and running steps are pinned; the reader is not at the end either.
  const morePins = () => {
    const here = untracked(steps);
    following = false;
    patch(holdTail(here, revealPins(untracked(windowState))));
  };
  const list = () => (
    <Each of={visible()} key={(c) => c.id}>
      {(c) => {
        const measure = measured(`call-row:${props.item().id}:${c().id}`);
        const here = place(c().id);
        const group = () => groups().get(c().id);
        const details = disclosure(() => open(c()), () => `${s.loadedId()}:${runId()}:${c().id}`);
        const arrival = live() ? arrivalFor(c().id) : undefined;
        return (
        <>
          <If when={lineBefore().get(c().id)}>
            {(gap) => <GapLine line={gap()} id={runId()} onPress={() => more(gap().key)} />}
          </If>
          <If when={group()?.id === c().id ? group() : undefined}>
            {head => <ToolCallGroup run={runId()} group={head()} open={groupOpen(c().id)} onPress={() => toggleGroup(c().id)} />}
          </If>
          <If when={groupOpen(c().id)}>
          <View ref={details.ref} style={arrival} class="min-w-0 overflow-hidden">
          <View class="min-h-[30px] flex-row items-center gap-1">
            <View
              role={canOpen(c()) ? "button" : undefined}
              accessible
              ref={(node) => { here(node); measure(node); }}
              testID={`call:${props.item().id}:${c().id}`}
              accessibilityLabel={label(c())}
              accessibilityState={canOpen(c()) ? { expanded: open(c()) } : undefined}
              tooltip={c().path}
              onPress={canOpen(c()) ? () => s.setCard(props.item().id, { [c().id]: !open(c()) }) : undefined}
              class="min-h-[30px] min-w-0 flex-1 flex-row items-center gap-2 rounded-lg px-2.5"
              classList={{
                "active:bg-fill-weak": canOpen(c()), "bg-fill-weak": open(c()) && !c().thought && !marked(c().id), "opacity-60": state(c()) === "running",
                "bg-info-bg": marked(c().id),
              }}
            >
              <StateMark id={`call-state:${props.item().id}:${c().id}`} state={() => state(c())} />
              <If when={tiled()}>
                <If when={tileIcon(c())} else={<View class="h-[18px] w-[18px] shrink-0" />}>
                  {(icon) => <KindTile icon={icon()} testID={`call-tile:${props.item().id}:${c().id}:${c().kind === "step" ? c().app : c().kind}`} />}
                </If>
              </If>
              <Text class="min-w-0 flex-1 truncate text-[13px] text-subtitle">
                <If when={c().description} else={
                  <If when={c().title} else={
                    <If when={c().verb && !c().thought} else={<>{summary(c())}<If when={c().code}>{(code) => <Text class="font-mono text-xs">{code()}</Text>}</If>{c().after ?? ""}</>}>
                      <Text class="text-description">{`${c().verb} `}</Text>
                      {c().target ?? ""}
                      {c().after ?? ""}
                    </If>
                  }>
                    {(title) => <>{title()}</>}
                  </If>
                }>
                  {(description) => <>{description()}</>}
                </If>
              </Text>
              <If when={c().noMatches}><Text class="text-xs text-description">无匹配</Text></If>
              <If when={!c().noMatches && exit(c())}>{(code) => <Text class="text-xs tabular-nums text-danger">{`退出码 ${code()}`}</Text>}</If>
              <If when={state(c()) === "interrupted"}><Text class="text-xs text-description">已中断</Text></If>
              <If when={state(c()) === "unknown"}><Text class="text-xs text-description">未完成</Text></If>
              <Text class="text-xs tabular-nums text-description">{c().duration}</Text>
              <If when={canOpen(c())}><DisclosureArrow open={open(c())} /></If>
            </View>
            <If when={c().path && s.canBrowseFiles() ? pathInProject(c().path!, s.summary()?.location.path ?? "") : undefined}>
              {(rel) => (
                <View
                  role="button"
                  testID={`call-open-file:${props.item().id}:${c().id}`}
                  accessibilityLabel={`查看文件 ${rel()}`}
                  tooltip={`查看文件 ${rel()}`}
                  onPress={() => {
                    s.openFiles(rel());
                  }}
                  class="h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-fill active:bg-fill-medium"
                >
                  <Icon name="file" size={12} color={ink.description} />
                </View>
              )}
            </If>
          </View>
          <If when={c().attachments?.length ? c().attachments : undefined}>
            {(attached) => (
              <View testID={`call-attachments:${props.item().id}:${c().id}`} class="mb-1.5 ml-[34px] mr-2.5">
                <TimelineAttachmentThumbnails itemId={() => c().id} attachments={attached} store={s} />
              </View>
            )}
          </If>
          <If when={open(c()) ? (c().thought ? body(c()) : (body(c()) ?? (state(c()) === "running" ? "运行中…" : state(c()) === "unknown" ? "没有记录到结果" : "没有输出"))) : undefined}>
            {(out) => (
              <View style={{ opacity: details.opacity }} testID={`call-output:${props.item().id}:${c().id}`} class="mb-1.5 ml-[34px] mr-2.5 gap-1.5">
                <If when={c().kind === "shell" || c().description ? c().code : undefined}>
                  {command => (
                    <View class="min-w-0 flex-row items-center gap-2">
                      <View selectable class="min-w-0 flex-1">
                        <Text testID={`call-command:${props.item().id}:${c().id}`} class="truncate font-mono text-xs text-description">{command()}</Text>
                      </View>
                      <CopyToolText id={`copy-command:${props.item().id}:${c().id}`} label="复制命令" text={command()} />
                    </View>
                  )}
                </If>
                <If when={c().receipt}>{receipt => <ApprovalReceipt item={receipt} store={s} compact inCall />}</If>
                <If when={c().args}>{(args) => <Args id={`call-args:${props.item().id}:${c().id}`} rows={args()} />}</If>
                <If when={c().thought} else={
                  <If when={body(c())} else={<Text class="rounded-lg bg-fill-weak px-2.5 py-2 text-xs text-description">{out()}</Text>}>
                    {(text) => <Output store={s} item={props.item().id} call={c()} text={text()} failed={state(c()) === "failed"} />}
                  </If>
                }>
                  <View testID={`reasoning:${c().id}`} class="border-l-2 border-hairline pl-3">
                    <Text class="select-text text-[13px] leading-5 text-description">{out()}</Text>
                  </View>
                </If>
                <If when={c().terminalOutput && s.canOpenTerminal(c().id)}>
                  <View class="self-start">
                    <Button compact testID={`terminal-output:${c().id}`} label="查看终端输出"
                      onPress={() => void s.openTimelineReference(c().id, "terminal")} />
                  </View>
                </If>
              </View>
            )}
          </If>
          </View>
          </If>
        </>
        );
      }}
    </Each>
  );

  return (
    <View ref={node => { listPanel = node ?? undefined; }} testID={`tools:${props.item().id}`} class="min-w-0 overflow-hidden">
      {/* A run that opened by itself on a failure shows only its failures; this shows the rest (the usual window). */}
      <If when={view().mode === "failures"}>
        <View
          role="button" accessible testID={`run-all:${props.item().id}`} accessibilityLabel={`查看全部 ${view().total} 步`}
          onPress={() => patch(showAll(untracked(windowState)))}
          hitSlop={{ top: 7, bottom: 7 }} class="min-h-[30px] flex-row items-center gap-2 rounded-lg px-2.5 active:bg-fill-weak"
        >
          <View class="w-3.5 items-center"><Icon name="chevronDown" size={14} color={ink.description} /></View>
          <Text class="text-[13px] text-description">{`查看全部 ${view().total} 步`}</Text>
        </View>
      </If>
      {/* More failed and running steps than the window pins (50): this shows 50 more a press. */}
      <If when={view().pinsHidden > 0}>
        <View
          role="button" accessible testID={`run-pins:${props.item().id}`} accessibilityLabel={pinsLabel(view())} onPress={morePins}
          hitSlop={{ top: 7, bottom: 7 }} class="min-h-[30px] flex-row items-center gap-2 rounded-lg px-2.5 active:bg-fill-weak"
        >
          <View class="w-3.5 items-center"><Icon name="chevronDown" size={14} color={ink.description} /></View>
          <Text class="text-[13px] text-description">{pinsText(view())}</Text>
        </View>
      </If>
      <View class="relative" ref={measured(`tools-area:${props.item().id}`)}>
        {/* Short histories belong to the timeline. A disabled nested native scroller
            can leave a blank viewport between the disclosure and its close button. */}
        <If when={listScrolls(rows().length)} else={
          <View testID={`tools-inline:${props.item().id}`} class="min-w-0 gap-0.5"
            accessibilityLabel={view().mode !== "all" ? windowLabel(view()) : undefined}>
            {list()}
          </View>
        }>
          <Scroll
            {...asGroup}
            testID={`tools-scroll:${props.item().id}`}
            accessibilityLabel={scrolls() || view().mode !== "all" ? windowLabel(view()) : undefined}
            ref={(node) => { area = node; }}
            onScroll={onScroll}
            scrollEventThrottle={50}
            scrollbar={scrolls()}
            scrollable={scrolls()}
            contentClass="gap-0.5"
            style={{ maxHeight: scrolls() ? STEP_AREA_HEIGHT : undefined }}
          >
            {list()}
          </Scroll>
        </If>
        {/* The edges that have more behind them fade into the card; touches go through the strips. */}
        <If when={scrolls() && edges().top}>
          <View testID={`fade-top:${props.item().id}`} ref={measured(`fade-top:${props.item().id}`)} class="pointer-events-none absolute left-0 right-0 top-0"
            style={{ height: STEP_FADE, pointerEvents: "none", backgroundImage: fadeGradient("top", backdrop()) }} />
        </If>
        <If when={scrolls() && edges().bottom}>
          <View testID={`fade-bottom:${props.item().id}`} ref={measured(`fade-bottom:${props.item().id}`)} class="pointer-events-none absolute bottom-0 left-0 right-0"
            style={{ height: STEP_FADE, pointerEvents: "none", backgroundImage: fadeGradient("bottom", backdrop()) }} />
        </If>
      </View>
      {/* The end of an opened run: the list is a box of at most eight rows, so this is never far from the header. */}
      <If when={props.onClose}>
        {(close) => (
          <View
            role="button" accessible testID={`run-close:${props.item().id}`} accessibilityLabel="收起" onPress={close()}
            hitSlop={{ top: 7, bottom: 7 }} class="min-h-[30px] flex-row items-center rounded-lg px-2.5 active:bg-fill-weak"
          >
            <Text class="ml-[22px] text-[13px] text-description">收起</Text>
          </View>
        )}
      </If>
    </View>
  );
}

/** The steps hidden between two shown rows (or before the first) as one line; a press shows the next 50 of them. */
function GapLine(props: { line: WindowLine; id: string; onPress: () => void }) {
  return (
    <View
      role="button" accessible testID={`run-gap:${props.id}:${props.line.key}`} accessibilityLabel={lineLabel(props.line)} onPress={props.onPress}
      hitSlop={{ top: 7, bottom: 7 }} class="min-h-[30px] flex-row items-center gap-2 rounded-lg px-2.5 active:bg-fill-weak"
    >
      <View class="w-3.5 items-center"><Icon name="chevronDown" size={14} color={ink.description} /></View>
      <Text class="text-[13px] text-description">{lineText(props.line)}</Text>
    </View>
  );
}
