// 计划确认 (#99 `plan_review`, Claude ExitPlanMode): read the plan, then start it in a mode or send
// it back with feedback. Typing feedback makes the choice "继续修改". The machine narrows the mode
// to the thread's cap; the card only offers the item's bound `modes`.
import { signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type { PlanItem, PlanReviewItem } from "../../data/types";
import type { Store } from "../../store";
import { decisionGuard } from "../decisionGuard";
import { Badge, Button, Icon, ink, TaskCard } from "../kit";
import { byRank, defaultMode, type Mode } from "../../data/modes";
import { Origin } from "./parts";
import { cardMarkdown } from "../markdown";
import { MODE_DESCRIPTION } from "../mobile/modeSheetModel";
import { PERMISSION_OF } from "../../data/modes";
import { VerifiedPlanBody } from "./VerifiedPlanBody";
import { cardFocus } from "../waitingWalk";

/** The mode 开始执行 uses, and the other offered modes: ranked by permission, not by the request's order. */
export function planModes(item: PlanReviewItem) {
  const primary = defaultMode(item.modes, item.currentMode);
  return { primary, others: byRank(item.modes).filter((m) => m !== primary) };
}

export const planModeDescription = (mode: Mode) => MODE_DESCRIPTION[PERMISSION_OF[mode]];

export function planDecisionKey(item: PlanReviewItem): string {
  return JSON.stringify([item.id, item.state, item.decisionBinding?.request, item.decisionBinding?.bind]);
}

export function planReviewBadge(item: PlanReviewItem, historical: boolean): string {
  if (historical) return "历史计划";
  switch (item.state) {
    case "waiting": return "等你确认";
    case "approved": return "已开始";
    case "declined": return "已退回";
    case "cancelled": return "已取消";
  }
}

export function planReviewResult(item: PlanReviewItem, historical: boolean): string {
  if (historical) return "这是只读计划记录";
  if (item.state !== "cancelled") return item.resolution ?? "";
  if (item.cancelReason === "superseded" || item.cancelReason === "plan_changed") return "计划已更改，请查看新的计划。";
  if (item.cancelReason === "runtime_restarted") return "运行时已重启。请让智能体重新提交计划。";
  return "这份计划已不能确认。";
}

function decidePlan(s: Store, item: PlanReviewItem, decision: Parameters<Store["reviewPlan"]>[1]) {
  if (!s.claimDecision(item.id)) return;
  s.setCard(item.id, { menu: false, error: "" });
  void s.reviewPlan(item.id, decision, item.decisionBinding)
    .then(() => s.clearCard(item.id), () => s.setCard(item.id, { error: "无法确认处理结果。请查看当前计划的状态。" }))
    .finally(() => s.releaseDecision(item.id));
}

/** 开始执行 / 以「…」模式开始: starts the plan in a mode the item offers; the store signs and sends it. */
export function startPlan(s: Store, item: PlanReviewItem, mode: Mode): void {
  if (!item.modes.includes(mode) || s.card<string>(item.id, "feedback", "").trim()) return;
  decidePlan(s, item, { start: true, mode });
}

/** 继续修改: sends the typed feedback back. */
export function revisePlan(s: Store, item: PlanReviewItem): void {
  const text = s.card<string>(item.id, "feedback", "").trim();
  if (text) decidePlan(s, item, { start: false, feedback: text });
}

export function PlanReviewCard(props: { item: () => PlanReviewItem; store: Store }) {
  const s = props.store;
  const id = () => props.item().id;
  const waiting = () => props.item().state === "waiting";
  const historical = () => waiting() && s.approvalReadOnly();
  const feedback = () => s.card<string>(id(), "feedback", "");
  const menu = () => s.card<boolean>(id(), "menu", false);
  const primary = () => planModes(props.item()).primary;
  const others = () => planModes(props.item()).others;
  // 开始执行, the modes and 继续修改 decide the plan: pressed down and released on the same button of this plan, after the card has settled.
  const guard = decisionGuard({ key: () => planDecisionKey(props.item()) });
  const bodyKey = () => `${planDecisionKey(props.item())}|${props.item().markdown ?? ""}|${props.item().title ?? ""}|${(props.item().steps ?? []).join("\n")}`;
  const hasPlanText = () => !!(props.item().markdown?.trim() || props.item().title?.trim() || props.item().steps?.some((step) => step.trim()));
  const bodyVerifiedKey = signal<string | null>(null);
  const bodyLocked = () => !hasPlanText() || bodyVerifiedKey() !== bodyKey();
  const disabled = () => guard.locked() || s.deciding(id());
  const start = (mode: Mode) => { if (!bodyLocked()) startPlan(s, props.item(), mode); };
  const revise = () => { if (!disabled()) revisePlan(s, props.item()); };
  return (
    <TaskCard
      testID={`plan-review:${id()}`}
      focusRequest={waiting() ? cardFocus(s, id) : undefined}
      label="计划确认"
      ring={waiting() && !historical() ? "info" : "neutral"}
      icon="list"
      header={<Origin what="计划" machine={s.machineLabel(props.item().machine)} runtime={props.item().runtime} />}
      badge={
        <Badge
          text={planReviewBadge(props.item(), historical())}
          tone={waiting() && !historical() ? "info" : props.item().state === "approved" ? "success" : "muted"}
        />
      }
    >
      <Each of={[bodyKey()]} key={(k) => k}>
        {(k) => (
          <View class="rounded-xl bg-fill-weak px-3.5 py-3" testID={`plan-body:${id()}`}>
            <VerifiedPlanBody
              markdown={props.item().markdown}
              title={props.item().title}
              steps={props.item().steps}
              classes={cardMarkdown}
              testID={`plan-body-content:${id()}`}
              onVerified={(ok) => {
                if (ok && k() === bodyKey()) bodyVerifiedKey.set(k());
                else if (!ok && bodyVerifiedKey() === k()) bodyVerifiedKey.set(null);
              }}
            />
          </View>
        )}
      </Each>
      <If
        when={waiting() && !historical()}
        else={
          <View class="gap-1">
            <Text testID={`plan-result:${id()}`} class="text-xs text-helper">
              {planReviewResult(props.item(), historical())}
            </Text>
            <If when={props.item().feedback}>{(f) => <Text class="text-[13px] text-subtitle">{`你的修改意见：${f()}`}</Text>}</If>
          </View>
        }
      >
        <View class="h-9 flex-row items-center rounded-[10px] border border-border px-3">
          <Input
            testID={`plan-feedback:${id()}`}
            accessibilityLabel="修改意见"
            placeholder="要改哪里？写了就是「继续修改」"
            value={feedback()}
            onChange={({ value }) => s.setCard(id(), { feedback: value })}
            onSubmit={revise}
            class="flex-1 text-[13px] text-body placeholder:text-helper"
          />
        </View>
        <View ref={guard.rowRef} onLayout={guard.onLayout} class="flex-row items-center gap-2">
          <Button
            testID={`plan-start:${id()}`}
            label="开始执行"
            variant="primary"
            disabled={!!feedback().trim() || !primary() || disabled() || bodyLocked()}
            press={guard.press("start", () => {
              const m = primary();
              if (m) start(m);
            })}
          />
          <If when={others().length > 0}><Button
            testID={`plan-mode:${id()}`}
            label={`以「${primary() ?? props.item().currentMode}」模式开始`}
            variant="tertiary"
            trailing="chevronDown"
            disabled={!!feedback().trim() || s.deciding(id()) || bodyLocked()}
            onPress={() => s.setCard(id(), { menu: !menu() })}
          /></If>
          <View class="flex-1" />
          <Button testID={`plan-revise:${id()}`} label="继续修改" disabled={!feedback().trim() || disabled()}
            press={guard.press("revise", () => revisePlan(s, props.item()))} />
        </View>
        <If when={s.card<string>(id(), "error", "")}>
          {(error) => <Text role="alert" class="text-xs text-danger">{error()}</Text>}
        </If>
        <If when={menu()}>
          <View role="menu" class="w-[260px] gap-0.5 rounded-xl border border-hairline bg-surface p-1.5 shadow-md">
            <Each of={others()} key={(m) => m}>
              {(m) => (
                <View role="menuitem" testID={`plan-start-mode:${id()}:${m()}`} disabled={disabled() || bodyLocked() || !!feedback().trim()} {...guard.press(`mode:${m()}`, () => start(m()))}
                  class="rounded-lg px-2.5 py-2 active:bg-fill-weak" classList={{ "opacity-[.45]": guard.locked() || bodyLocked() }}>
                  <Text class="text-sm font-medium text-title">{`以「${m()}」模式开始`}</Text>
                  <Text class="text-xs text-description">{planModeDescription(m())}</Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </If>
    </TaskCard>
  );
}

/** 待办 · 2 / 4: the agent's own to-do list (`plan`). */
export function PlanCard(props: { item: () => PlanItem }) {
  const done = () => props.item().steps.filter((x) => x.status === "completed").length;
  const total = () => props.item().steps.length;
  return (
    <View testID={`plan:${props.item().id}`} class="gap-1.5 rounded-2xl border border-hairline bg-surface px-4 py-3 shadow-xs">
      <View class="flex-row items-center gap-2">
        <Text class="text-sm font-semibold text-title">{`待办 · ${done()} / ${total()}`}</Text>
        <View class="h-1 flex-1 overflow-hidden rounded-sm bg-fill">
          <View class="h-1 rounded-sm bg-success" style={{ width: `${total() ? Math.round((done() / total()) * 100) : 0}%` }} />
        </View>
      </View>
      <Each of={props.item().steps} key="index">
        {(step) => (
          <View class="flex-row items-center gap-2">
            <If when={step().status === "completed"}>
              <Icon name="check" size={14} color={ink.successFg} />
            </If>
            <If when={step().status === "running"}>
              <View class="animate-spin">
                <Icon name="spinner" size={14} color={ink.infoFg} />
              </View>
            </If>
            <If when={step().status === "pending"}>
              <View class="h-3.5 w-3.5 rounded-full border-[1.5px] border-border" />
            </If>
            <Text
              class="text-[13px]"
              classList={{
                "text-description": step().status === "completed",
                "font-medium text-title": step().status === "running",
                "text-subtitle": step().status === "pending",
              }}
            >
              {step().text}
            </Text>
          </View>
        )}
      </Each>
    </View>
  );
}
