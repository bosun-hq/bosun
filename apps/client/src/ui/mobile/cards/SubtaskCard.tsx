// The subtask card on the iPhone (Mobile-Thread, Desktop-Subtask-States): the card stays where the parent agent created it and its
// state changes in place. Anatomy: series dot, "子任务 · machine · runtime", the state pill; the body; full-height 44pt
// pills; an "打开子会话" foot row with the run time. A control exists only when a signed command or a local view is behind
// it, exactly as on the desktop card: the model (`createSubtaskModel`) is the desktop card's own, so what a state offers,
// what it reads from the child and what it signs cannot drift apart. 重试 asks in a sheet before anything is signed (./SubtaskRetry).
import { PausedSubtaskControls } from "../../PausedActions";
import { signal, Text, View, type ViewRef } from "nsh";
import type { PressProps, RowHandle } from "../../decisionGuard";
import { hasSubtaskFilePatch, type SubtaskApproval, type SubtaskApprovalOptions } from "../../../data/subtask-records";
import type { SubtaskItem, ThreadId } from "../../../data/types";
import type { Store } from "../../../store";
import { ApprovalCommand } from "../../cards/ApprovalCommand";
import { commandTextClass } from "../../cards/MeasuredCommand";
import { PREVIEW_LINES } from "../../cards/approvalView";
import { createCommandLock } from "../../cards/commandLock";
import { VerifiedPlanBody } from "../../cards/VerifiedPlanBody";
import { DiffBlock, PlainCodeBlock } from "../../Code";
import { seriesColor } from "../../kit";
import { phoneCardMarkdown } from "../../markdown";
import { SafeMarkdown } from "../../SafeMarkdown";
import { openMessageLink } from "../../links";
import { approvalKey, createSubtaskModel, planModeLabels, SubtaskFileChangeBlock, subtaskLook } from "../../SubtaskCard";
import { Caption, CardBadge, CardButton, CardField, LinkRow, PhoneCard } from "./kit";
import { MobileWaitingQuestion } from "./QuestionCard";
import { MobileSubtaskApprovalLink, MobileSubtaskRetry } from "./SubtaskRetry";

/** What the thread page hands a card so it can leave for another page. Without it a card draws no "打开子会话" or "查看接单请求". */
export interface MobileCardOptions {
  openThread?: (id: ThreadId) => void;
  openIncomingTask?: (item: SubtaskItem) => void;
}

/** The child session of a subtask: the one the record names, else what the source resolves from the verified records. */
export async function subtaskChild(store: Store, item: SubtaskItem): Promise<ThreadId | undefined> {
  const named = item.childThreadId ?? store.summary()?.subtasks.find((task) => task.id === item.id)?.childThreadId;
  const parent = store.loadedId();
  if (!parent || parent !== store.selectedId()) return;
  if (!store.source.resolveSubtaskThread) return store.source.readOnlySubtasks ? undefined : named;
  const child = await store.source.resolveSubtaskThread(parent, item.id, { hydrate: true }).catch(() => undefined);
  if (parent !== store.loadedId() || parent !== store.selectedId()) return;
  if (child && (!named || named === child)) return child;
  store.heldNotice.set("子会话暂不可用，请在同步完成后重试。");
}

/** The plan a subtask asks to have approved: markdown, feedback, a button per offered mode, and a way back. */
function PlanReview(props: {
  itemId: string;
  review: () => Extract<SubtaskApproval, { kind: "plan_review" }>;
  disabled: () => boolean;
  /** The card's press protection (the buttons' handlers). */
  press: { press: (button: string, run: () => void, opts?: { row?: RowHandle; narrow?: boolean }) => PressProps; row: () => RowHandle };
  send: (review: SubtaskApproval, decision: "approve_once" | "decline", options?: SubtaskApprovalOptions) => void;
}) {
  const { itemId: id, review, disabled, press, send } = props;
  const draft = signal<{ key: string; text: string } | undefined>(undefined);
  const feedback = () => {
    const editing = draft();
    return editing?.key === approvalKey(review()) ? editing.text : "";
  };
  const decline = () => {
    if (disabled()) return;
    const text = feedback().trim();
    send(review(), "decline", text ? { feedback: text } : {});
  };
  const planRow = press.row();
  const declinePress = press.press("decline", decline, { row: planRow });
  const bodyKey = () => `${approvalKey(review())}|${review().markdown}`;
  const bodyVerifiedKey = signal<string | null>(null);
  const bodyLocked = () => !review().markdown.trim() || bodyVerifiedKey() !== bodyKey();
  return (
    <View class="gap-2" testID={`task-plan:${id}`}>
      <Text class="text-[13px] font-semibold text-title">计划确认</Text>
      <Each of={[bodyKey()]} key={(k) => k}>
        {(k) => {
          const key = k();
          return (
            <VerifiedPlanBody
              markdown={review().markdown}
              classes={phoneCardMarkdown}
              mobile
              testID={`task-plan-body:${id}`}
              onVerified={(ok) => {
                if (ok && key === bodyKey()) bodyVerifiedKey.set(key);
                else if (!ok && bodyVerifiedKey() === key) bodyVerifiedKey.set(null);
              }}
            />
          );
        }}
      </Each>
      <CardField testID={`task-plan-feedback:${id}`} label="修改意见" placeholder="填写修改意见" value={feedback()}
        onChange={(text) => draft.set({ key: approvalKey(review()), text })} onSubmit={decline} />
      <View ref={planRow.ref} onLayout={planRow.onLayout} class="gap-2">
        <Each of={review().modes} key={(mode) => mode}>
          {(mode) => {
            const md = mode();
            const modePress = press.press(`mode:${md}`, () => { if (!bodyLocked()) send(review(), "approve_once", { mode: md }); }, { row: planRow });
            return (
              <CardButton testID={`task-plan-mode:${id}:${md}`} variant="primary" label={`以「${planModeLabels[md]}」模式开始`}
                disabled={disabled() || bodyLocked() || !!feedback().trim()} press={modePress} />
            );
          }}
        </Each>
        <CardButton testID={`task-plan-decline:${id}`} label={feedback().trim() ? "继续修改" : "退回计划"} disabled={disabled()} press={declinePress} />
      </View>
    </View>
  );
}

function SubtaskCommandBox(props: {
  id: string;
  text: () => string;
  cmd: ReturnType<typeof createCommandLock>;
  unfolded: () => boolean;
}) {
  const { id, text, cmd, unfolded } = props;
  const { showFoldedPreview, previewText, stateKey, setWrapped, onRenderedFor, cue, clamped, toggle } = cmd;
  let boxRef: ViewRef | undefined;
  const viewportRef = () => boxRef;
  return (
    <>
      <View ref={(ref) => { boxRef = ref ?? undefined; }} testID={`command:${id}`} class="rounded-lg bg-fill-weak px-2.5 py-2">
        <If when={!showFoldedPreview()} else={
          <Text class="line-clamp-6 select-text font-mono text-[13px] leading-[18px] text-title">{previewText()}</Text>
        }>
          <Each of={[stateKey()]} key={(k) => k}>
            {(k) => {
              const onRendered = onRenderedFor(k());
              return (
                <ApprovalCommand
                  textClass={commandTextClass}
                  text={text()}
                  testID={`full-command:${id}`}
                  clampLines={unfolded() ? undefined : PREVIEW_LINES}
                  onClamp={unfolded() ? undefined : setWrapped}
                  onRendered={onRendered}
                  viewportRef={viewportRef}
                />
              );
            }}
          </Each>
        </If>
      </View>
      <If when={cue()}><Caption testID={`command-hidden:${id}`}>{cue()}</Caption></If>
      <If when={text() && clamped()}>
        <LinkRow testID={`fold:${id}`} label={unfolded() ? "收起" : "展开完整命令"} onPress={toggle} />
      </If>
    </>
  );
}

function MobileSubtaskApprovalToolView(props: {
  id: string;
  value: () => Extract<SubtaskApproval, { kind: "approval_request" }>;
  detailCmd: ReturnType<typeof createCommandLock>;
  detailUnfolded: () => boolean;
  decide: ReturnType<typeof createSubtaskModel>["decide"];
  approvalDisabled: (v: SubtaskApproval) => boolean;
  sendApproval: (v: SubtaskApproval, d: "approve_once" | "decline", o?: SubtaskApprovalOptions) => void;
}) {
  const { id, value, detailCmd, detailUnfolded, decide, approvalDisabled, sendApproval } = props;
  const { rowRef, onLayout } = decide;
  const hasFilePatch = () => hasSubtaskFilePatch(value());
  const approvePress = decide.press("approve", () => { if (hasFilePatch() || !detailCmd.locked()) sendApproval(value(), "approve_once"); });
  const declinePress = decide.press("decline", () => sendApproval(value(), "decline"), { narrow: true });
  return (
    <View class="gap-2">
      <If when={hasFilePatch()} else={<SubtaskCommandBox id={id} text={() => value().detail ?? ""} cmd={detailCmd} unfolded={detailUnfolded} />}>
        <SubtaskFileChangeBlock id={() => id} fileChange={() => value().fileChange!} mobile />
      </If>
      <View ref={rowRef} onLayout={onLayout} class="flex-row gap-2">
        <If when={value().approve}>
          <CardButton testID={`approve:${id}`} label="批准一次" variant="primary" grow
            disabled={approvalDisabled(value()) || (!hasFilePatch() && detailCmd.locked())} press={approvePress} />
        </If>
        <If when={value().decline}>
          <CardButton testID={`decline:${id}`} label="拒绝" grow disabled={approvalDisabled(value())} press={declinePress} />
        </If>
      </View>
    </View>
  );
}

export function MobileSubtaskCard(props: { item: () => SubtaskItem; store: Store; options?: MobileCardOptions }) {
  const { store, item, options } = props;
  const id = item().id;
  const m = createSubtaskModel(props);
  const { decide, approvalDisabled, sendApproval, sendAnswer, reply } = m;
  const openThread = options?.openThread;
  const openIncoming = options?.openIncomingTask;
  const canOpen = () => !!openThread && !store.readOnly() && (!store.source.readOnlySubtasks || !!item().childThreadId);
  const openChild = () => {
    void subtaskChild(store, item()).then((child) => { if (child) openThread?.(child); });
  };
  const link = (url: string) => {
    const child = /^bosun:\/\/thread\/([\w-]+)\/ref\/[A-Za-z0-9_-]{1,96}$/.exec(url)?.[1];
    if (child) void subtaskChild(store, item()).then(verified => {
      if (verified === child) openThread?.(child);
    });
  };
  // 查看 diff opens the desktop's diff panel; on the phone the diff is already in the card.
  const acts = () => m.acts().filter((a) => a.id !== "review");
  // The row of the actions a source that decides from the card shows is a row of its own: it is measured too.
  const actsRow = decide.row();
  const { ref: actsRowRef, onLayout: actsRowLayout } = actsRow;
  const waitingApproval = () => item().state === "waiting_approval";
  const detailUnfolded = () => store.card<boolean>(id, "subtaskApprovalUnfolded", false);
  const setUnfolded = (next: boolean) => store.setCard(id, { subtaskApprovalUnfolded: next });
  const currentToolApproval = () => {
    const value = m.currentApproval();
    return value?.kind === "approval_request" ? value : undefined;
  };
  const detailCmd = createCommandLock({
    active: () => waitingApproval() && !store.readOnly() && !!currentToolApproval() && !hasSubtaskFilePatch(currentToolApproval()),
    text: () => currentToolApproval()?.detail ?? "",
    identity: () => { const v = currentToolApproval(); return v ? approvalKey(v) : id; },
    unfolded: detailUnfolded,
    setUnfolded,
  });
  const fallbackCmd = createCommandLock({
    active: () => waitingApproval() && !store.readOnly() && !store.source.subtaskApproval && acts().some((a) => a.id === "approve"),
    text: () => item().command ?? "",
    identity: () => `${id}|${item().attempt ?? ""}|${item().state}`,
    unfolded: detailUnfolded,
    setUnfolded,
  });
  const stateBadge = <CardBadge testID={`subtask-state:${id}`} text={m.badgeText()} tone={m.look().tone} />;
  return (
    <PhoneCard
      testID={`subtask:${id}`}
      label={`子任务：${m.look().label}`}
      ring={m.look().ring}
      dot={seriesColor(m.target().runtime)}
      title={`子任务 · ${m.machine()} · ${m.target().runtime}`}
      badge={stateBadge}
      foot={m.look().foot && canOpen() ? { label: "打开子会话", meta: item().elapsed, onPress: openChild, testID: `open:${id}` } : null}
    >
      {/* Mobile-Thread's approval card goes straight to what it asks ("想在 … 执行："); the title is for the other states. */}
      <If when={!waitingApproval()}>
        <Text class="text-[15px] font-medium leading-[21px] text-title">{item().title}</Text>
      </If>

      <If when={waitingApproval()} else={
        <SafeMarkdown markdown={m.bodyText()} selectable classes={phoneCardMarkdown} renderCodeBlock={PlainCodeBlock}
          onLinkPress={({ url }) => (url.startsWith("bosun://") ? link(url) : openMessageLink(store, url))} />
      }>
        <If when={!store.source.subtaskApproval || store.readOnly()} else={
          <If when={m.currentApproval()} else={<Caption>正在同步子任务的审批请求。</Caption>}>
            {(review) => {
              const plan = () => { const v = review(); return v.kind === "plan_review" ? v : undefined; };
              return (
                <View class="gap-2">
                  <If when={plan()} else={
                    <MobileSubtaskApprovalToolView id={id} value={() => review() as Extract<SubtaskApproval, { kind: "approval_request" }>}
                      detailCmd={detailCmd} detailUnfolded={detailUnfolded} decide={decide} approvalDisabled={approvalDisabled} sendApproval={sendApproval} />
                  }>
                    {(value) => <PlanReview itemId={id} review={value} press={decide} disabled={() => approvalDisabled(value())} send={sendApproval} />}
                  </If>
                  <If when={m.approvalError()}><Caption tone="danger">未确认审批决定。请等待子任务同步。</Caption></If>
                </View>
              );
            }}
          </If>
        }>
          <View class="gap-2">
            <Text class="text-[15px] leading-[21px] text-title">{m.targetPlace() ? `想在 ${m.targetPlace()} 执行：` : "想执行命令："}</Text>
            <SubtaskCommandBox id={id} text={() => item().command ?? ""} cmd={fallbackCmd} unfolded={detailUnfolded} />
            <If when={item().reason}>{(r) => <Caption>{`原因：${r()}`}</Caption>}</If>
          </View>
        </If>
      </If>

      <If when={m.resultNote()}>{(note) => <Caption testID={`subtask-result-note:${id}`}>{note()}</Caption>}</If>

      <If when={m.dependencies().length > 0}>
        <View testID={`task-dependencies:${id}`} class="gap-1.5">
          <Caption>前置任务</Caption>
          <Each of={[...m.dependencies()]} key={(task) => task}>
            {(task) => {
              const dep = task();
              const row = () => m.dependency(dep);
              const state = () => row() ? subtaskLook[row()!.state] : undefined;
              return (
                <View testID={`task-dependency:${id}:${dep}`} class="flex-row items-center gap-2">
                  {/* A dependency without a known title is told by its place in the list, never by its task id. */}
                  <Text class="min-w-0 flex-1 truncate text-[15px] text-body">{row()?.title || `前置任务 ${[...m.dependencies()].indexOf(dep) + 1}`}</Text>
                  <CardBadge text={state()?.label ?? "状态未知"} tone={state()?.tone ?? "muted"} />
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={item().supersedes}>
        <Caption testID={`task-supersedes:${id}`}>{item().state === "blocked" ? "等待上一次尝试结束后发送。" : "替换了上一次尝试"}</Caption>
      </If>

      {/* The decision itself is signed on the target's request page (rule 3), so this is the card's primary action. */}
      <If when={store.incomingTasks && !store.readOnly() && openIncoming &&
        item().state === "pending_policy" && item().task && item().attempt}>
        <CardButton testID={`incoming-task-view:${id}`} label="查看接单请求" variant="primary"
          onPress={() => openIncoming?.(item())} />
      </If>

      <If when={m.canInspectContext() && store.source.subtaskContext}>
        <View class="items-start">
          <LinkRow testID={`task-context:${id}`} label={m.contextOpen() ? "收起带去的上下文" : "带去的上下文"} onPress={() => m.contextOpen.update((open) => !open)} />
          <If when={m.contextOpen()}>
            <If when={m.context()} else={<Caption>{m.contextLoading() ? "正在读取子会话…" : "还没有可验证的上下文记录。"}</Caption>}>
              {(sent) => (
                <View class="gap-1 self-stretch rounded-md bg-fill-weak p-2.5">
                  <View selectable><Text class="text-[13px] leading-[18px] text-body">{sent().text}</Text></View>
                  <Each of={[...sent().attachments.map((n) => `附件 · ${n}`), ...sent().refs.map((r) => `引用 · ${r}`)]} key="index">
                    {(line) => <Text class="text-[13px] text-body">{line()}</Text>}
                  </Each>
                  <Caption>未携带父对话历史</Caption>
                </View>
              )}
            </If>
          </If>
        </View>
      </If>

      <If when={item().state === "done" ? item().diff : undefined}>
        {(diff) => <DiffBlock testID={`diff:${id}`} diff={diff} note={item().note} />}
      </If>

      <If when={item().replies}>
        {(replies) => (
          <View class="gap-1 border-l-2 border-info-border pl-3">
            <Each of={replies()} key="index">
              {(r) => <Text class="text-[13px] leading-[18px] text-body">{`你回复：${r().refs?.length ? `${r().refs!.join("、")} · ` : ""}${r().text}`}</Text>}
            </Each>
          </View>
        )}
      </If>

      <If when={item().state === "waiting_input" && !store.readOnly()}>
        <View class="gap-2">
          {store.source.subtaskQuestion ? (
            <If when={m.questionView()} else={<Caption>正在等待同步子任务的提问。</Caption>}>
              {(question) => (
                <>
                  <MobileWaitingQuestion item={question} store={store} onAnswer={sendAnswer} disabled={m.sending() || store.connection() !== "connected"} />
                  <Caption>由你的设备签名发出，子任务能确认是你本人的回复</Caption>
                </>
              )}
            </If>
          ) : (
            <>
              <CardField testID={`reply-input:${id}`} label="回复子任务" placeholder="回复子任务" value={m.draft()}
                onChange={(value) => store.setReplyDraft(id, value)} onSubmit={reply} />
              <CardButton testID={`reply:${id}`} label="回复" variant="primary" disabled={!m.draft().trim()} onPress={reply} />
              <Caption>由你的设备签名发出，子任务能确认是你本人的回复</Caption>
            </>
          )}
          <If when={m.replyError()}>{(message) => <Caption tone="danger">{message()}</Caption>}</If>
        </View>
      </If>

      <If when={item().state !== "done" ? item().note : undefined}>
        {(n) => <Text testID={`subtask-note:${id}`} class="text-[13px] leading-[18px] text-helper">{n()}</Text>}
      </If>

      <MobileSubtaskRetry store={store} parent={m.controlParent} subtask={item} />
      <MobileSubtaskApprovalLink store={store} parent={m.controlParent} subtask={item} />
      <PausedSubtaskControls store={store} parent={m.controlParent} item={() => item().id} state={() => item().state} />

      <If when={acts().length > 0 || (item().state === "done" && item().tests)}>
        <View ref={actsRowRef} onLayout={actsRowLayout} class="flex-row items-center gap-2">
          <Each of={acts()} key={(a) => a.id}>
            {(a) => {
              const aid = a().id;
              const guarded = aid === "approve" || aid === "decline";
              const p = guarded ? decide.press(aid, () => { if (aid !== "approve" || !fallbackCmd.locked()) a().run(); }, { row: actsRow, narrow: aid === "decline" }) : undefined;
              return (
                <CardButton testID={`${aid}:${id}`} grow={acts().length > 1} label={a().label}
                  variant={a().variant === "primary" ? "primary" : "secondary"}
                  disabled={store.source.readOnly || (guarded && (decide.locked() || (aid === "approve" && fallbackCmd.locked())))}
                  press={p} onPress={guarded ? undefined : () => a().run()} />
              );
            }}
          </Each>
          <If when={item().state === "done" ? item().tests : undefined}>
            {(t) => <Text class="min-w-0 flex-1 text-[13px] text-success-fg">{t()}</Text>}
          </If>
        </View>
      </If>
    </PhoneCard>
  );
}
