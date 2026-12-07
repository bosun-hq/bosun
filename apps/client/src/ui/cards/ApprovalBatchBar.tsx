// 全部批准 (Desktop-Interactions · 审批): two or more approvals of the exact same scope wait in the open thread (or
// in the subtask tab beside it), so one quiet row above the composer offers to approve them together:
// "3 个相同命令「git status」等你批准 · 查看 · 全部批准". 全部批准 only opens a confirmation that lists every request
// (what it does, its request id and bind); 确认批准 N 项 signs exactly that snapshot, and anything that arrives
// later has a row of its own. A batch is "批准一次" for each request, never one blanket signature: each decision
// is its own signed `approve` with its own bind and the expected binding that was shown (the contract has no
// batch command). It counts a request as done only when its record shows `approve_once` for that request; the
// first request that is not done stops the rest and is named. ⇧⌘⏎ opens the confirmation of the batch whose
// row has the keyboard focus, and never signs. Rules for what takes part: src/data/approval-batch.ts.
// The thread shows several waiting requests as one open card and a row each (approvalQueue.ts); 查看 opens the
// request's card there. The two never share a decision: a row decides nothing, and this bar signs per request.
import { cleanup, computed, effect, platform, Scroll, signal, Text, untracked, View, type ViewRef } from "nsh";
import {
  approvalSummary, type BatchEntry, type BatchGroup, batchGroups, batchKey, batchOutcome, type BatchOutcome, batchSnapshot,
  failureReason, foldCommand, samePin, shortId,
} from "../../data/approval-batch";
import { formatNetworkEndpoint } from "../../data/network-approval";
import type { ThreadId } from "../../data/types";
import type { Store } from "../../store";
import { DiffBlock } from "../Code";
import { CodeLine } from "../kit";
import { decisionGuard, type PressProps } from "../decisionGuard";
import { measured } from "../measure";
import { ApprovalCommand } from "./ApprovalCommand";
import { dwell } from "./approvalChoices";
import { showApproval } from "./approvalQueue";
import { Kbd } from "./parts";
import { bindShortcut, shortcutHint } from "../shortcuts";

type Snapshot = ReturnType<typeof batchSnapshot<BatchOwner>>;
type Run = { key: string; ids: string[]; done: number };
type Failure = { text: string };
/** The thread an entry was collected from: the batch decides on that thread only, however the split moves. */
type BatchOwner = { store: Store; thread: ThreadId };

const testId = (value: string) => value.replace(/[^\w.-]+/g, "_");
/** How long a signed request may take to show as approved before it is reported as not confirmed. */
const SETTLE_STEPS = 160;
const SETTLE_MS = 50;

/** A 24pt pill with 12pt type: the bar is quieter than the card's own buttons. On the iPhone (`mobile`) it is a 44pt pill. */
function Pill(props: {
  label: string; variant: "primary" | "tertiary"; testID: string; onPress?: () => void; disabled?: boolean;
  /** A decision's handlers (`decisionGuard().press`), which replace `onPress`. */
  press?: PressProps;
  onFocus?: () => void; onBlur?: () => void; mobile?: boolean;
}) {
  return (
    <View
      ref={props.mobile ? measured(`touch:${props.testID}`) : undefined}
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={(e) => { if (props.press) props.press.onPress(e); else props.onPress?.(); }}
      onTouchStart={() => props.press?.onTouchStart()}
      onTouchEnd={() => props.press?.onTouchEnd()}
      onTouchCancel={() => props.press?.onTouchCancel()}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
      class={`flex-row items-center justify-center rounded-full ${props.mobile ? "h-11 flex-1 px-4" : "h-6 px-2.5"} ${props.variant === "primary" ? "bg-primary hover:bg-primary-hover active:bg-primary-pressed" : props.mobile ? "bg-fill active:bg-fill-strong" : "hover:bg-fill active:bg-fill-medium"}`}
      classList={{ "opacity-[.45]": !!props.disabled || !!props.press?.dim() }}
    >
      <Text class={`font-medium ${props.mobile ? "text-[15px]" : "text-xs"} ${props.variant === "primary" ? "text-primary-foreground" : props.mobile ? "text-title" : "text-subtitle"}`}>{props.label}</Text>
    </View>
  );
}

const confirmationKey = (entry: BatchEntry<BatchOwner>) =>
  `${entry.owner.thread}\0${entry.item.id}\0${entry.item.request ?? ""}\0${entry.item.approvalBind ?? ""}`;

/** One request in the confirmation, in full: the whole command (three lines, then 展开), every argument, the endpoint, and the
 * patch of a file change behind 查看改动. Nothing is cut without a way to read the rest. */
function ConfirmRow(props: { entry: BatchEntry<BatchOwner>; open: (key: string) => boolean; toggle: (key: string) => void;
  rendered: (key: string, text: string | null) => void; target: (key: string, ref: ViewRef | null) => void; mobile?: boolean }) {
  const item = props.entry.item;
  const id = item.id;
  const commandKey = `${confirmationKey(props.entry)}:command`;
  const diffKey = `${confirmationKey(props.entry)}:diff`;
  const commandOpen = () => props.open(commandKey);
  const diffOpen = () => props.open(diffKey);
  const ids = `${shortId(item.request)} · ${shortId(item.approvalBind)}`;
  const kind = item.recordType ?? item.type ?? "command";
  const fold = kind === "command" ? foldCommand(item.command) : null;
  let cmdBoxRef: ViewRef | undefined;
  return (
    <View testID={`approval-batch-confirm-row:${id}`} class="gap-1">
      <View class="flex-row items-baseline gap-3">
        <If when={kind !== "command"}><Text class="min-w-0 flex-1 text-[13px] text-title">{item.command}</Text></If>
        <If when={kind === "command"}><View class="flex-1" /></If>
        <Text class="shrink-0 font-mono text-xs text-description">{ids}</Text>
      </View>
      <If when={fold}>
        {(f) => (
          <>
            <If when={!f().folded || commandOpen()} else={<CodeLine testID={`approval-batch-command:${id}`} text={f().text} />}>
              <View ref={(ref) => { cmdBoxRef = ref ?? undefined; props.target(commandKey, cmdBoxRef ?? null); }} class="min-w-0 rounded-lg bg-fill-weak px-2.5 py-2">
                <ApprovalCommand testID={`approval-batch-command:${id}`} text={item.command} viewportRef={() => cmdBoxRef} onRendered={text => props.rendered(commandKey, text)} />
              </View>
            </If>
            <If when={f().folded}>
              <View role="button" testID={`approval-batch-expand:${id}`} onPress={() => props.toggle(commandKey)} class="self-start justify-center" style={props.mobile ? { minHeight: 44 } : undefined}>
                <Text class="text-xs text-description underline">{commandOpen() ? "收起" : "展开完整命令"}</Text>
              </View>
            </If>
          </>
        )}
      </If>
      <If when={kind === "network" ? item.network?.endpoint : undefined}>
        {(endpoint) => <Text class="font-mono text-xs text-description">{formatNetworkEndpoint(endpoint())}</Text>}
      </If>
      <If when={kind === "tool" && item.tool?.args.length}>
        <View class="gap-0.5">
          <Each of={item.tool?.args ?? []} key="index">
            {(row) => <Text class="font-mono text-xs text-description">{`${row()[0]}  ${row()[1]}`}</Text>}
          </Each>
        </View>
      </If>
      <If when={kind === "file_change" ? item.diff : undefined}>
        {(d) => (
          <>
            <View role="button" testID={`approval-batch-diff-toggle:${id}`} onPress={() => props.toggle(diffKey)} class="self-start justify-center" style={props.mobile ? { minHeight: 44 } : undefined}>
              <Text class="text-xs text-description underline">{diffOpen() ? "收起改动" : "查看改动"}</Text>
            </View>
            <If when={diffOpen()}>
              <View ref={(ref) => props.target(diffKey, ref ?? null)} class="min-w-0">
                <DiffBlock testID={`approval-batch-diff:${id}`} diff={d} />
              </View>
            </If>
          </>
        )}
      </If>
    </View>
  );
}

export function ApprovalBatchBar(props: { store: Store; right?: Store; compact?: boolean; /** The iPhone layout: 44pt pills, the label over the buttons. */ mobile?: boolean }) {
  const main = props.store;
  // The open thread and, while it shows a loaded thread tab, the subtask beside it: each decides through its own store.
  const stores = (): Store[] => {
    const right = props.right;
    const tab = main.split.active();
    const beside = right && main.view() === "thread" && main.split.layout().open && tab?.kind === "thread" &&
      right.view() === "thread" && right.selectedId() === tab.id && right.loadedId() === tab.id && right.loadedId() !== main.loadedId();
    return beside ? [main, right] : [main];
  };
  const entries = computed<BatchEntry<BatchOwner>[]>(() => stores().flatMap((store) => {
    const thread = store.loadedId();
    return thread ? store.decidableApprovals().map((item) => ({ owner: { store, thread }, item })) : [];
  }));
  // Approvals this bar has already sent stay out of its rows while the records catch up.
  const sent = signal<ReadonlySet<string>>(new Set());
  const confirm = signal<Snapshot | null>(null);
  const run = signal<Run | null>(null);
  const failure = signal<Failure | null>(null);
  const opened = signal<ReadonlySet<string>>(new Set());
  const rendered = signal<ReadonlyMap<string, string>>(new Map());
  const isOpen = (key: string) => opened().has(key);
  // A row counts as shown only once its command / diff box has been fully inside the confirmation list's visible area:
  // the Scroll clips vertically, so a row below the fold has not been shown however it rendered.
  const seen = signal<ReadonlySet<string>>(new Set());
  const targets = new Map<string, ViewRef>();
  let listRef: ViewRef | undefined;
  let seenGen = 0;
  const forgetSeen = (key: string) => seen.update(current => {
    if (!current.has(key)) return current;
    const next = new Set(current);
    next.delete(key);
    return next;
  });
  const refreshSeen = async () => {
    const gen = ++seenGen;
    const viewport = listRef ? await listRef.measure() : null;
    if (!viewport || gen !== seenGen) return;
    const vy = viewport.pagePosition.y;
    const vh = viewport.bounds.size.height;
    if (![vy, vh].every(Number.isFinite) || vh <= 0) return;
    const rects = await Promise.all([...targets].map(async ([key, ref]) => [key, await ref.measure()] as const));
    if (gen !== seenGen) return;
    const visible = rects.filter(([, rect]) => {
      if (!rect) return false;
      const y = rect.pagePosition.y;
      const h = rect.bounds.size.height;
      return Number.isFinite(y) && Number.isFinite(h) && h > 0 && y >= vy - 1 && y + h <= vy + vh + 1;
    }).map(([key]) => key);
    if (visible.length) seen.update(current => visible.every(key => current.has(key)) ? current : new Set([...current, ...visible]));
  };
  const setTarget = (key: string, ref: ViewRef | null) => {
    if (ref) targets.set(key, ref); else targets.delete(key);
    if (ref) void refreshSeen();
  };
  const markRendered = (key: string, text: string | null) => {
    if (text === null) forgetSeen(key); else void refreshSeen();
    rendered.update(current => {
      if (text === null) {
        if (!current.has(key)) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      }
      return current.get(key) === text ? current : new Map(current).set(key, text);
    });
  };
  const needsExpansion = (snapshot: Snapshot) => snapshot.entries.some(entry => {
    const { item } = entry;
    const kind = item.recordType ?? item.type ?? "command";
    if (kind === "file_change") {
      // A change is signed only after its diff was opened and shown in full inside the list.
      const key = `${confirmationKey(entry)}:diff`;
      return !item.diff || !isOpen(key) || !seen().has(key);
    }
    if (kind !== "command") return false;
    const key = `${confirmationKey(entry)}:command`;
    return !item.command || rendered().get(key) !== item.command || (foldCommand(item.command).folded && !isOpen(key)) || !seen().has(key);
  });
  const toggle = (key: string) => {
    forgetSeen(key);
    rendered.update(current => {
      const next = new Map(current);
      next.delete(key);
      return next;
    });
    opened.update(current => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };
  // Set before the first await of a batch and cleared only when its whole result is in: a second click, a second
  // key press or a confirmation that is still on screen cannot start a second run, so no request is signed twice.
  let inFlight = false;
  // What the person is looking at in a confirmation or a run is not in any row: later arrivals form rows of their own.
  const held = computed(() => new Set([...sent(), ...(confirm()?.entries ?? []).map((e) => e.item.id), ...(run()?.ids ?? [])]));
  const groups = computed(() => batchGroups(entries(), held()));
  // The pills that have the keyboard focus, as `key\0pill`: a row has focus while either of its pills does.
  const focus = signal<ReadonlySet<string>>(new Set());
  const mark = (key: string, pill: string, on: boolean) => focus.update((current) => {
    const next = new Set(current);
    if (on) next.add(`${key}\0${pill}`);
    else next.delete(`${key}\0${pill}`);
    return next;
  });
  const focusedGroup = () => groups().find((group) => [...focus()].some((entry) => entry.startsWith(`${group.key}\0`)));

  // A thread change drops a confirmation and an old failure: they were about the thread that was open.
  effect(() => {
    main.loadedId();
    untracked(() => {
      if (inFlight) return;
      confirm.set(null);
      failure.set(null);
    });
  });

  const settle = async (entry: BatchEntry<BatchOwner>): Promise<BatchOutcome> => {
    for (let step = 0; ; step++) {
      const { store, thread } = entry.owner;
      const current = store.loadedId() === thread ? store.items().find((item) => item.id === entry.item.id) : undefined;
      const outcome = batchOutcome(entry.item, current?.kind === "approval" ? current : undefined);
      if (outcome.status !== "pending") return outcome;
      if (step >= SETTLE_STEPS) return { status: "failed", why: "尚未确认批准" };
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    }
  };

  // A confirmation that has just opened is not confirmed by the press or key that may have opened it (a double tap or ⏎):
  // 确认批准 is off for the dwell, whatever control the focus falls back to.
  const dwelling = signal(false);
  // Press protection (decisionGuard.ts). 全部批准 (opens the confirmation) waits after the rows change or move; 确认批准 N 项 (signs)
  // waits after the confirmation opens or moves, and both need their press-down on that button.
  const rowsGuard = decisionGuard({ key: () => groups().map((group) => group.key).join("\n"), delayMs: () => dwell.confirmMs });
  const confirmGuard = decisionGuard({ key: () => { const c = confirm(); return c ? `${c.key}|${c.entries.map((e) => e.item.id).join(",")}` : ""; }, delayMs: () => dwell.confirmMs });
  let dwellTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(dwellTimer));
  const open = (group: BatchGroup<BatchOwner>) => {
    if (inFlight || run() || confirm() || group.entries.length < 2) return;
    failure.set(null);
    opened.set(new Set());
    rendered.set(new Map());
    seen.set(new Set());
    dwelling.set(true);
    clearTimeout(dwellTimer);
    dwellTimer = setTimeout(() => dwelling.set(false), dwell.confirmMs);
    confirm.set(batchSnapshot(group));
  };

  /** Signs exactly the snapshot the person confirmed: each entry with its pinned thread, request and bind. */
  const approveSnapshot = async (snapshot: Snapshot) => {
    if (inFlight || run() || dwelling() || needsExpansion(snapshot)) return;
    inFlight = true;
    const group = snapshot;
    const all = group.entries.map((entry) => entry.item.id);
    const markSent = (id: string) => sent.update((current) => new Set([...current, id]));
    const step = (done: number) => run.update((r) => r && { ...r, done });
    failure.set(null);
    run.set({ key: group.key, ids: all, done: 0 });
    let done = 0;
    let result: Failure | null = null;
    // Requests decided somewhere else (a card, another device) while the batch ran are skipped, never signed twice.
    const skipped: string[] = [];
    try {
      for (const entry of group.entries) {
        const { store, thread } = entry.owner;
        const current = store.loadedId() === thread ? store.items().find((item) => item.id === entry.item.id) : undefined;
        const now = current?.kind === "approval" ? current : undefined;
        // The writer's rejection (`unknown_request`, `bind_mismatch`, `busy`, ...) is named when it is a known one.
        const failed = (why: string) => {
          result = { text: `未能批准「${approvalSummary(entry.item)}」（第 ${done + 1} 个，共 ${all.length} 个）${why ? `：${why}` : ""}，其余 ${all.length - done - 1} 个未处理` };
        };
        const before = batchOutcome(entry.item, now);
        if (now && samePin(entry.item, now) && now.state !== "pending") {
          skipped.push(`「${approvalSummary(entry.item)}」${before.status === "failed" ? before.why : "已在别处批准"}`);
          continue;
        }
        if (before.status === "failed") {
          failed(before.why);
          break;
        }
        // Stop when the split selection, the eligibility, the request or its bind changed since it was confirmed.
        if (!stores().includes(store) || !now || batchKey(now)?.key !== group.key) {
          failed("请求已变化");
          break;
        }
        // A request a card is deciding right now is skipped, never signed twice.
        if (store.deciding(entry.item.id)) {
          skipped.push(`「${approvalSummary(entry.item)}」正在别处处理`);
          continue;
        }
        try {
          // Always 批准一次: scope once, the pinned request and bind; nothing is remembered.
          await store.approveBatchEntry(thread, entry.item);
        } catch (error) {
          if ((error as { code?: string }).code === "in_flight") {
            skipped.push(`「${approvalSummary(entry.item)}」正在别处处理`);
            continue;
          }
          failed(failureReason(error));
          break;
        }
        markSent(entry.item.id);
        const after = await settle(entry);
        if (after.status !== "done") {
          failed(after.status === "failed" ? after.why : "");
          break;
        }
        done++;
        step(done);
      }
    } finally {
      const skippedText = skipped.length ? `已跳过 ${skipped.length} 项，未计入：${skipped.join("、")}` : "";
      const stopped = result as Failure | null;
      run.set(null);
      confirm.set(null);
      failure.set(stopped || skippedText ? { text: [stopped?.text, skippedText].filter(Boolean).join("；") } : null);
      inFlight = false;
    }
  };

  const reveal = (group: BatchGroup<BatchOwner>) => {
    const first = group.entries[0];
    if (first && first.owner.store.loadedId() === first.owner.thread) {
      // 查看 opens the request's card (a waiting queue shows it as a row) and scrolls to it; it decides nothing.
      showApproval(first.owner.store, first.item.id);
      first.owner.store.reveal(first.item.id);
    }
  };

  // ⇧⌘⏎ opens the confirmation of the batch whose row has the focus and never signs. It is bound only while a row of a
  // batch has the focus, so with none focused the key is the send shortcut's (AppShell); while one has it, it is re-bound
  // after the send shortcut's own binding so the newest binding for the chord is this one. A text field with focus keeps
  // the key.
  effect(() => {
    if (main.chatSettingsOpen() || !groups().length || !focusedGroup()) return;
    main.preferences.state();
    return bindShortcut("approve-batch", () => {
      const group = untracked(focusedGroup);
      if (group) open(group);
    });
  });
  const hint = () => shortcutHint("approve-batch");

  return (
    <If when={groups().length > 0 || confirm() || run() || failure()}>
      <View testID="approval-batch" ref={rowsGuard.rowRef} onLayout={rowsGuard.onLayout} class="w-full max-w-[808px] self-center pb-2" classList={{ "gap-1": !props.mobile, "gap-2": !!props.mobile, "px-3": !!props.compact && !props.mobile, "px-6": !props.compact && !props.mobile, "px-4": !!props.mobile }}>
        <If when={failure()}>
          {(f) => (
            <View class="flex-row items-center gap-1.5 px-1">
              <Text testID="approval-batch-error" class="flex-1 text-xs text-danger">{f().text}</Text>
              <Pill mobile={props.mobile} testID="approval-batch-dismiss" variant="tertiary" label="关闭" onPress={() => failure.set(null)} />
            </View>
          )}
        </If>
        <If when={confirm()}>
          {(snapshot) => (
            <View testID="approval-batch-confirm" class="gap-2 rounded-xl border border-hairline bg-fill-weak px-3 py-2">
              <Text class="text-[13px] text-subtitle">{`逐项批准一次，共 ${snapshot().entries.length} 项`}</Text>
              <View ref={(ref) => { listRef = ref ?? undefined; }} class="min-w-0">
                <Scroll testID="approval-batch-confirm-list" class="max-h-[360px]" contentClass="gap-2.5" scrollEventThrottle={50} onScroll={() => { void refreshSeen(); }}>
                  <Each of={snapshot().entries} key={confirmationKey}>
                    {(entry) => <ConfirmRow entry={entry()} open={isOpen} toggle={toggle} rendered={markRendered} target={setTarget} mobile={props.mobile} />}
                  </Each>
                </Scroll>
              </View>
              <View ref={confirmGuard.rowRef} onLayout={confirmGuard.onLayout} class="flex-row items-center justify-end gap-1.5">
                <If when={run()}>
                  {(r) => (
                    <Text testID="approval-batch-progress" class="flex-1 truncate text-[13px] text-subtitle">
                      {`正在批准 ${Math.min(r().done, r().ids.length)}/${r().ids.length}`}
                    </Text>
                  )}
                </If>
                <Pill mobile={props.mobile} testID="approval-batch-cancel" variant="tertiary" label="取消" disabled={!!run()}
                  onPress={() => { if (!inFlight && !run()) confirm.set(null); }} />
                <Pill mobile={props.mobile} testID="approval-batch-confirm-all" variant="primary" label={`确认批准 ${snapshot().entries.length} 项`} disabled={!!run() || dwelling() || confirmGuard.locked() || needsExpansion(snapshot())}
                  press={confirmGuard.press("confirm", () => {
                    if (inFlight || run() || dwelling()) return;
                    void approveSnapshot(snapshot());
                  })} />
              </View>
            </View>
          )}
        </If>
        <Each of={groups()} key={(group) => group.key}>
          {(group) => (
            <View testID={`approval-batch:${testId(`${group().kind}_${group().scope}`)}`} class="flex-row items-center rounded-xl border border-hairline bg-fill-weak"
              classList={{ "min-h-9 gap-1.5 py-1 pl-3 pr-1.5": !props.mobile, "flex-wrap gap-2 p-3": !!props.mobile }}>
              <Text class="text-subtitle" classList={{ "flex-1 text-[13px]": !props.mobile, "w-full text-[15px] leading-5": !!props.mobile, truncate: group().kind !== "network" && !props.mobile }}>{group().label}</Text>
              <Pill mobile={props.mobile} testID={`approval-batch-view:${testId(`${group().kind}_${group().scope}`)}`} variant="tertiary" label="查看"
                onPress={() => reveal(group())} onFocus={() => mark(group().key, "view", true)} onBlur={() => mark(group().key, "view", false)} />
              <Pill mobile={props.mobile} testID={`approval-batch-all:${testId(`${group().kind}_${group().scope}`)}`} variant="primary" label="全部批准" disabled={!!run() || !!confirm() || rowsGuard.locked()}
                press={rowsGuard.press(`all:${group().key}`, () => open(group()))} onFocus={() => mark(group().key, "all", true)} onBlur={() => mark(group().key, "all", false)} />
              <If when={platform.desktop && focusedGroup()?.key === group().key}><Kbd>{hint()}</Kbd></If>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
