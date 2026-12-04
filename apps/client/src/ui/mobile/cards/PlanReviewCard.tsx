// 计划确认 on the iPhone: read the plan, then start it in a mode or send it back with feedback (typing feedback makes the
// choice 继续修改). The machine narrows the mode to the thread's cap; only the item's bound modes are offered, and the
// store signs the decision with this device's key (`reviewPlan`).
import { signal, Text, token, View } from "nsh";
import type { PlanReviewItem } from "../../../data/types";
import type { Store } from "../../../store";
import { Icon } from "../../kit";
import { planDecisionKey, planModeDescription, planModes, planReviewBadge, planReviewResult, revisePlan, startPlan } from "../../cards/PlanReviewCard";
import { VerifiedPlanBody } from "../../cards/VerifiedPlanBody";
import { phoneCardMarkdown } from "../../markdown";
import { decisionGuard } from "../../decisionGuard";
import { touch } from "../touch";
import { Caption, CardBadge, CardButton, CardField, PhoneCard } from "./kit";

/** The plan in its box: the title and the numbered steps. */
export function PlanBox(props: { title: string; steps: readonly string[] }) {
  return (
    <View class="rounded-xl bg-fill-weak px-3.5 py-3">
      <Text class="text-[15px] font-semibold leading-[22px] text-title">{props.title}</Text>
      <Each of={props.steps} key="index">
        {(step, k) => (
          <View class="flex-row gap-1.5">
            <Text class="w-5 text-[15px] leading-[22px] text-description">{`${k() + 1}.`}</Text>
            <Text class="min-w-0 flex-1 text-[15px] leading-[22px] text-body">{step()}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

export function MobilePlanReviewCard(props: { item: () => PlanReviewItem; store: Store }) {
  const s = props.store;
  const id = () => props.item().id;
  const waiting = () => props.item().state === "waiting";
  const historical = () => waiting() && s.approvalReadOnly();
  const open = () => waiting() && !historical();
  const feedback = () => s.card<string>(id(), "feedback", "");
  const menu = () => s.card<boolean>(id(), "menu", false);
  const modes = () => planModes(props.item());
  // 开始执行, the modes and 继续修改 decide the plan: pressed down and released on the same button of this plan, after the card has settled.
  const guard = decisionGuard({ key: () => planDecisionKey(props.item()) });
  const bodyKey = () => `${planDecisionKey(props.item())}|${props.item().markdown ?? ""}|${props.item().title ?? ""}|${(props.item().steps ?? []).join("\n")}`;
  const hasPlanText = () => !!(props.item().markdown?.trim() || props.item().title?.trim() || props.item().steps?.some((step) => step.trim()));
  const bodyVerifiedKey = signal<string | null>(null);
  const bodyLocked = () => !hasPlanText() || bodyVerifiedKey() !== bodyKey();
  const disabled = () => guard.locked() || s.deciding(id());
  return (
    <PhoneCard
      testID={`plan-review:${id()}`}
      label="计划确认"
      ring={open() ? "info" : "neutral"}
      icon="list"
      title={["计划", props.item().runtime].filter(Boolean).join(" · ")}
      badge={<CardBadge large text={planReviewBadge(props.item(), historical())}
        tone={open() ? "info" : props.item().state === "approved" ? "success" : "muted"} />}
    >
      <Each of={[bodyKey()]} key={(k) => k}>
        {(k) => (
          <View class="rounded-xl bg-fill-weak px-3.5 py-3" testID={`plan-body:${id()}`}>
            <VerifiedPlanBody
              markdown={props.item().markdown}
              title={props.item().markdown ? undefined : props.item().title}
              steps={props.item().markdown ? undefined : props.item().steps}
              classes={phoneCardMarkdown}
              mobile
              testID={`plan-body-content:${id()}`}
              onVerified={(ok) => {
                if (ok && k() === bodyKey()) bodyVerifiedKey.set(k());
                else if (!ok && bodyVerifiedKey() === k()) bodyVerifiedKey.set(null);
              }}
            />
          </View>
        )}
      </Each>
      <If when={open()} else={
        <View class="gap-1">
          <Text testID={`plan-result:${id()}`} class="text-[13px] leading-[18px] text-helper">{planReviewResult(props.item(), historical())}</Text>
          <If when={props.item().feedback}>{(f) => <Text class="text-[13px] leading-[18px] text-subtitle">{`你的修改意见：${f()}`}</Text>}</If>
        </View>
      }>
        <CardField testID={`plan-feedback:${id()}`} label="修改意见" placeholder="要改哪里？写了就是「继续修改」" value={feedback()}
          onChange={(value) => s.setCard(id(), { feedback: value })} onSubmit={() => { if (!disabled()) revisePlan(s, props.item()); }} />
        <View ref={guard.rowRef} onLayout={guard.onLayout} class="flex-row gap-2">
          <CardButton testID={`plan-start:${id()}`} label="开始执行" variant="primary" grow disabled={!!feedback().trim() || !modes().primary || disabled() || bodyLocked()}
            press={guard.press("start", () => { const m = modes().primary; if (m && !bodyLocked()) startPlan(s, props.item(), m); })} />
          <CardButton testID={`plan-revise:${id()}`} label="继续修改" grow disabled={!feedback().trim() || disabled()}
            press={guard.press("revise", () => revisePlan(s, props.item()))} />
        </View>
        <If when={s.card<string>(id(), "error", "")}>
          {(error) => <Caption tone="danger">{error()}</Caption>}
        </If>
        <If when={modes().others.length > 0}>
          <View ref={touch(`plan-mode:${id()}`)} role="button" testID={`plan-mode:${id()}`}
            accessibilityLabel={`以「${modes().primary ?? props.item().currentMode}」模式开始`} accessibilityState={{ expanded: menu() }}
            disabled={!!feedback().trim() || s.deciding(id()) || bodyLocked()}
            onPress={() => s.setCard(id(), { menu: !menu() })} class="flex-row items-center gap-1.5 active:opacity-60" style={{ minHeight: 44 }}>
            <Text class="text-[15px] text-subtitle">{`以「${modes().primary ?? props.item().currentMode}」模式开始`}</Text>
            <Icon name="chevronDown" size={14} color={token("subtitle")} />
          </View>
          <If when={menu()}>
            <View role="menu" class="overflow-hidden rounded-xl border border-hairline bg-surface">
              <Each of={modes().others} key={(m) => m}>
                {(m) => (
                  <View ref={touch(`plan-start-mode:${id()}:${m()}`)} role="menuitem" testID={`plan-start-mode:${id()}:${m()}`}
                    accessibilityLabel={`以「${m()}」模式开始`} disabled={disabled() || bodyLocked() || !!feedback().trim()} {...guard.press(`mode:${m()}`, () => { if (!bodyLocked()) startPlan(s, props.item(), m()); })}
                    class="justify-center px-3.5 py-2 active:bg-fill-weak" classList={{ "opacity-[.45]": guard.locked() || bodyLocked() }} style={{ minHeight: 56 }}>
                    <Text class="text-[15px] font-medium text-title">{`以「${m()}」模式开始`}</Text>
                    <Caption>{planModeDescription(m())}</Caption>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </If>
      </If>
    </PhoneCard>
  );
}
