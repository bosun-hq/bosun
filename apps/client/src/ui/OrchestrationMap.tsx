// The 任务 view's 编排图: one orchestration drawn left to right (data/orchestration-map): the thread that dispatched, the tasks it
// sent out, and what those sent out in turn, with a details panel for the selected node. The tiles are the board's cards (the
// same words, dot and 需要你), and the details panel's actions are the board row's own (./TaskActions), through the same store
// commands, reviews and guards: nothing here is a shorter way to a decision than the list.
//
// Edges are drawn on one `Canvas` behind absolutely placed tiles of a fixed size: a smooth curve from the source's right middle
// to the target's left middle, solid for a dispatch and dashed for a dependency. Selecting a node lights its path (everything
// upstream and downstream) in the accent colour; on that path only, an edge whose target is running carries a soft pulse from
// source to target: a dash whose offset is an animated value, so it moves natively without redrawing. Nothing moves while
// nothing on the path runs, while the window is not the active one, or when the system asks for less motion.
import { Animated, announce, Canvas, computed, createAnimatedValue, effect, keymap, lifecycle, reduceMotion, Scroll, signal, Text, token, untracked, View } from "nsh";
import type { CanvasRenderingContext2D, Signal, ViewRef } from "nsh";
import { segmentGlide, segmentLabel } from "./segments";
import { asGroup } from "./a11y";
import { profileName, threadProfileChip } from "../data/native-profiles";
import {
  busy, defaultSelection, MAP_NODE_CAP, neighbours, orchestrationMap, pathOf, rootsOf,
  type LeadNode, type MapEdge, type MapInput, type MapNode, type OrchestrationMap, type TaskNode,
} from "../data/orchestration-map";
import { pastClockText } from "../data/reset-time";
import { ACTIVITY_TEXT } from "../data/sidebar-rows";
import type { TaskBoard, TaskDot } from "../data/task-board";
import { taskResultNote } from "../data/task-result-delivery";
import type { Store } from "../store";
import { Badge, Button, Dot, Icon, ink } from "./kit";
import { RuntimeLogo } from "./RuntimeLogo";
import type { LoadPhase } from "./loadState";
import { SkeletonRows } from "./loadState";
import { openTaskCard, TaskActions, taskRowId } from "./TaskActions";
import { Seg, SegGroup } from "./usage/UsageBar";

/** A tile: two lines of text and the state line at this client's type scale. Fixed, so the layout is exact. */
export const TILE_W = 220;
export const TILE_H = 84;
const COL_GAP = 64;
const ROW_GAP = 12;
const PAD = 24;
/** Below this width the details panel goes under the map, as the thread's details do in a narrow window. */
const NARROW = 760;

const DOT_CLASS: Readonly<Record<TaskDot, string>> = {
  attention: "bg-warning", progress: "bg-info-fg", ok: "bg-success", failed: "bg-danger", idle: "bg-description", ended: "bg-fill-strong",
};
const LEAD_DOT = { waiting: "bg-warning", running: "bg-success", new: "bg-series-codex" } as const;

const left = (node: Pick<MapNode, "col">) => PAD + node.col * (TILE_W + COL_GAP);
const top = (node: Pick<MapNode, "row">) => PAD + node.row * (TILE_H + ROW_GAP);

/** A node's test handle: the board row's (`t-pay:tsk_scan`), or `lead:t-pay`. */
export const nodeHandle = (node: MapNode) => node.kind === "task" ? taskRowId(node.card) : `lead:${node.threadId}`;

/** The state words of a node: the board's for a task, the sidebar's for the lead. */
const stateText = (node: MapNode) => node.kind === "task" ? node.card.label : node.activity ? ACTIVITY_TEXT[node.activity] : "";
const dotClass = (node: MapNode) => node.kind === "task" ? DOT_CLASS[node.card.dot] : node.activity ? LEAD_DOT[node.activity] : "bg-fill-strong";

export function OrchestrationMapView(props: {
  store: Store; now: () => number; board: () => TaskBoard; loading: () => LoadPhase; offline: () => boolean;
  canOrchestrate?: () => boolean; onOrchestrate?: () => void;
}) {
  const s = props.store;
  // The map reads the board's own signals: the summaries, the inbox, the machines, and the board's deadline recompute.
  const input = computed<MapInput>(() => {
    props.board();
    return { threads: s.threads(), incoming: s.incomingTasks?.entries() ?? [], machines: s.machines(), now: props.now() };
  });
  const glide = segmentGlide();
  const roots = computed(() => rootsOf(input()));
  const chosenRoot = signal<string | null>(null);
  const chosen = signal<string | null>(null);
  // 在编排图中查看: a root and a node asked for once.
  effect(() => {
    if (!s.taskMapFocus()) return;
    const focus = s.takeTaskMapFocus();
    if (focus) { chosenRoot.set(focus.root); chosen.set(focus.node); }
  });
  const rootId = computed(() => {
    const list = roots();
    const want = chosenRoot();
    return list.find((root) => root.threadId === want)?.threadId ?? list[0]?.threadId ?? null;
  });
  const graph = computed<OrchestrationMap | null>(() => {
    const root = rootId();
    return root ? orchestrationMap(input(), root) : null;
  });
  const selection = computed(() => {
    const g = graph();
    if (!g) return null;
    const want = chosen();
    return want && g.nodes.some((node) => node.id === want) ? want : defaultSelection(g, input());
  });
  const path = computed(() => {
    const g = graph(), id = selection();
    return g && id ? pathOf(g, id) : { nodes: new Set<string>(), edges: new Set<string>() };
  });
  const selectedNode = computed(() => graph()?.nodes.find((node) => node.id === selection()) ?? null);
  // A new selection is read out politely, once: not the first one, and not when the same node only changes its words.
  let announced: string | null | undefined;
  effect(() => {
    const id = selection();
    if (announced !== undefined && id !== announced) {
      const node = untracked(selectedNode);
      if (node) announce(`已选择：${[node.title, stateText(node)].filter(Boolean).join("，")}`);
    }
    announced = id;
  });

  const tiles = new Map<string, ViewRef>();
  const focusTile = (id: string | null) => { if (id) tiles.get(id)?.focus(); };
  const select = (id: string, focus = false) => {
    chosen.set(id);
    if (focus) queueMicrotask(() => focusTile(id));
  };
  const pickRoot = (id: string) => { chosenRoot.set(id); chosen.set(null); };

  const width = signal(1200);
  const narrow = () => width() < NARROW;
  const machines = () => {
    const g = graph();
    return g ? `${g.taskCount} 个任务 · ${g.machineCount} 台机器` : "";
  };

  return (
    <View testID="task-map-view" class="flex-1" onLayout={(e) => width.set(e.bounds.size.width)}>
      <View class="gap-3 px-6 pb-4 pt-10">
        <View class="flex-row items-center gap-3">
          <Text class="min-w-0 flex-1 text-2xl font-medium text-title">任务</Text>
          <If when={props.onOrchestrate}>
            <Button
              testID="task-map-orchestrate"
              label="编排任务"
              variant="primary"
              leading={<Icon name="plus" size={14} color={token("primary-foreground")} />}
              disabled={!props.canOrchestrate?.()}
              onPress={props.onOrchestrate}
            />
          </If>
          <TaskViewSwitch store={s} />
        </View>
        <If when={graph()}>
          {(g) => (
            <View testID="task-map-header" class="min-w-0 flex-row items-center gap-2">
              <Text class="min-w-0 shrink truncate text-sm font-medium text-title">{g().nodes[0]?.title ?? ""}</Text>
              <Text testID="task-map-counts" class="shrink-0 text-sm text-description" style={{ fontVariant: ["tabular-nums"] }}>{machines()}</Text>
              <If when={g().needsYou > 0}>
                <Badge testID="task-map-needs-you" text={`需要你 ${g().needsYou}`} tone="warning" />
              </If>
            </View>
          )}
        </If>
        <If when={props.offline()}>
          <Text testID="task-board-offline" class="text-sm text-description">已离线。显示的是上次同步的任务，重新连接后更新。</Text>
        </If>
        <If when={s.source.readOnly}>
          <Text testID="task-board-readonly" class="text-sm text-description">当前为只读，任务只能查看。</Text>
        </If>
        <If when={roots().length > 1}>
          <Scroll horizontal role="radiogroup" accessibilityLabel="编排" testID="task-map-roots" class="h-8 max-w-full shrink-0 self-start" contentClass={glide.railClass}>
            <View class={glide.thumbClass} style={glide.style()} />
            <Each of={roots()} key={(root) => root.threadId}>
              {(root) => {
                const binding = glide.item(() => root().threadId === rootId());
                return <View {...binding} role="radio" testID={`task-map-root:${root().threadId}`}
                  accessibilityLabel={[root().title, root().needsYou ? "需要你" : root().running ? "运行中" : ""].filter(Boolean).join("，")}
                  accessibilityState={{ checked: root().threadId === rootId(), selected: root().threadId === rootId() }}
                  onPress={() => pickRoot(root().threadId)}
                  class="h-7 shrink-0 flex-row items-center gap-1.5 rounded-[6px] px-2.5 focus-visible:ring-2 focus-visible:ring-ring">
                  <If when={root().needsYou || root().running}>
                    <Dot color={root().needsYou ? "bg-warning" : "bg-success"} size={6} />
                  </If>
                  <Text class={`text-[13px] ${segmentLabel(root().threadId === rootId())}`}>{root().title}</Text>
                </View>;
              }}
            </Each>
          </Scroll>
        </If>
        <If when={graph()?.truncated}>
          <Text testID="task-map-truncated" class="text-sm text-description">{`只显示前 ${MAP_NODE_CAP} 个节点`}</Text>
        </If>
      </View>
      <If when={props.loading() === "idle"} else={
        <View class="px-6"><SkeletonRows testID="task-board-loading" label="正在读取任务" slow={props.loading() === "slow"} slowText="仍在读取任务…" rows={4} /></View>
      }>
        <If when={graph()} else={
          <View testID="task-map-empty" class="items-center px-6 py-12">
            <Text class="max-w-[420px] text-center text-sm leading-[22px] text-description">还没有跨机器任务。派发后会显示在这里。</Text>
          </View>
        }>
          {(g) => (
            <View class="min-h-0 flex-1 border-t border-hairline" classList={{ "flex-row": !narrow() }}>
              <View class="min-h-0 min-w-0 flex-1">
                <MapCanvas store={s} graph={g} path={path} selection={selection} select={select} tiles={tiles} />
              </View>
              <View testID="task-map-details-pane" class="min-h-0 border-hairline bg-surface"
                classList={{ "w-[320px] border-l": !narrow(), "border-t": narrow() }} style={narrow() ? { height: "40%" } : undefined}>
                <Scroll class="min-h-0 flex-1" contentClass="gap-4 p-5">
                  <If when={selectedNode()}>
                    {(node) => <Details store={s} node={node} graph={g} now={props.now} select={select} focusTile={() => focusTile(selection())} />}
                  </If>
                </Scroll>
              </View>
            </View>
          )}
        </If>
      </If>
    </View>
  );
}

/** 列表 / 编排图: two ways to look at the same cards. The choice is kept for the window (`store.taskView`). */
export function TaskViewSwitch(props: { store: Store }) {
  const s = props.store;
  return (
    <View testID="task-view-switch" class="shrink-0">
      <SegGroup label="任务视图">
        <Seg testID="task-view-list" label="列表" on={s.taskView() === "list"} onPress={() => s.taskView.set("list")} />
        <Seg testID="task-view-map" label="编排图" on={s.taskView() === "map"} onPress={() => s.taskView.set("map")} />
      </SegGroup>
    </View>
  );
}

/** The map itself: the edge layer, then one labelled list of tiles per column. Scrolls both ways. */
function MapCanvas(props: {
  store: Store; graph: () => OrchestrationMap; path: () => { nodes: ReadonlySet<string>; edges: ReadonlySet<string> };
  selection: () => string | null; select: (id: string, focus?: boolean) => void; tiles: Map<string, ViewRef>;
}) {
  const g = props.graph;
  const contentW = () => PAD * 2 + g().columns * TILE_W + (g().columns - 1) * COL_GAP;
  const contentH = () => PAD * 2 + g().rows * TILE_H + (g().rows - 1) * ROW_GAP;
  const columns = computed(() => Array.from({ length: g().columns }, (_, col) => ({ col, nodes: g().nodes.filter((n) => n.col === col) })));
  const nodeById = computed(() => new Map(g().nodes.map((n) => [n.id, n])));

  // The pulse: one value from 0 to 1, looping only while a busy edge is on the lit path, the window is the active one and
  // motion is wanted. It never polls: the loop runs natively and stops when any of these changes.
  const phase = createAnimatedValue(0);
  const pulsing = computed(() => !reduceMotion() && lifecycle() === "active" &&
    g().edges.some((e) => busy(e) && props.path().edges.has(e.id)));
  effect(() => {
    if (!pulsing()) return;
    const loop = Animated.loop(Animated.timing(phase, { toValue: 1, duration: 1600, easing: "linear" }), { resetBeforeIteration: true });
    void loop.start();
    return () => { loop.stop(); phase.set(0); };
  });

  // ↑ ↓ ← → move the selection while a tile has the keyboard focus (never while typing in a field), and the focus goes with it.
  const focused = signal<string | null>(null);
  effect(() => {
    const id = focused();
    if (!id) return;
    const go = (dir: "up" | "down" | "left" | "right") => () => {
      const next = neighbours(g(), id)[dir];
      if (next) props.select(next, true);
    };
    return keymap.bind({ up: go("up"), down: go("down"), left: go("left"), right: go("right") }, { when: "notEditing", repeat: false });
  });

  const draw = (cx: CanvasRenderingContext2D) => {
    const lit = props.path().edges;
    const neutral = token("helper");
    const accent = token("ring");
    const moving = pulsing();
    for (const e of g().edges) {
      const from = nodeById().get(e.from), to = nodeById().get(e.to);
      if (!from || !to) continue;
      const curve = edgeCurve(from, to);
      cx.save();
      cx.lineWidth = lit.has(e.id) ? 2 : 1.25;
      cx.strokeStyle = lit.has(e.id) ? accent : neutral;
      cx.setLineDash(e.kind === "after" ? [5, 4] : []);
      stroke(cx, curve);
      cx.restore();
      if (moving && lit.has(e.id) && busy(e)) pulse(cx, curve, accent, phase);
    }
  };

  return (
    <Scroll testID="task-map-scroll" class="min-h-0 flex-1">
      <Scroll horizontal class="min-w-0">
        <View {...asGroup} testID="task-map" accessibilityLabel="编排图" style={{ width: contentW(), height: contentH() }}>
          <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" class="absolute left-0 top-0"
            style={{ width: contentW(), height: contentH(), pointerEvents: "none" }}>
            <Canvas testID="task-map-edges" style={{ width: contentW(), height: contentH() }} draw={draw} />
          </View>
          <Each of={columns()} key={(column) => String(column.col)}>
            {(column) => (
              <View role="list" accessibilityLabel={`第 ${column().col + 1} 列`} testID={`task-map-col:${column().col}`} class="absolute left-0 top-0"
                style={{ width: contentW(), height: contentH(), pointerEvents: "box-none" }}>
                <Each of={column().nodes} key={(node) => node.id}>
                  {(node) => <Tile store={props.store} node={node} graph={g} lit={() => props.path().nodes.has(node().id)}
                    selected={() => props.selection() === node().id} select={props.select} tiles={props.tiles} focused={focused} />}
                </Each>
              </View>
            )}
          </Each>
        </View>
      </Scroll>
    </Scroll>
  );
}

type Curve = { x1: number; y1: number; x2: number; y2: number; c: number };
const edgeCurve = (from: MapNode, to: MapNode): Curve => {
  const x1 = left(from) + TILE_W, y1 = top(from) + TILE_H / 2;
  const x2 = left(to), y2 = top(to) + TILE_H / 2;
  return { x1, y1, x2, y2, c: Math.max(24, (x2 - x1) / 2) };
};
const stroke = (cx: CanvasRenderingContext2D, k: Curve) => {
  cx.beginPath();
  cx.moveTo(k.x1, k.y1);
  cx.bezierCurveTo(k.x1 + k.c, k.y1, k.x2 - k.c, k.y2, k.x2, k.y2);
  cx.stroke();
};
/** One soft dash travelling along the curve: a dash pattern as long as the curve, its offset driven by the animated phase. */
const pulse = (cx: CanvasRenderingContext2D, k: Curve, color: string, phase: ReturnType<typeof createAnimatedValue>) => {
  const dash = 16;
  const length = Math.hypot(k.x2 - k.x1, k.y2 - k.y1) + 2 * k.c;
  cx.save();
  cx.globalAlpha = 0.55;
  cx.lineWidth = 4;
  cx.lineCap = "round";
  cx.strokeStyle = color;
  cx.setLineDash([dash, length + dash]);
  cx.lineDashOffset = Animated.multiply(phase, -(length + 2 * dash));
  stroke(cx, k);
  cx.restore();
};

function Tile(props: {
  store: Store; node: () => MapNode; graph: () => OrchestrationMap; lit: () => boolean; selected: () => boolean;
  select: (id: string, focus?: boolean) => void; tiles: Map<string, ViewRef>; focused: Signal<string | null>;
}) {
  const s = props.store;
  const node = props.node;
  const machine = () => s.machineLabel(node().machineId);
  const meta = () => [machine(), node().runtime].filter(Boolean).join(" · ");
  const task = () => node().kind === "task" ? node() as TaskNode : null;
  const attempt = () => (task()?.attempt ?? 0) > 1 ? `第 ${task()!.attempt} 次` : "";
  const offline = () => task()?.card.targetOffline ? `${machine()} 离线` : "";
  const label = () => [node().title, stateText(node()), node().needsYou ? "需要你" : "", meta(), attempt(), offline()].filter(Boolean).join("，");
  return (
    <View
      ref={(ref) => { if (ref) props.tiles.set(node().id, ref); else props.tiles.delete(node().id); }}
      role="button"
      testID={`task-map-node:${nodeHandle(node())}`}
      accessibilityLabel={label()}
      accessibilityState={{ selected: props.selected() }}
      focusable={props.selected()}
      onFocus={() => props.focused.set(node().id)}
      onBlur={() => { if (props.focused() === node().id) props.focused.set(null); }}
      onPress={() => props.select(node().id, true)}
      class="absolute gap-0.5 rounded-xl"
      classList={{
        "border border-hairline bg-surface px-3 py-2 hover:bg-fill-weak": !props.lit(),
        // The path takes the accent: its border and a soft tint. The selected tile's border is heavier.
        "border border-ring bg-info-bg px-3 py-2": props.lit() && !props.selected(),
        "border-2 border-ring bg-info-bg px-[11px] py-[7px]": props.selected(),
      }}
      style={{ left: left(node()), top: top(node()), width: TILE_W, height: TILE_H }}
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
    >
      <View class="min-w-0 flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 truncate text-sm font-medium text-title">{node().title}</Text>
        <If when={node().needsYou}>
          <Badge testID={`task-map-node-needs:${nodeHandle(node())}`} text="需要你" tone="warning" />
        </If>
      </View>
      <View class="min-w-0 flex-row items-center gap-1.5">
        <View testID={`task-map-node-machine:${nodeHandle(node())}`}
          class="max-w-[116px] shrink-0 flex-row items-center gap-1 rounded-full bg-fill px-1.5 py-[1px]">
          <Icon name={s.machine(node().machineId)?.os === "Linux" ? "server" : "monitor"} size={10} color={ink.subtitle} decorative />
          <Text class="min-w-0 shrink truncate text-[11px] font-medium text-subtitle">{machine()}</Text>
        </View>
        <If when={node().runtime}>
          <View class="min-w-0 flex-1 flex-row items-center gap-1">
            <RuntimeLogo runtime={node().runtime} size={11} />
            <Text class="min-w-0 shrink truncate text-[11px] text-description">{node().runtime}</Text>
          </View>
        </If>
      </View>
      <View testID={`task-map-node-state:${nodeHandle(node())}`} class="min-w-0 flex-row items-center gap-1.5">
        <Dot color={dotClass(node())} size={6} />
        <Text class="min-w-0 shrink truncate text-xs text-body">{[stateText(node()), attempt()].filter(Boolean).join(" · ")}</Text>
        <If when={offline()}>
          <Text testID={`task-map-node-offline:${nodeHandle(node())}`} class="shrink-0 text-xs text-description">{`· ${offline()}`}</Text>
        </If>
      </View>
    </View>
  );
}

/** The selected node in full: its title, state, where it runs, what it waits on and what waits on it, and its actions. */
function Details(props: {
  store: Store; node: () => MapNode; graph: () => OrchestrationMap; now: () => number;
  select: (id: string, focus?: boolean) => void; focusTile: () => void;
}) {
  const s = props.store;
  const node = props.node;
  const byId = computed(() => new Map(props.graph().nodes.map((n) => [n.id, n])));
  const task = () => node().kind === "task" ? node() as TaskNode : null;
  const lead = () => node().kind === "lead" ? node() as LeadNode : null;
  const machine = () => s.machineLabel(node().machineId);
  const where = () => {
    const t = task();
    const profile = t ? profileName(t.card.parent?.subtask.profile) : undefined;
    const thread = lead() ? s.threads().find((th) => th.id === lead()!.threadId) : undefined;
    const leadProfile = thread?.executionProfile ? threadProfileChip(thread.executionProfile)?.text : undefined;
    return [machine(), node().runtime, lead()?.model, profile ?? leadProfile].filter(Boolean).join(" · ");
  };
  const when = () => {
    const at = task()?.card.updatedAt;
    return at ? pastClockText(at, props.now()) : "";
  };
  const named = (ids: readonly string[]) => ids.map((id) => byId().get(id)).filter((n): n is MapNode => !!n);
  const dispatched = () => props.graph().edges.filter((e: MapEdge) => e.from === node().id && e.kind === "dispatch").map((e) => e.to);
  const openLead = () => { const l = lead(); if (l) void s.select(l.threadId); };
  const announcement = () => [node().title, stateText(node())].filter(Boolean).join("，");
  return (
    <View testID={`task-map-details:${nodeHandle(node())}`} class="gap-4">
      <View class="gap-1.5" accessibilityLabel={announcement()} accessible>
        <Text testID="task-map-details-title" class="text-base font-medium leading-[22px] text-title">{node().title}</Text>
        <View class="flex-row flex-wrap items-center gap-2">
          <Dot color={dotClass(node())} size={6} />
          <Text testID="task-map-details-state" class="text-sm text-body">{stateText(node()) || "空闲"}</Text>
          <If when={node().needsYou}><Badge text="需要你" tone="warning" /></If>
        </View>
        <Text testID="task-map-details-where" class="text-xs text-description">{where()}</Text>
        <If when={(task()?.attempt ?? 0) > 1}>
          <Text testID="task-map-details-attempt" class="text-xs text-description">{`第 ${task()!.attempt} 次尝试`}</Text>
        </If>
      </View>
      <If when={task()?.card.latest}>
        {(latest) => (
          <View class="gap-0.5">
            <Text testID="task-map-details-latest" class="text-[13px] text-subtitle">{latest()}</Text>
            <If when={when()}>{(text) => <Text class="text-xs text-description" style={{ fontVariant: ["tabular-nums"] }}>{`更新于 ${text()}`}</Text>}</If>
          </View>
        )}
      </If>
      <If when={taskResultNote(task()?.card.resultDelivery)}>
        {(note) => <Text testID="task-map-details-result" class="text-xs text-description">{note()}</Text>}
      </If>
      <If when={task()?.cycle}>
        <Text testID="task-map-details-cycle" class="text-xs text-warning-fg">依赖成环，按派发画出。</Text>
      </If>
      <If when={task()}>
        {(t) => <>
          <NodeList testID="task-map-after" title="依赖" nodes={named([...t().after, ...t().undrawn])} extra={t().unresolved} select={props.select} />
          <NodeList testID="task-map-before" title="之后" nodes={named(t().before)} select={props.select} />
          <NodeList testID="task-map-from" title="派发自" nodes={named([t().dispatcher])} select={props.select} />
        </>}
      </If>
      <If when={lead()}>
        <NodeList testID="task-map-dispatched" title="派出" nodes={named(dispatched())} select={props.select} />
      </If>
      <View testID="task-map-actions" class="gap-2">
        <View class="flex-row flex-wrap items-center gap-2">
          <If when={lead()}>
            <Button testID="task-map-open-lead" label="打开会话" variant="secondary" compact onPress={openLead} />
          </If>
          <If when={task()?.card.parent}>
            <Button testID="task-map-open" label="打开会话" variant="secondary" compact onPress={() => { const t = task(); if (t) openTaskCard(s, t.card); }} />
          </If>
        </View>
        <If when={task()}>
          {(t) => (
            <Each of={[t().card.key]} key={(key) => key}>
              {() => <TaskActions card={() => task()?.card ?? t().card} store={s} now={props.now}
                open={() => { const c = task()?.card; if (c) openTaskCard(s, c); }} after={props.focusTile} />}
            </Each>
          )}
        </If>
      </View>
    </View>
  );
}

function NodeList(props: { testID: string; title: string; nodes: readonly MapNode[]; extra?: readonly string[]; select: (id: string, focus?: boolean) => void }) {
  return (
    <If when={props.nodes.length > 0 || (props.extra?.length ?? 0) > 0}>
      <View testID={props.testID} class="gap-1">
        <Text class="text-xs font-medium text-subtitle">{props.title}</Text>
        <Each of={props.nodes} key={(n) => n.id}>
          {(n) => (
            <View role="button" testID={`${props.testID}:${nodeHandle(n())}`} accessibilityLabel={`${props.title}：${n().title}`}
              onPress={() => props.select(n().id, true)}
              class="-mx-1.5 min-h-7 flex-row items-center gap-2 rounded-lg px-1.5 hover:bg-fill-weak active:bg-fill">
              <Dot color={dotClass(n())} size={6} />
              <Text class="min-w-0 flex-1 truncate text-[13px] text-body">{n().title}</Text>
              <Text class="shrink-0 text-xs text-description">{stateText(n())}</Text>
            </View>
          )}
        </Each>
        <Each of={props.extra ?? []} key={(t) => t}>
          {(t) => <Text class="text-[13px] text-description">{`${t()}（不在此编排中）`}</Text>}
        </Each>
      </View>
    </If>
  );
}
