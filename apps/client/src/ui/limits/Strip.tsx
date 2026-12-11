// A: the usage strip on the composer's top edge (Desktop-Usage-Limit A1–A4). One per thread; it
// joins the composer box (its top corners square while the strip shows).
import { PausedStripActions } from "../PausedActions";
import { type JSX, platform, signal, Text, View, windowSize } from "nsh";
import { asGroup } from "../a11y";
import { stripWords } from "../../data/strip-words";
import { quotaStaleText } from "../../data/status";
import type { QueuedMessage } from "../../data/types";
import type { Store } from "../../store";
import { Icon, ink } from "../kit";
import { ReassignTrigger } from "./Picker";
import { LimitIcon, SmallButton } from "./parts";

/** The icon's colour is a key of the kit's `ink`, read when drawn (never a value fixed here). */
const look = {
  near: { box: "bg-fill-weak border-hairline", icon: "gauge", ink: "subtitle" },
  limited: { box: "bg-warning-bg border-warning-border", icon: "gauge", ink: "warningFg" },
  postponed: { box: "bg-warning-bg border-warning-border", icon: "gauge", ink: "warningFg" },
  scheduled: { box: "bg-info-bg border-info-border", icon: "clock", ink: "infoFg" },
  ready: { box: "bg-success-bg border-success-border", icon: "gauge", ink: "successFg" },
} as const;

export function LimitStrip(props: { store: Store }) {
  const s = props.store;
  const l = s.limits;
  const st = () => l.strip();
  const thread = () => s.selectedId() ?? "";
  const run = () => {
    const x = st();
    return x && x.kind !== "near" ? x.limit.run : "";
  };
  const machine = () => {
    const x = st();
    const id = x && x.kind !== "near" ? x.account?.machines[0] : undefined;
    return (id && s.machine(id)?.name) || s.machine(s.summary()?.location.machineId ?? "")?.name || "这台机器";
  };
  const words = () => {
    const x = st();
    return x ? stripWords(x, l.now(), s.queued().length, machine()) : ["", ""];
  };
  // The board draws no observation line. Only the 90 % reminder quotes a measured figure, so only it
  // says how old that figure is, and only when it is old or undated. A pause's `since` is a fact the
  // timeline already records, not a reading.
  const stale = () => {
    const x = st();
    return x?.kind === "near" ? quotaStaleText(x.window.observedAt, l.now()) : "";
  };
  const note = () => {
    const n = l.retryNote();
    return n && n.key === l.targetKey(thread(), { run: run() }) ? n.text : null;
  };
  const switchRuntime = (variant: "ghost") => (
    <ReassignTrigger store={s} thread={thread()} targets={[{ run: run() }]} anchor="strip" label="换个运行时" testID="strip-switch" small={variant} chevron />
  );
  return (
    <If when={st()}>
      {(x) => (
        <View {...asGroup}
          testID={`limit-strip:${x().kind}`}
          accessibilityLabel={words().join("，")}
          class={`min-h-10 flex-row flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-t-[14px] border border-b-0 py-1.5 pl-3.5 pr-2 ${look[x().kind].box}`}
        >
          <LimitIcon name={look[x().kind].icon} color={ink[look[x().kind].ink]} />
          <Text class="min-w-[120px] flex-1 truncate text-[13px] text-subtitle">
            <Text class="font-semibold text-title">{words()[0]}</Text>
            {` · ${words()[1]}${stale() ? ` · ${stale()}` : ""}`}
          </Text>
          <If when={note()}>{(n) => <Text testID="strip-note" class="shrink-0 text-xs text-warning-fg">{n()}</Text>}</If>
          <If when={x().kind === "near"}>
            <SmallButton testID="strip-usage" label="查看用量" onPress={s.showUsageLimits} />
            <View
              role="button"
              testID="strip-dismiss"
              accessibilityLabel="本次不再提示"
              onPress={() => {
                const k = x();
                if (k.kind === "near") l.dismiss(k.key);
              }}
              class="h-[26px] w-[26px] shrink-0 items-center justify-center rounded-full active:bg-fill"
            >
              <Icon name="x" size={12} color={ink.subtitle} />
            </View>
          </If>
          <If when={x().kind === "limited"}>
            <If when={run() && !l.threadLimit(thread())?.stopped && l.threadLimit(thread())?.resetAt != null}>
              <SmallButton testID="strip-auto" label="重置后自动继续" variant="primary" onPress={() => void l.resume(thread(), { run: run() }, true)} />
            </If>
            <If when={run() && l.threadLimit(thread())?.stopped}>
              <SmallButton testID="strip-retry" label="现在重试" onPress={() => void l.retryNow(thread(), { run: run() })} />
            </If>
            <If when={run() && l.source.canReassign}>{switchRuntime("ghost")}</If>
          </If>
          {/* 换个运行时 and 不再续跑 for a thread's own pause (§10.3, §5.7), where the writer takes them. */}
          <If when={x().kind === "limited" || x().kind === "postponed"}>
            <PausedStripActions store={s} />
          </If>
          <If when={x().kind === "scheduled"}>
            <SmallButton testID="strip-retry" label="现在重试" onPress={() => void l.retryNow(thread(), { run: run() })} />
            <SmallButton testID="strip-cancel" label="取消自动继续" onPress={() => void l.resume(thread(), { run: run() }, false)} />
          </If>
          <If when={x().kind === "postponed"}>
            {switchRuntime("ghost")}
            <SmallButton testID="strip-cancel" label="取消自动继续" onPress={() => void l.resume(thread(), { run: run() }, false)} />
          </If>
          <If when={x().kind === "ready"}>
            <SmallButton testID="strip-continue" label="现在继续" variant="primary" onPress={() => void l.retryNow(thread(), { run: run() })} />
          </If>
        </View>
      )}
    </If>
  );
}

/** A queued message as the board draws it: a plain pill. The cancel button shows while the pointer is
 * on the chip (always on touch screens, which have no hover). */
function QueueChip(props: { testID: string; onRemove?: () => void; children: JSX.Element }) {
  const hover = signal(false);
  return (
    <View
      testID={props.testID}
      onMouseEnter={() => hover.set(true)}
      onMouseLeave={() => hover.set(false)}
      class="h-[26px] max-w-full flex-row items-center gap-1 rounded-full bg-fill-weak pl-2.5"
      classList={{ "pr-1": hover() || !platform.desktop, "pr-2.5": !hover() && platform.desktop }}
    >
      {props.children}
      <If when={props.onRemove && (hover() || !platform.desktop)}>
        <View role="button" accessibilityLabel="取消这条排队" onPress={props.onRemove} class="h-5 w-5 shrink-0 items-center justify-center rounded-full active:bg-fill">
          <Icon name="x" size={12} color={ink.subtitle} />
        </View>
      </If>
    </View>
  );
}

/** A3: queued messages as chips ("排队 1 · …") while the thread waits for its reset. */
export function LimitQueueChips(props: { store: Store }) {
  const s = props.store;
  return (
    <View testID="limit-queue" class="flex-row flex-wrap gap-1.5 px-3 pt-2.5">
      <Each of={s.queued()} key={(q: QueuedMessage) => q.id}>
        {(q, i) => (
          <QueueChip testID={`limit-queued:${i()}`} onRemove={q().taskResult ? undefined : () => void s.removeQueued(q().id)}>
            <Text class="min-w-0 max-w-[280px] shrink truncate text-xs font-medium text-subtitle">
              {q().taskResult ? "子任务结果 · 等待交给 agent" : [`排队 ${i() + 1}`, q().replyTo?.label, q().text].filter(Boolean).join(" · ")}
            </Text>
          </QueueChip>
        )}
      </Each>
    </View>
  );
}

/** The input's placeholder while the strip gates sends. */
export function limitPlaceholder(s: Store): string | null {
  if (!s.limits.gated()) return null;
  const n = s.queued().length;
  return s.limits.strip()?.kind === "scheduled" && n > 0 ? `现在发送会排在第 ${n + 1} 条` : "现在发送会排队，重置后按顺序发出";
}
