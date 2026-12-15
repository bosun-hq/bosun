// Incoming task-admission inbox shared between desktop MachinesView and phone IncomingTasksScreen (protocol §8.6).
import { computed, effect, signal, Text, View } from "nsh";
import { Switch } from "nsh/base";
import { incomingReviewKey, type IncomingTaskEntry, type TaskDecision } from "../data/incoming-tasks";
import { INCOMING_NO_REMEMBER, incomingProfileView } from "../data/native-profiles";
import { runtimeNames } from "../data/runtime-labels";
import { projectLabel } from "../projects/label";
import type { Store } from "../store";
import { decisionGuard, type PressProps } from "./decisionGuard";
import { nextIncomingTickMs, offerBadge, offerMetaLine, offerNotes, partitionIncomingEntries } from "./incomingTasksModel";
import { Badge, Button, TaskCard } from "./kit";
import { createLoadPhase } from "./loadState";
import { CardBadge, CardButton, PhoneCard } from "./mobile/cards/kit";
import { PillButton } from "./mobile/kit";
import { SwitchControl } from "./mobile/settings/parts";

export function useIncomingClock(inbox: Store["incomingTasks"], readNow: () => number = Date.now, countdown = true) {
  const now = signal(readNow());
  effect(() => {
    if (!inbox) return;
    const delay = nextIncomingTickMs(inbox.entries(), Math.max(now(), readNow()), countdown);
    if (delay === null) return;
    const timer = setTimeout(() => now.set(readNow()), delay);
    return () => clearTimeout(timer);
  });
  return now;
}

export function IncomingTasks(props: {
  store: Store;
  inbox: Store["incomingTasks"];
  mobile?: boolean;
  now?: () => number;
  devices?: readonly { id: string; name: string; current?: boolean }[];
}) {
  const { store, inbox, devices } = props;
  const mobile = !!props.mobile;
  const now = useIncomingClock(inbox, props.now ?? Date.now, mobile);
  const data = computed(() => {
    const focus = store.incomingFocus();
    const { pending, history } = inbox ? partitionIncomingEntries(inbox.entries(), focus, now()) : { pending: [], history: [] };
    return { focus, pendingCount: pending.length, historyCount: history.length, items: [...pending, ...history] };
  });
  const showAll = () => (mobile ? store.clearIncomingFocus() : store.openMachines());
  return (
    <View testID="incoming-tasks" class={mobile ? "gap-3" : "gap-2"}>
      {!mobile && <Text class="text-sm font-medium text-title">接单请求</Text>}
      <If when={data().items.length === 0}>
        <Text testID="incoming-tasks-empty" class={mobile ? "py-12 text-center text-sm leading-5 text-description" : "text-xs text-description"}>
          {data().focus ? "此尝试没有接单请求。" : mobile ? "没有待处理的接单请求" : "没有接单请求。"}
        </Text>
      </If>
      <Each of={data().items} key={(e) => incomingReviewKey(e.request)}>
        {(entry, index) => <>
          {mobile && <If when={!data().focus && data().historyCount > 0 && index() === data().pendingCount}>
            <Text class="pt-1 text-xs font-medium leading-4 text-subtitle">{`已处理与过期 · ${data().historyCount}`}</Text>
          </If>}
          <IncomingTaskCard entry={entry} now={now} store={store} inbox={inbox!} mobile={mobile} devices={devices} />
        </>}
      </Each>
      <If when={data().focus}>
        {mobile
          ? <PillButton testID="incoming-show-all" label="查看全部接单请求" onPress={showAll} />
          : <View class="items-start"><Button testID="incoming-show-all" label="查看全部接单请求" variant="tertiary" compact onPress={showAll} /></View>}
      </If>
    </View>
  );
}

const noteClass = (mobile: boolean, tone: "description" | "warning") =>
  mobile ? (tone === "warning" ? "text-[13px] leading-[18px] text-warning-fg" : "text-[13px] leading-[18px] text-description") : "text-xs text-description";

function makeDecisionBtn(mobile: boolean, testID: string, label: string, variant: "primary" | "secondary", disabled: () => boolean, press: PressProps) {
  return mobile
    ? <CardButton testID={testID} label={label} variant={variant} grow disabled={disabled()} press={press} />
    : <Button testID={testID} label={label} variant={variant} disabled={disabled()} press={press} />;
}

function IncomingTaskCard(props: {
  entry: () => IncomingTaskEntry;
  now: () => number;
  store: Store;
  inbox: NonNullable<Store["incomingTasks"]>;
  mobile: boolean;
  devices?: readonly { id: string; name: string; current?: boolean }[];
}) {
  const { store, mobile, inbox, entry: readEntry, now: readNow, devices } = props;
  const request = readEntry().request;
  const id = `${request.target}:${request.attempt}`;
  const remember = signal(false);
  const sendingPhase = createLoadPhase(() => inbox.status(request) === "sending");
  const vm = computed(() => {
    const entry = readEntry(), t = readNow();
    const pending = entry.state === "pending" && request.expiresAt > t;
    const avail = pending ? inbox.availability(request) : { ready: false, remember: false };
    const source = store.machineLabel(request.source), target = store.machineLabel(request.target);
    const project = projectLabel({ machineId: request.target, project: request.project, path: "" }, store.registeredProjects());
    return {
      pending, ready: avail.ready, canRemember: avail.remember,
      ring: (pending ? "warning" : "neutral") as "warning" | "neutral",
      label: `接单请求：${source} 到 ${target}`,
      route: `${source} → ${target}`,
      rememberText: `在 ${target} 上记住对 ${source} 的决定`,
      badge: offerBadge(entry, pending),
      meta: offerMetaLine(request, {
        projectName: project, runtimeName: mobile ? undefined : runtimeNames[request.runtime],
        target: store.machine(request.target), resolved: entry.state === "resolved", pending, now: t,
        withdrawn: entry.state === "expired" && entry.withdrawn === true,
      }),
      // A request that names a profile says who asks, what the profile means on this machine, and that the decision is once only.
      profile: request.profile !== undefined ? incomingProfileView({ source, target, profile: request.profile }) : undefined,
      notes: offerNotes({
        id, entry, pending, ready: avail.ready, status: inbox.status(request), slowSending: sendingPhase() === "slow",
        readOnly: store.source.readOnly === true,
        online: store.connection() === "connected" && store.source.connection() === "connected",
        focusValid: store.incomingFocusValid(), targetName: target, now: t, devices, machines: store.machines(),
      }),
    };
  });
  effect(() => { if (!vm().ready || !vm().canRemember) remember.set(false); });
  const decide = decisionGuard({ key: () => `incoming-card|${mobile ? "mobile" : "desktop"}|${incomingReviewKey(request)}|${vm().pending}|${vm().ready}` });
  const { rowRef, onLayout } = decide;
  const disabled = () => decide.locked() || !vm().ready || (remember() && !vm().canRemember);
  const press = (decision: TaskDecision) => decide.press(decision, () => void inbox.decide(request, decision, remember()), decision === "decline" ? { narrow: true } : undefined);
  const acceptPress = press("accept"), declinePress = press("decline");
  const setRemember = remember.set;
  const BadgeView = mobile ? CardBadge : Badge;
  const badge = <BadgeView testID={`incoming-badge:${id}`} text={vm().badge.text} tone={vm().badge.tone} />;
  const tid = `incoming-task:${id}`;
  const cardTitle = request.profile !== undefined ? `接单请求 · ${runtimeNames[request.runtime]} 执行配置` : `接单请求 · ${runtimeNames[request.runtime]}`;
  const body = <>
    <View selectable><Text class={mobile ? "text-[15px] font-medium leading-[21px] text-title" : "text-sm text-title"}>{request.textPreview}</Text></View>
    {mobile && <Text testID={`incoming-route:${id}`} class="text-[13px] leading-[18px] text-subtitle">{vm().route}</Text>}
    <Text testID={`incoming-meta:${id}`} class={mobile ? "text-[13px] leading-[18px] text-description" : "text-xs text-description"}>{vm().meta}</Text>
    <If when={vm().profile}>
      {(view) => (
        <View testID={`incoming-profile:${id}`} class="gap-1">
          <Text class={mobile ? "text-[13px] font-medium leading-[18px] text-title" : "text-xs font-medium text-title"}>{view().title}</Text>
          <Each of={view().statement}>
            {(line) => <Text class={mobile ? "text-[13px] leading-[18px] text-description" : "text-xs leading-4 text-description"}>{`· ${line()}`}</Text>}
          </Each>
          <If when={vm().pending}>
            <Text testID={`incoming-profile-once:${id}`} class={mobile ? "text-[13px] leading-[18px] text-subtitle" : "text-xs leading-4 text-subtitle"}>{view().footer}</Text>
          </If>
        </View>
      )}
    </If>
    <If when={vm().pending && !store.source.readOnly}>
      {() => {
        const acceptBtn = makeDecisionBtn(mobile, `incoming-accept:${id}`, vm().profile?.accept ?? "接单", "primary", disabled, acceptPress);
        const declineBtn = makeDecisionBtn(mobile, `incoming-decline:${id}`, vm().profile?.decline ?? "拒绝", "secondary", disabled, declinePress);
        return <>
          <If when={vm().profile && vm().ready}>
            <Text testID={`incoming-no-remember:${id}`} class={mobile ? "text-[13px] leading-[18px] text-description" : "text-xs text-description"}>{INCOMING_NO_REMEMBER}</Text>
          </If>
          <If when={vm().canRemember && !vm().profile}>
            <View class={mobile ? "flex-row items-center gap-3" : "flex-row-reverse items-center gap-2"}>
              <Text class={mobile ? "min-w-0 flex-1 text-[13px] leading-[18px] text-subtitle" : "flex-1 text-xs text-description"}>{vm().rememberText}</Text>
              {mobile
                ? <SwitchControl testID={`incoming-remember:${id}`} label="记住此来源的决定" checked={remember()} disabled={!vm().ready} onChange={setRemember} />
                : <Switch testID={`incoming-remember:${id}`} accessibilityLabel="记住此来源的决定"
                    checked={remember()} disabled={!vm().ready} onChange={({ checked }) => setRemember(checked)}
                    trackClass="h-5 w-9 justify-center rounded-full bg-fill-strong checked:bg-primary disabled:opacity-40"
                    thumbClass="ml-0.5 h-4 w-4 rounded-full bg-surface checked:translate-x-4" />}
            </View>
          </If>
          <View ref={rowRef} onLayout={onLayout} class={mobile ? "flex-row flex-wrap gap-2" : "flex-row items-center gap-2"}>
            {acceptBtn}
            {declineBtn}
          </View>
        </>;
      }}
    </If>
    <Each of={vm().notes} key={(n) => n.testID}>
      {(n) => {
        const noteId = n().testID;
        return <Text testID={noteId} class={noteClass(mobile, n().tone)}>{n().text}</Text>;
      }}
    </Each>
  </>;
  return mobile ? (
    <PhoneCard testID={tid} label={vm().label} ring={vm().ring} icon="shield" title={cardTitle} badge={badge}>{body}</PhoneCard>
  ) : (
    <TaskCard testID={tid} ring={vm().ring}
      header={<Text class="min-w-0 flex-1 truncate text-[13px] text-subtitle">{vm().route}</Text>}
      badge={badge}>{body}</TaskCard>
  );
}
