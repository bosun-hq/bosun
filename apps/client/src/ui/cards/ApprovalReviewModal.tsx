// 审阅全部（N）(P1 #1): unified review drawer/modal when a thread (including its subagents and open split subtask)
// has 2+ eligible pending approvals. Preserves 100% of P0's fail-closed full-command rendering verification:
// folded or unverified long commands cannot be checked or approved until unfolded and verified.
// Every decision signs its own pinned (request, bind) with `approve_once` (never remembers) or `decline`.
import { cleanup, computed, effect, Scroll, signal, Text, untracked, View, type ViewRef, windowSize } from "nsh";
import { Dialog, Sheet } from "nsh/base";
import { failureReason, foldCommand, shortId } from "../../data/approval-batch";
import {
  countNewReviewArrivals, reviewEligible, reviewFileDiffs, reviewFilePaths, reviewHasMissingFileDiffs,
  reviewNeedsCommandVerify, reviewNeedsDiffVerify, type ReviewEntry, type ReviewFileDiff, reviewPinKey, reviewPinOf,
  reviewRowKey, reviewSnapshot, reviewSourceLabel,
} from "../../data/approval-review";
import { formatNetworkEndpoint } from "../../data/network-approval";
import type { ApprovalItem, ThreadId } from "../../data/types";
import type { Store } from "../../store";
import { DiffBlock } from "../Code";
import { decisionGuard } from "../decisionGuard";
import { Badge, Button, CodeLine, Icon, ink } from "../kit";
import { ApprovalCommand } from "./ApprovalCommand";
import { dwell } from "./approvalChoices";
import { approvalProject, approvalSubject } from "./approvalView";

type ReviewOwner = { store: Store; thread: ThreadId };
type RowOutcome =
  | { status: "running" }
  | { status: "approved" }
  | { status: "declined" }
  | { status: "failed"; reason: string };

function outcomeTone(r: RowOutcome): "success" | "danger" | "info" | "neutral" {
  return r.status === "approved" ? "success" : r.status === "failed" ? "danger" : r.status === "running" ? "info" : "neutral";
}

function outcomeText(r: RowOutcome): string {
  return r.status === "approved" ? "已批准"
    : r.status === "declined" ? "已拒绝"
    : r.status === "running" ? "处理中…"
    : `失败：${r.reason}`;
}

const entryKey = (entry: ReviewEntry<ReviewOwner>) => reviewPinKey(reviewPinOf(entry));

function Checkbox(props: { checked: boolean; disabled: boolean; testID: string; label: string; onPress: () => void }) {
  return (
    <View
      role="checkbox"
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.checked, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={() => { if (!props.disabled) props.onPress(); }}
      class="h-5 w-5 shrink-0 items-center justify-center rounded border"
      classList={{
        "border-primary bg-primary": props.checked && !props.disabled,
        "border-border bg-surface": !props.checked || props.disabled,
        "opacity-[.45]": props.disabled,
      }}
    >
      <If when={props.checked}>
        <Icon name="check" size={12} color={props.disabled ? ink.description : ink.onPrimary} />
      </If>
    </View>
  );
}

function VerifiedFileDiffs(props: {
  id: string;
  diffs: readonly ReviewFileDiff[];
  onVerified: (ok: boolean) => void;
  /** The box that must lie fully inside the list's viewport before the diffs count as seen. */
  targetRef?: (ref: ViewRef | null) => void;
}) {
  const refs = new Map<string, ViewRef>();
  const verified = new Set<string>();
  let gen = 0;

  const sync = () => {
    props.onVerified(props.diffs.length > 0 && verified.size >= props.diffs.length);
  };

  const check = (key: string, bounds: { size: { width: number; height: number } }) => {
    const currentGen = gen;
    if (bounds.size.width <= 0 || bounds.size.height <= 0) {
      verified.delete(key);
      sync();
      return;
    }
    const ref = refs.get(key);
    if (!ref) return;
    void ref.measure().then((rect) => {
      if (currentGen !== gen) return;
      if (rect && rect.bounds.size.width > 0 && rect.bounds.size.height > 0 &&
          Number.isFinite(rect.pagePosition.x) && Number.isFinite(rect.pagePosition.y)) {
        verified.add(key);
      } else {
        verified.delete(key);
      }
      sync();
    }, () => {
      if (currentGen !== gen) return;
      verified.delete(key);
      sync();
    });
  };

  cleanup(() => {
    gen++;
    verified.clear();
    props.onVerified(false);
  });

  return (
    <View ref={(ref) => props.targetRef?.(ref ?? null)} testID={`approval-review-diff:${props.id}`} class="gap-2">
      <Each of={props.diffs} key={(entry) => entry.key}>
        {(entry) => (
          <View
            ref={(ref) => { if (ref) refs.set(entry().key, ref); else refs.delete(entry().key); }}
            class="min-w-0"
            onLayout={({ bounds }) => check(entry().key, bounds)}
          >
            <DiffBlock testID={`approval-review-diff:${props.id}:${entry().key}`} diff={() => entry().diff} />
          </View>
        )}
      </Each>
    </View>
  );
}

function ReviewRow(props: {
  entry: ReviewEntry<ReviewOwner>;
  checked: () => boolean;
  canToggle: () => boolean;
  folded: () => boolean;
  verified: () => boolean;
  /** The command / diff box has been fully inside the list's visible area (vertical clipping included). */
  seen: () => boolean;
  outcome: () => RowOutcome | undefined;
  diffOpen: () => boolean;
  viewportRef: () => ViewRef | undefined;
  onToggleCheck: () => void;
  onToggleExpand: () => void;
  onToggleDiff: () => void;
  onDiffVerified: (ok: boolean) => void;
  onTargetRef: (ref: ViewRef | null) => void;
  onRendered: (text: string | null) => void;
  mobile?: boolean;
}) {
  const item = props.entry.item;
  const id = item.id;
  const kind = item.recordType ?? item.type ?? "command";
  const needsVerify = reviewNeedsCommandVerify(item);
  const longCommand = needsVerify && foldCommand(item.command).folded;
  const filePaths = kind === "file_change" ? reviewFilePaths(item) : [];
  const fileDiffs = kind === "file_change" ? reviewFileDiffs(item) : [];
  const missingDiffs = reviewHasMissingFileDiffs(item);
  const needsDiffVerify = reviewNeedsDiffVerify(item);
  const countsByPath = new Map((item.fileChanges ?? []).map((change) => [change.path, change]));
  const ids = `${shortId(item.request)} · ${shortId(item.approvalBind)}`;

  return (
    <View
      testID={`approval-review-row:${id}`}
      class="gap-2 rounded-xl border border-hairline bg-surface p-3"
    >
      <View class="flex-row items-center gap-2">
        <Checkbox
          testID={`approval-review-check:${id}`}
          label={`选择 ${item.command || "审批请求"}`}
          checked={props.checked()}
          disabled={!props.canToggle()}
          onPress={props.onToggleCheck}
        />
        <Badge testID={`approval-review-source:${id}`} tone={item.subagent ? "info" : "neutral"} text={props.entry.sourceLabel} />
        <Text testID={`approval-review-cwd:${id}`} class="min-w-0 flex-1 truncate font-mono text-xs text-description">
          {`目录：${props.entry.cwdLabel}`}
        </Text>
        <Text class="shrink-0 font-mono text-[11px] text-description">{ids}</Text>
        <If when={props.outcome()}>
          {(res) => (
            <Badge
              testID={`approval-review-status:${id}`}
              tone={outcomeTone(res())}
              text={outcomeText(res())}
            />
          )}
        </If>
      </View>

      <If when={needsVerify}>
        <If when={props.folded()} else={
          <View ref={(ref) => props.onTargetRef(ref ?? null)} class="min-w-0 rounded-lg bg-fill-weak px-2.5 py-2">
            <ApprovalCommand
              testID={`approval-review-command:${id}`}
              text={item.command}
              onRendered={props.onRendered}
              viewportRef={props.viewportRef}
              viewportAxes="horizontal"
            />
          </View>
        }>
          <CodeLine testID={`approval-review-command:${id}`} text={foldCommand(item.command).text} />
        </If>
        <If when={!props.verified() && !props.outcome()}>
          <Text testID={`approval-review-unverified:${id}`} class="text-xs text-warning-fg">
            {props.folded()
              ? "长命令已折叠，请先展开并确认完整内容后再勾选批准"
              : !props.seen() ? "请滚动到完整看到这条命令后再勾选批准" : "正在确认完整命令显示…"}
          </Text>
        </If>
        <If when={longCommand}>
          <View
            role="button"
            testID={`approval-review-expand:${id}`}
            onPress={props.onToggleExpand}
            class="self-start justify-center"
            style={props.mobile ? { minHeight: 36 } : undefined}
          >
            <Text class="text-xs text-description underline">{props.folded() ? "展开完整命令" : "收起"}</Text>
          </View>
        </If>
      </If>

      <If when={!needsVerify}>
        <Text testID={`approval-review-command:${id}`} class="text-[13px] text-title">{approvalSubject(item)}</Text>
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
        <If when={kind === "file_change" && filePaths.length > 0}>
          <View testID={`approval-review-files:${id}`} class="gap-0.5 rounded-lg bg-fill-weak px-2.5 py-1.5">
            <Each of={filePaths} key={(path) => path}>
              {(path) => {
                const stat = countsByPath.get(path());
                const statText = stat && (stat.additions !== undefined || stat.deletions !== undefined)
                  ? ` +${stat.additions ?? 0} −${stat.deletions ?? 0}`
                  : "";
                return (
                  <Text class="select-text font-mono text-xs text-body">{`${path()}${statText}`}</Text>
                );
              }}
            </Each>
          </View>
        </If>
        <If when={kind === "file_change" && fileDiffs.length > 0}>
          <View
            role="button"
            testID={`approval-review-diff-toggle:${id}`}
            onPress={props.onToggleDiff}
            class="self-start justify-center"
            style={props.mobile ? { minHeight: 36 } : undefined}
          >
            <Text class="text-xs text-description underline">
              {props.diffOpen() ? "收起改动" : fileDiffs.length > 1 ? `查看全部 ${fileDiffs.length} 个文件改动` : "查看改动"}
            </Text>
          </View>
          <If when={props.diffOpen()}>
            <VerifiedFileDiffs id={id} diffs={fileDiffs} onVerified={props.onDiffVerified} targetRef={props.onTargetRef} />
          </If>
        </If>
        <If when={kind === "file_change" && !props.verified() && !props.outcome()}>
          <Text testID={`approval-review-unverified:${id}`} class="text-xs text-warning-fg">
            {missingDiffs
              ? "部分文件改动未完整展示，请在原审批卡片中单独确认"
              : !needsDiffVerify
                ? "没有可显示的文件改动，请在原审批卡片中单独确认"
                : props.diffOpen() && !props.seen()
                  ? "请滚动到完整看到全部改动后再勾选批准"
                  : !props.diffOpen()
                ? (fileDiffs.length > 1 ? `共有 ${fileDiffs.length} 个文件改动已折叠，请先展开查看全部改动后再勾选批准` : "文件改动已折叠，请先展开查看改动后再勾选批准")
                : "正在确认全部改动显示…"}
          </Text>
        </If>
      </If>
    </View>
  );
}

/** Quiet trigger bar + modal/sheet for "审阅全部（N）". Rendered as a sibling OUTSIDE `id:approval-batch`. */
export function ApprovalReviewBar(props: { store: Store; right?: Store; compact?: boolean; mobile?: boolean }) {
  const main = props.store;

  const stores = (): { store: Store; split: boolean }[] => {
    const right = props.right;
    const tab = main.split.active();
    const beside = right && main.view() === "thread" && main.split.layout().open && tab?.kind === "thread" &&
      right.view() === "thread" && right.selectedId() === tab.id && right.loadedId() === tab.id && right.loadedId() !== main.loadedId();
    return beside ? [{ store: main, split: false }, { store: right, split: true }] : [{ store: main, split: false }];
  };

  const liveEntries = computed<ReviewEntry<ReviewOwner>[]>(() => {
    const out: ReviewEntry<ReviewOwner>[] = [];
    const seen = new Set<string>();
    for (const { store, split } of stores()) {
      const thread = store.loadedId();
      if (!thread) continue;
      for (const item of store.allDecidableApprovals()) {
        if (!reviewEligible(item)) continue;
        const rowId = reviewRowKey(thread, item.id);
        if (seen.has(rowId)) continue;
        seen.add(rowId);
        out.push({
          owner: { store, thread },
          threadId: thread,
          item,
          sourceLabel: reviewSourceLabel({
            subagentTitle: (id) => store.subagent(id)?.title,
            threadTitle: store.summary()?.title,
          }, item, split),
          cwdLabel: approvalProject(store, item) || item.cwd || ".",
        });
      }
    }
    return out;
  });

  const open = signal(false);
  const snapshot = signal<ReviewEntry<ReviewOwner>[]>([]);
  const openedCommands = signal<ReadonlySet<string>>(new Set());
  const openedDiffs = signal<ReadonlySet<string>>(new Set());
  const verifiedDiffs = signal<ReadonlySet<string>>(new Set());
  const renderedCommands = signal<ReadonlyMap<string, string>>(new Map());
  // Rows whose command / diff box has been fully inside the list's visible area. The Scroll clips vertically, so a row
  // below the fold is never "verified" by the horizontal-only render check alone: it must also have been seen.
  const seen = signal<ReadonlySet<string>>(new Set());
  const targets = new Map<string, ViewRef>();
  const unchecked = signal<ReadonlySet<string>>(new Set());
  const outcomes = signal<ReadonlyMap<string, RowOutcome>>(new Map());
  const running = signal(false);
  const dwelling = signal(false);
  let listViewportRef: ViewRef | undefined;
  let dwellTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;
  cleanup(() => clearTimeout(dwellTimer));

  const openReview = () => {
    if (inFlight || running()) return;
    const snap = reviewSnapshot(liveEntries());
    if (!snap.length) {
      main.approvalReviewOpen.set(false);
      return;
    }
    snapshot.set(snap);
    openedCommands.set(new Set());
    openedDiffs.set(new Set());
    verifiedDiffs.set(new Set());
    renderedCommands.set(new Map());
    seen.set(new Set());
    unchecked.set(new Set());
    outcomes.set(new Map());
    dwelling.set(true);
    clearTimeout(dwellTimer);
    dwellTimer = setTimeout(() => dwelling.set(false), dwell.confirmMs);
    open.set(true);
    main.approvalReviewOpen.set(true);
  };

  const closeReview = () => {
    if (inFlight || running()) return;
    open.set(false);
    main.approvalReviewOpen.set(false);
  };

  // Sync external triggers (e.g. SubagentCard's "审阅全部（M）" button).
  effect(() => {
    const requested = main.approvalReviewOpen();
    untracked(() => {
      if (requested && !open()) openReview();
      else if (!requested && open() && !inFlight && !running()) open.set(false);
    });
  });

  // Close when switching threads (unless actively executing a snapshot).
  effect(() => {
    main.loadedId();
    untracked(() => {
      if (inFlight || running()) return;
      open.set(false);
      main.approvalReviewOpen.set(false);
    });
  });

  const forgetSeen = (key: string) => seen.update((current) => {
    if (!current.has(key)) return current;
    const next = new Set(current);
    next.delete(key);
    return next;
  });

  /** Measures every row's target against the list's visible area and records the ones fully inside it. */
  let seenGen = 0;
  const refreshSeen = async () => {
    const gen = ++seenGen;
    const viewport = listViewportRef ? await listViewportRef.measure() : null;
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
    if (visible.length) seen.update((current) => visible.every((key) => current.has(key)) ? current : new Set([...current, ...visible]));
  };
  const setTarget = (key: string, ref: ViewRef | null) => {
    if (ref) targets.set(key, ref); else targets.delete(key);
    if (ref) void refreshSeen();
  };

  const isFolded = (entry: ReviewEntry<ReviewOwner>) =>
    reviewNeedsCommandVerify(entry.item) && foldCommand(entry.item.command).folded && !openedCommands().has(entryKey(entry));

  const isDiffFolded = (entry: ReviewEntry<ReviewOwner>) =>
    reviewNeedsDiffVerify(entry.item) && !reviewHasMissingFileDiffs(entry.item) && !openedDiffs().has(entryKey(entry));

  const isVerified = (entry: ReviewEntry<ReviewOwner>) => {
    if (reviewNeedsCommandVerify(entry.item)) {
      if (isFolded(entry)) return false;
      if (!seen().has(entryKey(entry))) return false;
      return renderedCommands().get(entryKey(entry)) === entry.item.command;
    }
    if (reviewNeedsDiffVerify(entry.item)) {
      if (reviewHasMissingFileDiffs(entry.item)) return false;
      if (!openedDiffs().has(entryKey(entry))) return false;
      if (!seen().has(entryKey(entry))) return false;
      return verifiedDiffs().has(entryKey(entry));
    }
    // A file change with no renderable diff has nothing to verify and nothing shown: never approvable from here.
    if ((entry.item.recordType ?? entry.item.type) === "file_change") return false;
    return true;
  };

  const isDecided = (entry: ReviewEntry<ReviewOwner>) => {
    const res = outcomes().get(entryKey(entry));
    return res !== undefined && res.status !== "running";
  };

  const isChecked = (entry: ReviewEntry<ReviewOwner>) =>
    !isDecided(entry) && isVerified(entry) && !unchecked().has(entryKey(entry));

  const canToggle = (entry: ReviewEntry<ReviewOwner>) =>
    !running() && !isDecided(entry) && isVerified(entry);

  const toggleCheck = (entry: ReviewEntry<ReviewOwner>) => {
    if (!canToggle(entry)) return;
    const key = entryKey(entry);
    unchecked.update((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  const toggleExpand = (entry: ReviewEntry<ReviewOwner>) => {
    const key = entryKey(entry);
    forgetSeen(key);
    renderedCommands.update((current) => {
      if (!current.has(key)) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
    openedCommands.update((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  const expandAllFolded = () => {
    const foldedCmdKeys = snapshot().filter(isFolded).map(entryKey);
    const foldedDiffKeys = snapshot().filter(isDiffFolded).map(entryKey);
    foldedCmdKeys.forEach(forgetSeen);
    foldedDiffKeys.forEach(forgetSeen);
    if (foldedCmdKeys.length) {
      openedCommands.update((current) => new Set([...current, ...foldedCmdKeys]));
    }
    if (foldedDiffKeys.length) {
      openedDiffs.update((current) => new Set([...current, ...foldedDiffKeys]));
    }
  };

  const markDiffVerified = (key: string, ok: boolean) => {
    if (ok) void refreshSeen(); else forgetSeen(key);
    verifiedDiffs.update((current) => {
      if (ok === current.has(key)) return current;
      const next = new Set(current);
      if (ok) next.add(key); else next.delete(key);
      return next;
    });
  };

  const markRendered = (key: string, text: string | null) => {
    if (text === null) forgetSeen(key); else void refreshSeen();
    renderedCommands.update((current) => {
      if (text === null) {
        if (!current.has(key)) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      }
      return current.get(key) === text ? current : new Map(current).set(key, text);
    });
  };

  const foldedCommandCount = computed(() => snapshot().filter((e) => !isDecided(e) && isFolded(e)).length);
  const foldedDiffCount = computed(() => snapshot().filter((e) => !isDecided(e) && isDiffFolded(e)).length);
  const foldedCount = computed(() => foldedCommandCount() + foldedDiffCount());
  const pendingSnapshot = computed(() => snapshot().filter((e) => !isDecided(e)));
  const selectedEntries = computed(() => snapshot().filter(isChecked));
  const newArrivals = computed(() => open() ? countNewReviewArrivals(snapshot(), liveEntries()) : 0);

  const reviewGuard = decisionGuard({
    key: () => open() ? snapshot().map(entryKey).join("|") : "",
    delayMs: () => dwell.confirmMs,
  });

  const setOutcome = (key: string, outcome: RowOutcome) => {
    outcomes.update((current) => new Map(current).set(key, outcome));
  };

  const runDecision = async (decision: "approve_once" | "decline") => {
    if (inFlight || running() || dwelling()) return;
    const targets = decision === "approve_once" ? selectedEntries() : pendingSnapshot();
    if (!targets.length) return;
    inFlight = true;
    running.set(true);
    try {
      for (const entry of targets) {
        const key = entryKey(entry);
        // Double-check fail-closed P0 verification right before signing approve_once.
        if (decision === "approve_once" && !isVerified(entry)) {
          setOutcome(key, { status: "failed", reason: reviewNeedsDiffVerify(entry.item) ? "文件改动尚未完整确认显示" : "完整命令尚未确认显示" });
          continue;
        }
        const liveMatch = entry.owner.store.loadedId() === entry.threadId
          ? entry.owner.store.allDecidableApprovals().find(
            (candidate) => candidate.id === entry.item.id &&
              candidate.request === entry.item.request &&
              candidate.approvalBind === entry.item.approvalBind,
          )
          : undefined;
        if (!liveMatch) {
          setOutcome(key, { status: "failed", reason: "请求已变化或已失效" });
          continue;
        }
        setOutcome(key, { status: "running" });
        try {
          await entry.owner.store.decideReviewEntry(entry.threadId, entry.item, decision);
          setOutcome(key, { status: decision === "approve_once" ? "approved" : "declined" });
        } catch (error) {
          setOutcome(key, { status: "failed", reason: failureReason(error) || "发送失败" });
        }
      }
    } finally {
      running.set(false);
      inFlight = false;
    }
  };

  const renderModalBody = () => (
    <View testID="approval-review-modal" class="gap-3 rounded-2xl bg-surface p-4" style={props.mobile ? undefined : { maxHeight: Math.max(420, windowSize().height - 80) }}>
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-base font-semibold text-title">{`审阅待审批请求（${snapshot().length}）`}</Text>
          <Text class="text-xs text-description">每条将按快照单独签名「批准一次」，不会记住规则。</Text>
        </View>
        <Button testID="approval-review-close" label="关闭" variant="tertiary" compact disabled={running()} onPress={closeReview} />
      </View>

      <If when={newArrivals() > 0}>
        <View testID="approval-review-new-arrivals" class="flex-row items-center gap-2 rounded-xl border border-warning-border bg-warning-bg px-3 py-2">
          <Icon name="alert" size={14} color={ink.warningFg} />
          <Text class="flex-1 text-xs font-medium text-warning-fg">
            {`有 ${newArrivals()} 条新请求到达，未纳入本次批准`}
          </Text>
        </View>
      </If>

      <If when={foldedCount() > 0}>
        <View class="flex-row items-center justify-between gap-2 rounded-xl bg-fill-weak px-3 py-2">
          <Text class="flex-1 text-xs text-subtitle">
            {foldedDiffCount() === 0
              ? `有 ${foldedCommandCount()} 条长命令已折叠，需展开确认完整内容后才能勾选批准`
              : foldedCommandCount() === 0
                ? `有 ${foldedDiffCount()} 条文件改动已折叠，需展开查看全部改动后才能勾选批准`
                : `有 ${foldedCount()} 条长命令或文件改动已折叠，需展开确认完整内容后才能勾选批准`}
          </Text>
          <Button
            testID="approval-review-expand-all"
            label={foldedDiffCount() === 0
              ? `展开全部长命令（${foldedCommandCount()} 条）`
              : foldedCommandCount() === 0
                ? `展开全部改动（${foldedDiffCount()} 条）`
                : `展开全部（${foldedCount()} 条）`}
            variant="secondary"
            compact
            disabled={running()}
            onPress={expandAllFolded}
          />
        </View>
      </If>

      <View ref={(ref) => { listViewportRef = ref ?? undefined; }} class="min-w-0">
        <Scroll testID="approval-review-list" class={props.mobile ? "max-h-[380px]" : "max-h-[420px]"} contentClass="gap-2" scrollEventThrottle={50} onScroll={() => { void refreshSeen(); }}>
          <Each of={snapshot()} key={entryKey}>
            {(entry) => (
              <ReviewRow
                entry={entry()}
                checked={() => isChecked(entry())}
                canToggle={() => canToggle(entry())}
                folded={() => isFolded(entry())}
                verified={() => isVerified(entry())}
                seen={() => seen().has(entryKey(entry()))}
                outcome={() => outcomes().get(entryKey(entry()))}
                diffOpen={() => openedDiffs().has(entryKey(entry()))}
                viewportRef={() => listViewportRef}
                onToggleCheck={() => toggleCheck(entry())}
                onToggleExpand={() => toggleExpand(entry())}
                onToggleDiff={() => {
                  const key = entryKey(entry());
                  forgetSeen(key);
                  markDiffVerified(key, false);
                  openedDiffs.update((cur) => {
                    const next = new Set(cur);
                    if (!next.delete(key)) next.add(key);
                    return next;
                  });
                }}
                onDiffVerified={(ok) => markDiffVerified(entryKey(entry()), ok)}
                onTargetRef={(ref) => setTarget(entryKey(entry()), ref)}
                onRendered={(text) => markRendered(entryKey(entry()), text)}
                mobile={props.mobile}
              />
            )}
          </Each>
        </Scroll>
      </View>

      <View ref={reviewGuard.rowRef} onLayout={reviewGuard.onLayout} class="flex-row flex-wrap items-center justify-end gap-2 border-t border-hairline pt-3">
        <Button
          testID="approval-review-reject-all"
          label="拒绝全部"
          variant="secondary"
          disabled={running() || dwelling() || reviewGuard.locked() || pendingSnapshot().length === 0}
          press={reviewGuard.press("reject-all", () => { void runDecision("decline"); }, { narrow: true })}
        />
        <Button
          testID="approval-review-approve"
          label={`批准选中的 ${selectedEntries().length} 条`}
          variant="primary"
          disabled={running() || dwelling() || reviewGuard.locked() || selectedEntries().length === 0}
          press={reviewGuard.press("approve-selected", () => { void runDecision("approve_once"); })}
        />
      </View>
    </View>
  );

  return (
    <>
      <If when={liveEntries().length >= 2}>
        <View
          testID="approval-review-bar"
          class="w-full max-w-[808px] self-center pb-2"
          classList={{
            "px-3": !!props.compact && !props.mobile,
            "px-6": !props.compact && !props.mobile,
            "px-4": !!props.mobile,
          }}
        >
          <View class="flex-row items-center gap-2 rounded-xl border border-warning-border bg-warning-bg/60 px-3 py-1.5">
            <Icon name="list" size={14} color={ink.warningFg} />
            <Text class="min-w-0 flex-1 text-[13px] text-title">
              {`当前共有 ${liveEntries().length} 条待审批请求（含子任务）`}
            </Text>
            <Button
              testID="approval-review-open"
              label={`审阅全部（${liveEntries().length}）`}
              variant="primary"
              compact={!props.mobile}
              onPress={openReview}
            />
          </View>
        </View>
      </If>

      <If when={!props.mobile && open()}>
        <Dialog
          open
          accessibilityLabel="审阅待审批请求"
          onOpenChange={({ open: next }) => { if (!next) closeReview(); }}
          backdropClass="bg-overlay"
          style={{
            width: Math.min(720, Math.max(360, windowSize().width - 32)),
            marginLeft: Math.max(16, (windowSize().width - Math.min(720, Math.max(360, windowSize().width - 32))) / 2),
            marginTop: Math.max(24, (windowSize().height - 620) / 2),
          }}
        >
          {renderModalBody()}
        </Dialog>
      </If>

      <If when={props.mobile}>
        <Sheet
          open={open()}
          side="bottom"
          closeOnSwipe={!running()}
          accessibilityLabel="审阅待审批请求"
          popupClass="rounded-t-2xl bg-surface"
          backdropClass="bg-overlay"
          onOpenChange={({ open: next }) => { if (!next) closeReview(); }}
        >
          <If when={open()}>{() => renderModalBody()}</If>
        </Sheet>
      </If>
    </>
  );
}
