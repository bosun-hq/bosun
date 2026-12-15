// A decided approval: one quiet row that takes the card's place in the transcript. A shield in the tone of the answer
// (allowed, denied, cancelled, withdrawn), a sentence around the tool chip ("你批准了 [运行 git log]（本会话）"), the
// time at the right and a chevron that opens the reason and the exact action the answer was about. The details mount
// only when opened. 撤销 stays where the record made a rule the source can revoke; what the person wrote when declining
// stays visible. The same row is the subagent card's decided approval (`compact`).
import { Scroll, Text, token, View } from "nsh";
import { asGroup } from "../a11y";
import { networkApprovalLines } from "../../data/network-approval";
import type { ApprovalItem } from "../../data/types";
import type { Store } from "../../store";
import { DiffBlock } from "../Code";
import { decisionGuard } from "../decisionGuard";
import { Button } from "../kit";
import { approvalReceipt, approvalResult, canRevokeApproval, receiptSentence, revokeApproval, wholeSummary } from "./approvalView";
import { ExactRows } from "./ExactRows";
import { disclosure, DisclosureArrow } from "./CardMotion";
import { ShieldGlyph, ToolChip } from "./parts";

/** The exact action a decision was about, as mono text that scrolls past this height. */
const DETAIL_MAX = "max-h-[240px]";

export function ExactAction(props: { item: ApprovalItem; mobile?: boolean }) {
  const item = props.item;
  const kind = item.type ?? "command";
  if (item.exact) return <ExactRows testID={`receipt-action:${item.id}`} sections={() => item.exact!.sections} mobile={props.mobile} />;
  return (
    <>
      <If when={kind === "command" && item.command}>
        <View testID={`receipt-action:${item.id}`} class="rounded-lg bg-fill-weak px-2.5 py-2">
          <Text class="select-text font-mono text-xs leading-[18px] text-title">{item.command}</Text>
        </View>
      </If>
      <If when={kind === "file_change"}>
        <Scroll testID={`receipt-action:${item.id}`} class={DETAIL_MAX} contentClass="gap-2">
          <If when={item.diffs?.length} else={<If when={item.diff}>{(d) => <DiffBlock diff={d} />}</If>}>
            <Each of={item.diffs ?? []} key={(change) => change.index}>
              {(change) => <DiffBlock diff={() => change().diff} />}
            </Each>
          </If>
        </Scroll>
      </If>
      <If when={kind === "network"}>
        <View testID={`receipt-action:${item.id}`} class="gap-0.5">
          <Each of={networkApprovalLines(item)} key="index">
            {(line) => <Text class="select-text font-mono text-xs text-description">{line()}</Text>}
          </Each>
        </View>
      </If>
      <If when={kind === "tool" && item.tool?.args.length ? item.tool : undefined}>
        {(tool) => (
          <Scroll testID={`receipt-action:${item.id}`} class={`${DETAIL_MAX} rounded-lg bg-fill-weak`} contentClass="gap-1 px-2.5 py-2">
            <Each of={tool().args} key="index">
              {(row) => (
                <View accessible accessibilityLabel={`${row()[0]}：${row()[1]}`} class="flex-row gap-3">
                  <Text class="min-w-10 shrink-0 text-xs text-description">{row()[0]}</Text>
                  <Text class="flex-1 select-text font-mono text-xs leading-5 text-title">{row()[1]}</Text>
                </View>
              )}
            </Each>
          </Scroll>
        )}
      </If>
    </>
  );
}

export function ApprovalReceipt(props: {
  item: () => ApprovalItem;
  store: Store;
  /** The test ids: `${root}:${id}` for the row, `${result}:${id}` for its details line. */
  ids?: { root: string; result: string };
  /** Inside a subagent's card: no side padding. */
  compact?: boolean;
  /** Already nested under the tool call. The exact action remains in the disclosure. */
  inCall?: boolean;
}) {
  const s = props.store;
  const id = () => props.item().id;
  const ids = () => props.ids ?? { root: "approval", result: "approval-result" };
  const receipt = () => approvalReceipt(s, props.item());
  const open = () => s.card<boolean>(id(), "receiptOpen", false);
  const details = disclosure(open, () => `${s.loadedId()}:${id()}`);
  const toggle = () => s.setCard(id(), { receiptOpen: !open() });
  const revoked = () => s.card<boolean>(id(), "revoked", false);
  const revokeFailed = () => s.card<boolean>(id(), "revokeFailed", false);
  // 撤销 shows where the decision just was: it waits like a decision does (and again when the row changes state).
  const revoke = decisionGuard({ key: () => `revoke|${id()}|${props.item().state}` });
  const reason = () => props.item().reason;
  const cancellation = () => props.item().cancellation;
  return (
    <View {...asGroup} ref={details.ref} testID={`${ids().root}:${id()}`} accessibilityLabel={receiptSentence(receipt())} class="gap-1 py-1.5" classList={{ "px-1": !props.compact }}>
      <View ref={revoke.rowRef} onLayout={revoke.onLayout} class="min-h-6 flex-row items-center gap-1.5">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5" onPress={toggle}>
          <ShieldGlyph tone={receipt().tone} />
          <View class="min-w-0 flex-1 flex-row items-center gap-x-1.5 gap-y-0.5" classList={{ "flex-wrap": !!wholeSummary(props.item()) }}>
            <If when={receipt().lead}><Text testID={`receipt-lead:${id()}`} class="text-[13px] text-subtitle">{receipt().lead}</Text></If>
            <If when={!props.inCall}><ToolChip testID={`receipt-tool:${id()}`} text={receipt().chip} whole={wholeSummary(props.item())} /></If>
            <If when={receipt().trail}><Text testID={`receipt-trail:${id()}`} class="text-[13px] text-subtitle">{receipt().trail}</Text></If>
          </View>
        </View>
        <If when={canRevokeApproval(s, props.item())}>
          <Button testID={`revoke:${id()}`} label="撤销" variant="tertiary" compact disabled={revoke.locked()}
            press={revoke.press("revoke", () => void revokeApproval(s, props.item()))} />
        </If>
        <If when={revoked()}><Text testID={`revoked:${id()}`} class="text-xs text-helper">已撤销</Text></If>
        <If when={revokeFailed()}><Text class="text-xs text-danger">没能撤销</Text></If>
        <If when={receipt().at}><Text testID={`receipt-time:${id()}`} class="shrink-0 text-xs tabular-nums text-helper">{receipt().at}</Text></If>
        <View
          role="button"
          testID={`receipt-toggle:${id()}`}
          accessibilityLabel={open() ? "收起详情" : "展开详情"}
          accessibilityState={{ expanded: open() }}
          onPress={toggle}
          class="h-6 w-6 items-center justify-center rounded-md hover:bg-fill-weak active:bg-fill"
          focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
        >
          <DisclosureArrow open={open()} />
        </View>
      </View>
      <If when={props.item().expired && cancellation()}>
        <Text testID={`receipt-expired:${id()}`} class="pl-5 text-xs text-helper">{cancellation()}</Text>
      </If>
      <If when={props.item().feedback}>{(f) => <Text class="pl-5 text-[13px] text-subtitle">{`${props.item().declineFeedbackAsMessage ? "拒绝说明" : "你的回复"}：${f()}`}</Text>}</If>
      <If when={open()}>
        <View style={{ opacity: details.opacity }} testID={`receipt-details:${id()}`} class="gap-1.5 pl-5">
          <Text testID={`${ids().result}:${id()}`} class="text-xs text-helper">{approvalResult(s, props.item())}</Text>
          <If when={reason() && !cancellation()}><Text class="text-xs text-description">{`原因：${reason()}`}</Text></If>
          <ExactAction item={props.item()} />
        </View>
      </If>
    </View>
  );
}
