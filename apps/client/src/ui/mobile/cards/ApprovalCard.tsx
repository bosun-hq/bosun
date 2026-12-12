// 需要批准 on the iPhone (the desktop card's single-column layout): one request is one card that asks, and once decided becomes
// one quiet line in place. 批准一次 / 拒绝 are full-height 44pt pills; a remembered scope (本会话始终允许, 始终允许此类, a
// server's read-only tools) is offered only when the signed request lists it, and first shows the exact bound action
// and waits for 确认. Every decision goes through the desktop card's own path (`ui/cards/approvalChoices`): the store signs
// it with this device's key, and nothing here decides for the user.
import { CardSegments } from "../../cards/CardSegments";
import { cleanup, effect, signal, Text, token, View, type ViewRef } from "nsh";
import { asGroup } from "../../a11y";
import { STOP_TURN_LABEL, confirmText, SCOPE_LABEL } from "../../../data/approval-confirm";
import { fullAccessContext } from "../../../data/approval-full-access";
import { formatNetworkEndpoint, networkApprovalLines } from "../../../data/network-approval";
import { NETWORK_TITLE } from "../../../data/network-host";
import { TOOL_SEARCH_NOTE, TOOL_SEARCH_TITLE } from "../../../data/tool-search";
import type { AllowScope, ApprovalItem } from "../../../data/types";
import type { Store } from "../../../store";
import {
  allowMenu, allowScope, approvalChoices, approveOnce, chooseScope, closeConfirm, confirmation, confirmGrant,
  dropStalePin, dwell, rejectApproval, rejectDecision, rejectWithFeedback, stopApprovalTurn, sending,
} from "../../cards/approvalChoices";
import {
  allowItemText, approvalDecidedLine, approvalProject, approvalResult, approvalSubject, approvalWhere, askedSummary, canRevokeApproval,
  approvalReceipt, profileApprovalView, revokeApproval, scopeText, wholeSummary,
} from "../../cards/approvalView";
import { FullAccessConfirmDialog } from "../../cards/FullAccessConfirmDialog";
import { approvalGuardKey, reviewedFrame } from "../../cards/reviewedFrame";
import { decisionGuard } from "../../decisionGuard";
import { ExactAction } from "../../cards/ApprovalReceipt";
import { DecisionFold, disclosure, DisclosureArrow } from "../../cards/CardMotion";
import { ApprovalCommand } from "../../cards/ApprovalCommand";
import { createCommandLock } from "../../cards/commandLock";
import { DiffBlock } from "../../Code";
import { CodeLine, Icon } from "../../kit";
import { RawLines } from "../../RawLines";
import { ToolSearchLines } from "../../cards/ToolSearchLines";
import { ExactRows } from "../../cards/ExactRows";
import { BUILTIN_SERVER } from "../../../data/tool-labels";
import { touch } from "../touch";
import { imeComposing } from "../../ime";
import { Caption, CardBadge, CardButton, CardField, LinkRow, PhoneCard } from "./kit";

/** A long exact action is cut to its start until expanded; the confirmation always covers all of it. */
const PREVIEW_CHARS = 240;

function createRememberPreview(s: Store, item: () => ApprovalItem, id: () => string) {
  const pin = () => confirmation(s, item());
  const asking = () => !!pin() && !!confirmText(item(), pin()!.scope);
  const preview = () => { const p = pin(); return p ? confirmText(item(), p.scope) ?? "" : ""; };
  const expanded = () => s.card<boolean>(id(), "expanded", false);
  const longPreview = () => preview().length > PREVIEW_CHARS;
  const shownPreview = () => longPreview() && !expanded() ? `${preview().slice(0, PREVIEW_CHARS - 1)}…` : preview();
  const previewKey = () => `${approvalGuardKey(item())}|${pin()?.scope ?? ""}|${expanded() ? "open" : "folded"}|${preview()}`;
  const renderedPreviewKey = signal<string | null>(null);
  const onPreviewRenderedFor = (expectedKey: string) => (verified: string | null) => {
    if (verified !== null && verified === preview() && expectedKey === previewKey()) renderedPreviewKey.set(expectedKey);
    else if (verified === null && renderedPreviewKey() === expectedKey) renderedPreviewKey.set(null);
  };
  const previewLocked = () => !preview() || (longPreview() && !expanded()) || renderedPreviewKey() !== previewKey();
  const togglePreview = () => { renderedPreviewKey.set(null); s.setCard(id(), { expanded: !expanded() }); };
  const confirmGuard = decisionGuard({
    key: () => { const p = confirmation(s, item()); return p ? `${approvalGuardKey(item())}|${p.scope}` : ""; },
    delayMs: () => dwell.confirmMs,
  });
  return { pin, asking, preview, expanded, longPreview, shownPreview, previewKey, onPreviewRenderedFor, previewLocked, togglePreview, confirmGuard };
}

function MobileApprovalCmdBox(props: {
  id: () => string;
  command: () => string;
  unfolded: () => boolean;
  cmd: ReturnType<typeof createCommandLock>;
  boxClass: string;
}) {
  const { id, command, unfolded, cmd, boxClass } = props;
  const { showFoldedPreview, previewText, stateKey, setWrapped, onRenderedFor, cue, clamped, toggle } = cmd;
  let boxRef: ViewRef | undefined;
  const viewportRef = () => boxRef;
  return (
    <>
      <View ref={(ref) => { boxRef = ref ?? undefined; }} testID={`command:${id()}`} class={boxClass}>
        <If when={!showFoldedPreview()} else={
          <Text class="line-clamp-3 select-text font-mono text-[13px] leading-[18px] text-title">{previewText()}</Text>
        }>
          <Each of={[stateKey()]} key={(k) => k}>
            {(k) => {
              // A late native text layout belongs to this exact keyed rendering.
              // Keep its measurements away from a successor's command lock.
              const key = k();
              const text = command();
              const itemId = id();
              const folded = !unfolded();
              const onRendered = onRenderedFor(key);
              let mounted = true;
              cleanup(() => { mounted = false; });
              return (
                <ApprovalCommand
                  text={text}
                  testID={`full-command:${itemId}`}
                  clampLines={folded ? 3 : undefined}
                  onClamp={folded ? wrapped => { if (mounted && stateKey() === key) setWrapped(wrapped); } : undefined}
                  onRendered={verified => { if (verified === null || mounted) onRendered(verified); }}
                  viewportRef={viewportRef}
                />
              );
            }}
          </Each>
        </If>
      </View>
      <If when={cue()}><Caption testID={`command-hidden:${id()}`}>{cue()}</Caption></If>
      <If when={clamped()}>
        <LinkRow testID={`fold:${id()}`} label={unfolded() ? "收起" : "展开完整命令"} onPress={toggle} />
      </If>
    </>
  );
}

function MobileDecidedApproval(props: {
  id: () => string;
  item: () => ApprovalItem;
  store: Store;
  approved: () => boolean;
  revoked: () => boolean;
  revokeFailed: () => boolean;
  revoke: ReturnType<typeof decisionGuard>;
}) {
  const { id, item, store, approved, revoked, revokeFailed, revoke } = props;
  const { rowRef, onLayout } = revoke;
  const revokePress = revoke.press("revoke", () => void revokeApproval(store, item()));
  const open = () => store.card<boolean>(id(), "receiptOpen", false);
  const details = disclosure(open, () => `${store.loadedId()}:${id()}`);
  const time = () => approvalReceipt(store, item()).at;
  const line = () => approvalDecidedLine(store, item());
  return (
    <View {...asGroup} ref={details.ref} testID={`approval:${id()}`} class="gap-0.5 px-1"
      accessibilityLabel={[line(), item().cancellation].filter(Boolean).join(" · ")}>
      <View class="min-h-11 flex-row items-center gap-2">
        <View ref={touch(`receipt-toggle:${id()}`)} testID={`receipt-toggle:${id()}`} role="button"
          accessibilityLabel={open() ? "收起审批详情" : "展开审批详情"} accessibilityState={{ expanded: open() }}
          onPress={() => store.setCard(id(), { receiptOpen: !open() })}
          class="min-h-11 min-w-0 flex-1 flex-row items-center gap-2">
          <Icon name={approved() ? "check" : "x"} size={14}
            color={approved() ? token("success-fg") : item().state === "declined" ? token("danger") : token("description")} />
          <Text testID={`approval-result:${id()}`} class="min-w-0 flex-1 text-[13px] leading-[18px] text-subtitle"
            classList={{ truncate: !wholeSummary(item()) }}>{line()}</Text>
          <If when={time()}>{at => <Text class="shrink-0 text-xs tabular-nums text-helper">{at()}</Text>}</If>
          <DisclosureArrow open={open()} />
        </View>
        <If when={canRevokeApproval(store, item())}>
          <View ref={rowRef} onLayout={onLayout}>
            <CardButton testID={`revoke:${id()}`} label="撤销" variant="plain" disabled={revoke.locked()} press={revokePress} />
          </View>
        </If>
      </View>
      <If when={revoked()}><Caption testID={`revoked:${id()}`}>已撤销</Caption></If>
      <If when={revokeFailed()}><Caption tone="danger">没能撤销</Caption></If>
      <If when={item().feedback}>{(f) => <Text class="text-[13px] leading-[18px] text-subtitle">{`你的回复：${f()}`}</Text>}</If>
      <If when={open()}>
        <View testID={`receipt-details:${id()}`} class="gap-1.5 pl-[22px]" style={{ opacity: details.opacity }}>
          <Text class="text-[13px] leading-[18px] text-description">{approvalResult(store, item())}</Text>
          <If when={item().reason && !item().cancellation}><Caption>{`原因：${item().reason}`}</Caption></If>
          <ExactAction item={item()} mobile />
        </View>
      </If>
    </View>
  );
}

function MobileApprovalCommandBody(props: {
  id: () => string;
  item: () => ApprovalItem;
  store: Store;
  machine: () => string;
  command: () => string;
  unfolded: () => boolean;
  cmd: ReturnType<typeof createCommandLock>;
}) {
  const { id, item, store, machine, command, unfolded, cmd } = props;
  return (
    <View class="gap-2">
      <Text class="text-[15px] leading-[21px] text-title">{`想在${approvalProject(store, item()) || machine() ? ` ${approvalProject(store, item()) || machine()} ` : ""}执行：`}</Text>
      <If when={command()}>
        <MobileApprovalCmdBox id={id} command={command} unfolded={unfolded} cmd={cmd} boxClass="rounded-lg bg-fill-weak px-2.5 py-2" />
      </If>
      <If when={item().reason}>
        <Caption>{`原因：${item().reason}`}</Caption>
      </If>
    </View>
  );
}

function MobileApprovalFileChangeBody(props: { id: () => string; item: () => ApprovalItem }) {
  const { id, item } = props;
  return (
    <View class="gap-2">
      <View class="flex-row items-baseline gap-2">
        <Text class="text-[15px] font-semibold leading-5 text-title">{item().command}</Text>
        <If when={item().counts && (item().counts!.added || item().counts!.removed)}>
          <Text testID={`approval-counts:${id()}`} class="font-mono text-[13px] text-description">{`+${item().counts!.added} −${item().counts!.removed}`}</Text>
        </If>
      </View>
      <If when={item().diffs?.length} else={
        <If when={item().diff}>{(d) => <DiffBlock testID={`approval-diff:${id()}`} diff={d} />}</If>
      }>
        <View testID={`approval-diff:${id()}`} class="gap-2">
          <Each of={item().diffs ?? []} key={(change) => change.index}>
            {(change) => <DiffBlock diff={() => change().diff} />}
          </Each>
        </View>
      </If>
      <If when={item().reason}><Caption>{`原因：${item().reason}`}</Caption></If>
    </View>
  );
}

function MobileApprovalNetworkBody(props: { item: () => ApprovalItem }) {
  const { item } = props;
  return (
    <View class="gap-2">
      <Text class="text-[15px] font-semibold leading-5 text-title">{item().command}</Text>
      <If when={item().network?.endpoint} else={
        <View class="gap-1">
          <Each of={networkApprovalLines(item())} key="index">
            {(line) => <Caption>{line()}</Caption>}
          </Each>
        </View>
      }>
        {(endpoint) => (
          <View class="max-w-full self-start rounded-full bg-fill-weak px-3 py-1.5">
            <Text class="font-mono text-[13px] text-title">{formatNetworkEndpoint(endpoint())}</Text>
          </View>
        )}
      </If>
      <If when={item().reason}><Caption>{`原因：${item().reason}`}</Caption></If>
    </View>
  );
}

/** A mediated runtime's request: its title line, then every bound field exactly (ExactRows). */
function MobileApprovalExactBody(props: { id: () => string; item: () => ApprovalItem; store: Store; exact: () => NonNullable<ApprovalItem["exact"]> }) {
  const { id, item, store, exact } = props;
  return (
    <View class="gap-2">
      <View>
        <Text class="select-text text-[15px] font-semibold leading-5 text-title">{exact().title}</Text>
        <If when={exact().note}><Caption>{exact().note}</Caption></If>
      </View>
      <ExactRows testID={`tool-args:${id()}`} sections={() => exact().sections} mobile />
      {/* What the approval covers, in plain words (an edit replaces one piece of text, or writes the whole file). */}
      <Each of={exact().notes ?? []} key="index">
        {(note) => <Caption testID={`exact-note:${id()}`}>{note()}</Caption>}
      </Each>
      <If when={item().reason}><Caption>{`原因：${item().reason}`}</Caption></If>
      <If when={item().raw}>
        {(raw) => (
          <>
            <LinkRow testID={`raw:${id()}`} label={store.card<boolean>(id(), "raw", false) ? "收起原始参数" : "查看原始参数"}
              onPress={() => store.setCard(id(), { raw: !store.card<boolean>(id(), "raw", false) })} />
            <If when={store.card<boolean>(id(), "raw", false)}>
              <View class="rounded-lg bg-fill-weak px-2.5 py-2">
                <RawLines raw={raw()} name="原始参数" textClass="font-mono text-[13px] leading-[18px] text-subtitle" />
              </View>
            </If>
          </>
        )}
      </If>
    </View>
  );
}

function MobileApprovalToolBody(props: {
  id: () => string;
  item: () => ApprovalItem;
  store: Store;
  builtin: () => boolean;
  tool: () => NonNullable<ApprovalItem["tool"]>;
}) {
  const { id, item, store, builtin, tool } = props;
  return (
    <View class="gap-2">
      <If when={item().toolSearch} else={
        <View>
          <Text class="select-text text-[15px] font-semibold leading-5 text-title">{tool().label ?? (builtin() ? item().command : `${tool().server} · ${tool().name}`)}</Text>
          <If when={tool().scopeNote}><Caption>{tool().scopeNote!}</Caption></If>
        </View>
      }>
        <ToolSearchLines item={item} mobile />
      </If>
      <If when={tool().args.length}>
        <View testID={`tool-args:${id()}`} class="gap-1 rounded-[10px] bg-fill-weak px-3 py-2.5">
          <Each of={tool().args} key="index">
            {(row) => (
              <View accessible accessibilityLabel={`${row()[0]}：${row()[1]}`} class="flex-row gap-3.5">
                <Text class="w-10 text-[13px] leading-[18px] text-description">{row()[0]}</Text>
                <Text class="min-w-0 flex-1 font-mono text-[13px] leading-[18px] text-title">{row()[1]}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={item().raw}>
        {(raw) => (
          <>
            <LinkRow testID={`raw:${id()}`} label={store.card<boolean>(id(), "raw", false) ? "收起原始参数" : "查看原始参数"}
              onPress={() => store.setCard(id(), { raw: !store.card<boolean>(id(), "raw", false) })} />
            <If when={store.card<boolean>(id(), "raw", false)}>
              <View class="rounded-lg bg-fill-weak px-2.5 py-2">
                <RawLines raw={raw()} name="原始参数" textClass="font-mono text-[13px] leading-[18px] text-subtitle" />
              </View>
            </If>
          </>
        )}
      </If>
    </View>
  );
}

function MobileAllowMorePanel(props: {
  id: () => string;
  item: () => ApprovalItem;
  scopes: () => { scope: AllowScope; open: () => void }[];
  fa: () => ReturnType<typeof fullAccessContext>;
  locked: () => boolean;
  onCloseMore: () => void;
  onOpenFullAccess: () => void;
  compact?: boolean;
}) {
  const { id, item, scopes, fa, locked, onCloseMore, onOpenFullAccess, compact } = props;
  const panelClass = `gap-1.5 rounded-xl border border-hairline p-2.5 ${compact ? "bg-surface" : "bg-fill-weak"}`;
  const rowClass = `min-h-11 justify-center rounded-lg px-3 py-2 active:bg-fill ${compact ? "bg-fill-weak" : "bg-surface"}`;
  return (
    <View testID={`allow-more-panel:${id()}`} class={panelClass}>
      <Each of={scopes()} key={(x) => x.scope}>
        {(x) => (
          <View ref={touch(`scope:${id()}:${x().scope}`)} role="button" testID={`scope:${id()}:${x().scope}`} disabled={locked()}
            onPress={() => { onCloseMore(); x().open(); }} class={rowClass}>
            <Text class="text-[15px] font-medium text-title">{allowItemText[x().scope].title(item())}</Text>
            <If when={allowItemText[x().scope].note}>{(note) => <Caption>{note()}</Caption>}</If>
          </View>
        )}
      </Each>
      <View ref={touch(`allow-full-access:${id()}`)} role="button" testID={`allow-full-access:${id()}`} disabled={locked() || !fa().allowed}
        onPress={() => { if (locked() || !fa().allowed) return; onCloseMore(); onOpenFullAccess(); }}
        class={rowClass} classList={{ "opacity-[.45]": locked() || !fa().allowed }}>
        <Text class="text-[15px] font-medium text-title">本线程不再询问</Text>
        <Caption>{fa().allowed ? "将本线程切换为「完全放行」后再批准此请求" : fa().disabledReason}</Caption>
      </View>
    </View>
  );
}

function MobileApprovalRememberBox(props: {
  id: () => string;
  item: () => ApprovalItem;
  store: Store;
  choices: () => ReturnType<typeof approvalChoices>;
  remember: ReturnType<typeof createRememberPreview>;
  locked: () => boolean;
  cancelDisabled?: () => boolean;
  compact?: boolean;
}) {
  const { id, item, store, choices, remember, locked, cancelDisabled, compact } = props;
  const { pin, preview, shownPreview, longPreview, expanded, previewKey, previewLocked, confirmGuard, onPreviewRenderedFor, togglePreview } = remember;
  const { rowRef, onLayout } = confirmGuard;
  const confirmPress = confirmGuard.press("confirm", () => { if (!locked() && !previewLocked()) void confirmGrant(store, item()); });
  const boxClass = `gap-2 rounded-xl px-3 py-2.5 ${compact ? "bg-surface" : "bg-fill-weak"}`;
  return (
    <View testID={`remember:${id()}`} class={boxClass}>
      <If when={!longPreview() || expanded()} else={<Text testID={`remember-preview:${id()}`} accessibilityLabel={shownPreview()} class="select-text text-[13px] leading-[18px] text-body">{shownPreview()}</Text>}>
        <Each of={[previewKey()]} key={(k) => k}>
          {(k) => {
            const onRendered = onPreviewRenderedFor(k());
            return <ApprovalCommand text={preview()} testID={`remember-preview:${id()}`}
              textClass="select-text text-[13px] leading-[18px] text-body" label="完整操作" onRendered={onRendered} />;
          }}
        </Each>
      </If>
      <If when={pin() && (pin()!.scope === "project" || pin()!.scope === "machine") && choices().remember.length > 1}>
        <CardSegments phone items={choices().remember} label={scope => SCOPE_LABEL[scope]}
          id={scope => `remember-scope:${id()}:${scope}`} selected={scope => pin()?.scope === scope}
          disabled={locked()} select={scope => { if (!locked()) chooseScope(store, item(), scope); }} />
      </If>
      <If when={longPreview()}>
        <LinkRow testID={`remember-expand:${id()}`} label={expanded() ? "收起" : "展开完整内容"} onPress={togglePreview} />
      </If>
      <View ref={rowRef} onLayout={onLayout} class="flex-row gap-2">
        <CardButton testID={`remember-confirm:${id()}`} label="确认" variant="primary" grow disabled={locked() || confirmGuard.locked() || previewLocked()} press={confirmPress} />
        <CardButton testID={`remember-cancel:${id()}`} label="取消" grow disabled={cancelDisabled?.()} onPress={() => closeConfirm(store, item())} />
      </View>
    </View>
  );
}

export function MobileApprovalCard(props: { item: () => ApprovalItem; store: Store }) {
  const { store: s, item } = props;
  const id = () => item().id;
  const pending = () => item().state === "pending";
  const historical = () => pending() && s.approvalReadOnly();
  const type = () => item().type ?? "command";
  const approved = () => item().state === "approved";
  const where = () => approvalWhere(s, item());
  const choices = () => approvalChoices(item());
  const reviewed = reviewedFrame(item);
  const { rowRef, onLayout, get: getReviewed } = reviewed;
  // 撤销 on the decided line shows where the decision just was: it waits like a decision does (and again when the state changes).
  const revoke = decisionGuard({ key: () => `revoke|${id()}|${item().state}` });
  const remember = createRememberPreview(s, item, id);
  // `busy`: a decision is being sent (正在发送…). `locked`: busy, or the card holds its controls for the dwell: the two differ.
  const busy = () => sending(s, item());
  const locked = () => busy() || reviewed.settling();
  const reject = () => rejectDecision(item());
  const unfolded = () => s.card<boolean>(id(), "unfolded", false);
  const command = () => item().command;
  const cmd = createCommandLock({
    active: () => type() === "command" && !item().exact,
    text: command,
    identity: () => approvalGuardKey(item()),
    unfolded,
    setUnfolded: (next) => s.setCard(id(), { unfolded: next }),
  });
  const commandLocked = cmd.locked;
  const feedback = () => s.card<string>(id(), "feedback", "");
  const notice = () => s.card<string>(id(), "notice", "");
  const builtin = () => item().tool?.server === BUILTIN_SERVER;
  const revoked = () => s.card<boolean>(id(), "revoked", false);
  const revokeFailed = () => s.card<boolean>(id(), "revokeFailed", false);
  // The request is re-written or resolved while a confirmation is open: cancel it, say so, send nothing.
  effect(() => dropStalePin(s, item()));
  const declineWithFeedback = () => {
    const text = feedback().trim();
    // The latched path: one signed decision at a time, an error shown and the card unlocked on failure.
    if (text && reject() === "decline" && !locked()) void rejectWithFeedback(s, item(), text, getReviewed());
  };
  /** The scopes offered below the buttons: each opens a confirmation, none sends. */
  const scopes = (): { scope: AllowScope; open: () => void }[] =>
    allowMenu(item()).map((scope) => ({ scope, open: () => allowScope(s, item(), scope) }));
  const moreOpen = signal(false);
  const fullAccessOpen = signal(false);
  const fa = () => fullAccessContext(s, item());
  const approvePress = reviewed.press("approve", () => { if (!commandLocked() && !(item().profile && imeComposing())) void approveOnce(s, item(), getReviewed()); });
  const declinePress = reviewed.press("decline", () => void rejectApproval(s, item(), getReviewed()), { narrow: true });
  const stopPress = reviewed.press("stop", () => void stopApprovalTurn(s, item(), getReviewed()), { narrow: true });
  const badge = <CardBadge large text={historical() ? "历史审批" : "等你批准"} tone={historical() ? "muted" : "warning"} />;

  return (
    <DecisionFold identity={() => `${s.loadedId()}:${id()}`} pending={pending() && !historical()} resolved={!pending()}>
    <If when={pending()} else={
      <MobileDecidedApproval id={id} item={item} store={s} approved={approved} revoked={revoked} revokeFailed={revokeFailed} revoke={revoke} />
    }>
      <PhoneCard
        testID={`approval:${id()}`}
        label={historical() ? "历史审批" : `需要你批准：${askedSummary(item())}`}
        ring={historical() ? "neutral" : "warning"}
        icon="shield"
        title={[item().networkHost ? NETWORK_TITLE : item().toolSearch ? TOOL_SEARCH_TITLE : "需要批准", where().runtime].filter(Boolean).join(" · ")}
        badge={badge}
      >
        {/* A mediated runtime's request (Antigravity, DSH) is shown exactly, in place of the usual body. */}
        <If when={item().exact}>
          {(exact) => <MobileApprovalExactBody id={id} item={item} store={s} exact={exact} />}
        </If>
        <If when={type() === "command" && !item().exact}>
          <MobileApprovalCommandBody id={id} item={item} store={s} machine={() => where().machine} command={command} unfolded={unfolded} cmd={cmd} />
        </If>
        <If when={type() === "file_change" && !item().exact}>
          <MobileApprovalFileChangeBody id={id} item={item} />
        </If>
        <If when={type() === "network"}>
          <MobileApprovalNetworkBody item={item} />
        </If>
        <If when={type() === "tool" && !item().exact ? item().tool : undefined}>
          {(tool) => <MobileApprovalToolBody id={id} item={item} store={s} builtin={builtin} tool={tool} />}
        </If>
        <If when={profileApprovalView(s, item())}>
          {(shown) => (
            <If when={shown().view} else={
              <Caption testID={`approval-profile-blocked:${id()}`} tone="warning">{shown().blocked ?? ""}</Caption>
            }>
              {(view) => (
                <View testID={`approval-profile:${id()}`} class="gap-1.5 rounded-xl bg-fill-weak px-3 py-2.5">
                  <Text class="text-[15px] font-semibold leading-[21px] text-title">{view().title}</Text>
                  <Each of={view().targets}>{(line) => <Text class="text-[14px] leading-5 text-body">{line()}</Text>}</Each>
                  <Each of={view().statement}>{(line) => <Text class="text-[13px] leading-[18px] text-description">{`· ${line()}`}</Text>}</Each>
                  <Text testID={`approval-profile-once:${id()}`} class="text-[13px] leading-[18px] text-subtitle">{view().once}</Text>
                  <Each of={view().expectations}>{(line) => <Text class="text-[13px] leading-[18px] text-subtitle">{line()}</Text>}</Each>
                </View>
              )}
            </If>
          )}
        </If>

        <If when={!historical()} else={<Text testID={`approval-result:${id()}`} class="text-[13px] leading-[18px] text-helper">{approvalResult(s, item())}</Text>}>
          <View ref={rowRef} onLayout={onLayout} class="flex-row flex-wrap gap-2">
            {/* A card that names a profile this client cannot show has no approve control; one it can show is approved once, with
                that profile, and remembers nothing. */}
            <If when={!profileApprovalView(s, item())?.blocked}>
              <CardButton testID={`approve:${id()}`} variant="primary" label={profileApprovalView(s, item())?.view?.approve ?? "批准一次"} grow disabled={locked() || commandLocked()} press={approvePress} />
            </If>
            <If when={!s.readOnlyChild() && !item().profile && !item().onceOnly}>
              <CardButton testID={`allow-menu:${id()}`} label="允许更多" grow disabled={locked()} onPress={() => moreOpen.update((v) => !v)} />
            </If>
            <If when={reject() === "decline"}>
              <CardButton testID={`decline:${id()}`} label="拒绝" grow disabled={locked()} press={declinePress} />
            </If>
            <If when={item().canStopTurn}>
              <CardButton testID={`stop-turn:${id()}`} label={STOP_TURN_LABEL} grow disabled={locked()} press={stopPress} />
            </If>
          </View>
          <If when={moreOpen() && !remember.asking() && !s.readOnlyChild() && !item().onceOnly}>
            <MobileAllowMorePanel id={id} item={item} scopes={scopes} fa={fa} locked={locked} onCloseMore={() => moreOpen.set(false)} onOpenFullAccess={() => fullAccessOpen.set(true)} />
          </If>
          <FullAccessConfirmDialog open={fullAccessOpen} item={item} store={s} reviewed={getReviewed} commandLocked={commandLocked} onClose={() => fullAccessOpen.set(false)} mobile />
          <If when={scopes().length > 0 && !remember.asking()}>
            <View class="-mb-1">
              <Each of={scopes()} key={(x) => x.scope}>
                {(x) => <LinkRow testID={`allow-${x().scope}:${id()}`} label={scopeText[x().scope].title(item())} onPress={x().open} />}
              </Each>
            </View>
          </If>
          <If when={busy()}><Caption testID={`approval-sending:${id()}`}>正在发送…</Caption></If>
          <If when={notice()}><Caption testID={`approval-notice:${id()}`} tone="warning">{notice()}</Caption></If>
          <If when={remember.asking()}>
            <MobileApprovalRememberBox id={id} item={item} store={s} choices={choices} remember={remember} locked={locked} />
          </If>
          <If when={type() === "tool" && reject() === "decline"}>
            <CardField testID={`deny-feedback:${id()}`} label="拒绝并说明" placeholder="拒绝，并告诉它怎么做" value={feedback()}
              onChange={(value) => s.setCard(id(), { feedback: value })} onSubmit={declineWithFeedback} />
          </If>
        </If>
      </PhoneCard>
    </If>
    </DecisionFold>
  );
}

/** One approval inside a subagent's card: uses the exact same folding and fail-closed render verification as the full card. */
export function MobileCompactApproval(props: {
  item: () => ApprovalItem;
  store: Store;
  remaining?: () => number;
  reviewCount?: () => number;
  onOpenReview?: () => void;
}) {
  const { store: s, item, onOpenReview } = props;
  const id = () => item().id;
  const state = () => item().state;
  const historical = () => state() === "pending" && s.approvalReadOnly();
  const approved = () => state() === "approved";
  // A mediated runtime's command is shown by its exact rows, not as a command line.
  const isCommand = () => (!item().type || item().type === "command") && !item().exact;
  const command = () => item().command;
  const unfolded = () => s.card<boolean>(id(), "unfolded", false);
  const cmd = createCommandLock({
    active: () => state() === "pending" && !historical() && isCommand(),
    text: command,
    identity: () => approvalGuardKey(item()),
    unfolded,
    setUnfolded: (next) => s.setCard(id(), { unfolded: next }),
  });
  const commandLocked = cmd.locked;
  const reviewed = reviewedFrame(item);
  const { rowRef, onLayout, get: getReviewed } = reviewed;
  const busy = () => sending(s, item());
  const locked = () => busy() || reviewed.settling();
  const notice = () => s.card<string>(id(), "notice", "");
  const remaining = () => props.remaining?.() ?? 0;
  const moreOpen = signal(false);
  const fullAccessOpen = signal(false);
  const fa = () => fullAccessContext(s, item());
  const scopes = (): { scope: AllowScope; open: () => void }[] =>
    allowMenu(item()).map((scope) => ({ scope, open: () => allowScope(s, item(), scope) }));
  const choices = () => approvalChoices(item());
  effect(() => dropStalePin(s, item()));
  const remember = createRememberPreview(s, item, id);
  const approvePress = reviewed.press("approve", () => { if (!commandLocked()) void approveOnce(s, item(), getReviewed()); });
  const declinePress = reviewed.press("decline", () => void rejectApproval(s, item(), getReviewed()), { narrow: true });
  const stopPress = reviewed.press("stop", () => void stopApprovalTurn(s, item(), getReviewed()), { narrow: true });
  // What the one-line subject leaves out of a command, in words (as the desktop row says it).
  return (
    <DecisionFold identity={() => `${s.loadedId()}:${id()}`} pending={state() === "pending" && !historical()} resolved={state() !== "pending"}>
    <If when={state() === "pending" && !historical()} else={
      <View testID={`subagent-approval:${id()}`} class="flex-row items-center gap-2">
        <Icon name={approved() ? "check" : "x"} size={14} color={approved() ? token("success-fg") : token("description")} />
        <View class="min-w-0 flex-1">
          <Text testID={`subagent-approval-result:${id()}`} class="text-[13px] leading-[18px] text-description">
            {`${historical() ? "历史审批" : item().resolution ?? (approved() ? "已批准" : state() === "cancelled" ? "已取消" : "已拒绝")} · ${approvalSubject(item())}`}
          </Text>
          <If when={item().cancellation}>{(reason) => <Text class="text-[13px] leading-[18px] text-subtitle">{reason()}</Text>}</If>
        </View>
      </View>
    }>
      <View testID={`subagent-approval:${id()}`} class="gap-2 rounded-xl bg-fill-weak px-3 py-2.5">
        <View class="flex-row items-center gap-1.5">
          <If when={isCommand()}>
            <Text class="min-w-0 flex-1 text-[13px] text-description">想执行命令</Text>
          </If>
          <If when={item().networkHost}><Text class="min-w-0 flex-1 text-[13px] text-description">{NETWORK_TITLE}</Text></If>
          <If when={item().toolSearch}><Text class="min-w-0 flex-1 text-[13px] text-description">{TOOL_SEARCH_TITLE}</Text></If>
          <If when={remaining() > 0}>
            <CardBadge testID={`subagent-approval-more:${id()}`} text={`还有 ${remaining()} 条`} tone="neutral" />
          </If>
        </View>
        <If when={isCommand()} else={
          <CodeLine text={item().type === "network" ? networkApprovalLines(item()).join("\n") : approvalSubject(item())} />
        }>
          <If when={command()}>
            <MobileApprovalCmdBox id={id} command={command} unfolded={unfolded} cmd={cmd} boxClass="min-w-0" />
          </If>
        </If>
        <If when={item().toolSearch}><Caption>{TOOL_SEARCH_NOTE}</Caption></If>
        <If when={item().exact}>
          {(exact) => <ExactRows testID={`subagent-approval-exact:${id()}`} sections={() => exact().sections} mobile />}
        </If>
        <If when={item().type === "tool" && !item().exact ? item().tool : undefined}>
          {(tool) => (
            <View testID={`subagent-approval-args:${id()}`} class="gap-0.5">
              <Each of={tool().args} key="index">
                {(row) => <Text class="font-mono text-[13px] leading-[18px] text-description">{`${row()[0]}  ${row()[1]}`}</Text>}
              </Each>
            </View>
          )}
        </If>
        <If when={item().type === "file_change" && item().counts && (item().counts!.added || item().counts!.removed)}>
          <Text class="font-mono text-[13px] leading-[18px] text-description">{`+${item().counts!.added} −${item().counts!.removed}`}</Text>
        </If>
        <View ref={rowRef} onLayout={onLayout} class="flex-row flex-wrap gap-2">
          <CardButton testID={`subagent-approve:${id()}`} variant="primary" label="批准一次" grow disabled={locked() || commandLocked()} press={approvePress} />
          <If when={!s.readOnlyChild() && !item().onceOnly}>
            <CardButton testID={`allow-menu:${id()}`} label="允许更多" grow disabled={locked()} onPress={() => moreOpen.update((v) => !v)} />
          </If>
          <If when={rejectDecision(item()) === "decline"}>
            <CardButton testID={`subagent-decline:${id()}`} label="拒绝" grow disabled={locked()} press={declinePress} />
          </If>
          <If when={item().canStopTurn}>
            <CardButton testID={`subagent-stop-turn:${id()}`} label={STOP_TURN_LABEL} grow disabled={locked()} press={stopPress} />
          </If>
        </View>
        <If when={remaining() > 0 && onOpenReview && (props.reviewCount?.() ?? 0) >= 2}>
          <LinkRow testID={`subagent-review-all:${id()}`} label={`审阅全部（${props.reviewCount?.() ?? 0}）`} onPress={() => onOpenReview?.()} />
        </If>
        <If when={moreOpen() && !remember.asking() && !s.readOnlyChild() && !item().onceOnly}>
          <MobileAllowMorePanel id={id} item={item} scopes={scopes} fa={fa} locked={locked} onCloseMore={() => moreOpen.set(false)} onOpenFullAccess={() => fullAccessOpen.set(true)} compact />
        </If>
        <If when={remember.asking()}>
          <MobileApprovalRememberBox id={id} item={item} store={s} choices={choices} remember={remember} locked={locked} cancelDisabled={busy} compact />
        </If>
        <FullAccessConfirmDialog open={fullAccessOpen} item={item} store={s} reviewed={getReviewed} commandLocked={commandLocked} onClose={() => fullAccessOpen.set(false)} mobile />
        <If when={notice()}><Caption testID={`subagent-approval-notice:${id()}`} tone="warning">{notice()}</Caption></If>
      </View>
    </If>
    </DecisionFold>
  );
}
