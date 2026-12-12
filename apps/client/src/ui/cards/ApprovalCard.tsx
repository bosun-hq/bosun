// 需要批准 (approval_request): a command, a file edit with its diff, network access, or an MCP tool
// (Desktop-Interactions · 审批, Desktop-MCP). One request is one card: it asks, and once decided it becomes one quiet
// receipt row in place ("你批准了 [编辑 math.ts]（本会话）", ApprovalReceipt). 批准一次 is the only choice that sends at once.
// The scopes that remember an answer are ONE dropdown, as on the board (本会话都允许 ⌄). Its items are only the scopes the
// signed request lists (本会话, 此项目, 这台机器, plus the server's read-only tools, never for tools that change things),
// each labelled as exactly what it grants, and each remembers the EXACT bound action: it first shows it ("将记住这一个
// 精确操作：… · 范围：…") and waits for 确认, pinned to the request and its bind. A broader rule is made in Settings.
// Pressing a choice locks the whole card and shows a ring on that button only; the card stays locked until the store
// retires the request (its signed record answers), never an optimistic "approved". ⏎ S A ⌫ Esc act on the card that
// has the keyboard focus, never the hovered one, and a held key's auto-repeat does nothing; the hints show on focus.
// The keys are armed by a Tab or a click onto one of its buttons, not by focusing the card body. ⏎ is the focused
// button's own press, except while a confirmation is open, where it confirms it (shown on 确认).
// The card never takes the keyboard focus by itself (it must not pull it from what the person is typing in): it has it
// after a click or a Tab, or when the person pressed "下一个等你处理的事项", which focuses the card body and arms nothing.
// A text that is cut says how much is not shown, and a remembered scope cannot be confirmed before its whole action is
// expanded. Several waiting requests are one open card and one row each (approvalQueue.ts).
// An MCP tool can be declined with feedback, which the agent gets as the user's reply.
// A card that has just appeared (opened by 显示, the next after a decision) and a request that was just re-written hold their
// decision controls for 500 ms (reviewedFrame.ts) and again whenever the card moves under the pointer (../decisionGuard.ts); a decline, with words or not, signs the same reviewed request
// and bind as an approval. Dwells run on a monotonic clock (clock.ts), not the wall clock.
import { cleanup, effect, keymap, signal, Text, token, View, type ViewRef, windowSize } from "nsh";
import { asGroup } from "../a11y";
import { Input, Menu, MenuItem } from "nsh/base";
import { STOP_TURN_LABEL, confirmText, SCOPE_LABEL } from "../../data/approval-confirm";
import { fullAccessContext } from "../../data/approval-full-access";
import { networkApprovalLines, formatNetworkEndpoint } from "../../data/network-approval";
import { NETWORK_TITLE } from "../../data/network-host";
import { TOOL_SEARCH_NOTE, TOOL_SEARCH_TITLE } from "../../data/tool-search";
import { BUILTIN_SERVER } from "../../data/tool-labels";
import type { AllowScope, ApprovalItem } from "../../data/types";
import type { Store } from "../../store";
import { DiffBlock } from "../Code";
import { Badge, Button, CodeLine, Icon, TaskCard } from "../kit";
import {
  allowMenu, allowScope, type ApprovalKey, approvalChoices, approvalKey, approveOnce, chooseScope, closeConfirm,
  confirmation, confirmGrant, dropStalePin, offeredScopes, pressed, rejectApproval, rejectDecision, rejectWithFeedback, stopApprovalTurn,
  sending, dwell,
} from "./approvalChoices";
import {
  allowItemText, allowTriggerLabel, approvalProject, approvalResult, approvalSubject, approvalWhere, askedSummary, hiddenCue, PREVIEW_CHARS, profileApprovalView, summaryOf, wholeSummary,
} from "./approvalView";
import { approvalQueue, noteArrival, showApproval } from "./approvalQueue";
import { DecisionFold } from "./CardMotion";
import { ApprovalCommand } from "./ApprovalCommand";
import { createCommandLock } from "./commandLock";
import { ApprovalReceipt } from "./ApprovalReceipt";
import { FullAccessConfirmDialog } from "./FullAccessConfirmDialog";
import { ToolSearchLines } from "./ToolSearchLines";
import { ExactRows } from "./ExactRows";
import { heldKeyGuard } from "./heldKey";
import { decisionGuard } from "../decisionGuard";
import { approvalGuardKey, reviewedFrame } from "./reviewedFrame";
import { BusyRing, ChoiceButton, Kbd, Origin, RawData, ShieldGlyph } from "./parts";
import { cardFocus } from "../waitingWalk";
import type { SourceApprovalView } from "../../data/native-profiles";
import { imeComposing } from "../ime";

export { offeredScopes };

const builtin = (item: ApprovalItem) => item.tool?.server === BUILTIN_SERVER;
/** The command's preview shows this many lines; 展开 appears only when the text really has more. */
const COMMAND_LINES = 3;

export { approvalSubject };

/** Always-present "允许更多" dropdown immediately next to 批准一次 (P1 #3).
 * Shows all daemon-offered remember scopes plus "本线程不再询问" (disabled with reason if capped).
 * Never has a single-key shortcut. */
function AllowMoreMenu(props: {
  item: () => ApprovalItem;
  store: Store;
  locked: () => boolean;
  compact?: boolean;
  track?: { onFocus: () => void; onBlur: () => void };
  onOpenFullAccess: () => void;
}) {
  const s = props.store;
  const id = () => props.item().id;
  const menu = () => s.card<boolean>(id(), "menu", false);
  const menuScopes = (): AllowScope[] => allowMenu(props.item());
  const fa = () => fullAccessContext(s, props.item());
  const pickScope = (scope: AllowScope) => {
    if (props.locked()) return;
    s.setCard(id(), { menu: false });
    allowScope(s, props.item(), scope);
  };
  return (
    // A request that can only be allowed once (Antigravity) offers nothing more: no remembered scope, no 本线程不再询问.
    <If when={!s.readOnlyChild() && !props.item().onceOnly}>
      <Menu
        placement="bottom"
        align="start"
        offset={6}
        open={menu() && !props.locked()}
        onOpenChange={({ open }) => { if (!open || !props.locked()) s.setCard(id(), { menu: open }); }}
        popupClass="min-w-[280px] max-w-[360px] gap-0.5 rounded-xl border border-hairline bg-popover p-1 shadow-md"
        trigger={
          <View
            role="button"
            testID={`allow-menu:${id()}`}
            accessibilityLabel={allowTriggerLabel(menuScopes())}
            accessibilityState={{ disabled: props.locked() }}
            disabled={props.locked()}
            {...(props.track ?? {})}
            class={`${props.compact ? "h-7 px-2.5" : "h-8 px-3.5"} flex-row items-center justify-center gap-1.5 rounded-full bg-fill hover:bg-fill-medium active:bg-fill-strong`}
            classList={{ "opacity-[.45]": props.locked() }}
            focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}
          >
            <Text class={`${props.compact ? "text-[13px]" : "text-sm"} font-medium text-title`}>
              {allowTriggerLabel(menuScopes())}
            </Text>
            <Icon name="chevronDown" size={14} color={token("subtitle")} />
          </View>
        }
      >
        <Each of={menuScopes()} key={(x) => x}>
          {(scope) => (
            <MenuItem
              testID={`scope:${id()}:${scope()}`}
              disabled={props.locked()}
              accessibilityLabel={allowItemText[scope()].title(props.item())}
              onSelect={() => pickScope(scope())}
              class="min-h-9 flex-col justify-center rounded-lg px-2.5 py-1.5 hover:bg-fill-weak focus:bg-fill-weak active:bg-fill-weak disabled:opacity-[.45]"
            >
              <Text class="text-sm font-medium text-title">{allowItemText[scope()].title(props.item())}</Text>
              <If when={allowItemText[scope()].note}>{(note) => <Text class="text-xs text-description">{note()}</Text>}</If>
            </MenuItem>
          )}
        </Each>
        <MenuItem
          testID={`allow-full-access:${id()}`}
          disabled={props.locked() || !fa().allowed}
          accessibilityLabel={fa().allowed ? "本线程不再询问" : `本线程不再询问（${fa().disabledReason}）`}
          onSelect={() => {
            if (props.locked() || !fa().allowed) return;
            s.setCard(id(), { menu: false });
            props.onOpenFullAccess();
          }}
          class="min-h-9 flex-col justify-center rounded-lg px-2.5 py-1.5 hover:bg-fill-weak focus:bg-fill-weak active:bg-fill-weak disabled:opacity-[.45]"
        >
          <Text class="text-sm font-medium text-title">本线程不再询问</Text>
          <Text class="text-xs text-description">
            {fa().allowed ? "将本线程切换为「完全放行」后再批准此请求" : fa().disabledReason}
          </Text>
        </MenuItem>
      </Menu>
    </If>
  );
}

/** The approval of a subagent, inside that subagent's card: uses the exact same folding and fail-closed render verification as the full card. */
export function CompactApproval(props: {
  item: () => ApprovalItem;
  store: Store;
  covered?: () => boolean;
  remaining?: () => number;
  reviewCount?: () => number;
  onOpenReview?: () => void;
}) {
  const s = props.store;
  const id = () => props.item().id;
  const state = () => props.item().state;
  const historical = () => state() === "pending" && s.approvalReadOnly();
  const covered = () => Boolean(props.covered?.());
  // A mediated runtime's command is shown by its exact rows, not as a command line.
  const isCommand = () => (!props.item().type || props.item().type === "command") && !props.item().exact;
  const command = () => props.item().command;
  const unfolded = () => s.card<boolean>(id(), "unfolded", false);
  const cmd = createCommandLock({
    active: () => state() === "pending" && !historical() && isCommand(),
    text: command,
    identity: () => approvalGuardKey(props.item()),
    unfolded,
    setUnfolded: (next) => s.setCard(id(), { unfolded: next }),
    covered,
  });
  const busy = () => sending(s, props.item());
  const choice = () => pressed(s, props.item());
  const notice = () => s.card<string>(id(), "notice", "");
  const guard = heldKeyGuard();
  const reviewed = reviewedFrame(props.item);
  // A decision is pressed down and released on the same button of this request, after the card has settled (decisionGuard.ts).
  const press = (button: string, run: () => void, opts?: { narrow?: boolean }) => reviewed.press(button, () => { if (!covered() && guard.allows()) run(); }, opts);
  const locked = () => busy() || reviewed.settling() || covered();
  const fullAccessOpen = signal(false);
  const pin = () => confirmation(s, props.item());
  effect(() => dropStalePin(s, props.item()));
  const asking = () => !!pin() && !!confirmText(props.item(), pin()!.scope);
  const preview = () => { const p = pin(); return p ? confirmText(props.item(), p.scope) ?? "" : ""; };
  const expanded = () => s.card<boolean>(id(), "expanded", false);
  const longPreview = () => preview().length > PREVIEW_CHARS;
  const shownPreview = () => longPreview() && !expanded() ? `${preview().slice(0, PREVIEW_CHARS - 1)}…` : preview();
  const previewKey = () => `${approvalGuardKey(props.item())}|${pin()?.scope ?? ""}|${expanded() ? "open" : "folded"}|${preview()}`;
  const renderedPreviewKey = signal<string | null>(null);
  const onPreviewRenderedFor = (expectedKey: string) => (verified: string | null) => {
    if (verified !== null && verified === preview() && expectedKey === previewKey()) renderedPreviewKey.set(expectedKey);
    else if (verified === null && renderedPreviewKey() === expectedKey) renderedPreviewKey.set(null);
  };
  const previewLocked = () => covered() || !preview() || (longPreview() && !expanded()) || renderedPreviewKey() !== previewKey();
  const confirmGuard = decisionGuard({
    key: () => { const p = confirmation(s, props.item()); return p ? `${approvalGuardKey(props.item())}|${p.scope}` : ""; },
    delayMs: () => dwell.confirmMs,
  });
  const remaining = () => props.remaining?.() ?? 0;
  let compactCmdBoxRef: ViewRef | undefined;
  if (state() === "pending" && !historical()) noteArrival(s, id(), askedSummary(props.item()));
  return (
    <DecisionFold pending={state() === "pending" && !historical()}>
    <If when={state() === "pending" && !historical()} else={
      <If when={historical()} else={
        <ApprovalReceipt item={props.item} store={s} compact ids={{ root: "subagent-approval", result: "subagent-approval-result" }} />
      }>
        <View testID={`subagent-approval:${id()}`} class="flex-row items-center gap-1.5">
          <ShieldGlyph tone="withdrawn" />
          <Text testID={`subagent-approval-result:${id()}`} class="flex-1 text-[13px] text-description" classList={{ truncate: !wholeSummary(props.item()) }}>
            {`历史审批 · ${approvalSubject(props.item())}`}
          </Text>
        </View>
      </If>
    }>
      <View {...asGroup} testID={`subagent-approval:${id()}`} accessibilityLabel={`需要你批准：${askedSummary(props.item())}`} class="gap-2 rounded-xl bg-fill-weak px-3 py-2.5"
        onKeyDown={(e) => guard.down(e)} onKeyUp={() => guard.up()} onBlur={() => guard.up()}>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <ShieldGlyph tone="waiting" />
          <Text class="min-w-0 flex-1 truncate text-[13px] text-description">{isCommand() ? "想执行命令" : props.item().networkHost ? NETWORK_TITLE : props.item().toolSearch ? TOOL_SEARCH_TITLE : "需要批准"}</Text>
          <If when={remaining() > 0}>
            <Badge testID={`subagent-approval-more:${id()}`} text={`还有 ${remaining()} 条`} tone="neutral" />
          </If>
          <Badge testID={`subagent-approval-badge:${id()}`} text="等你批准" tone="warning" />
        </View>
        <If when={isCommand()} else={
          <CodeLine text={props.item().type === "network" ? networkApprovalLines(props.item()).join("\n") : approvalSubject(props.item())} />
        }>
          <If when={command()}>
            <View ref={(ref) => { compactCmdBoxRef = ref ?? undefined; }} testID={`command:${id()}`} class="min-w-0">
              <If when={!cmd.showFoldedPreview()} else={
                <Text class="line-clamp-3 select-text font-mono text-[13px] leading-[18px] text-title">{cmd.previewText()}</Text>
              }>
                <Each of={[cmd.stateKey()]} key={(k) => k}>
                  {(k) => (
                    <ApprovalCommand
                      text={command()}
                      testID={`full-command:${id()}`}
                      clampLines={unfolded() ? undefined : COMMAND_LINES}
                      onClamp={unfolded() ? undefined : cmd.setWrapped}
                      onRendered={cmd.onRenderedFor(k())}
                      viewportRef={() => compactCmdBoxRef}
                    />
                  )}
                </Each>
              </If>
            </View>
            <If when={cmd.cue()}><Text testID={`command-hidden:${id()}`} class="text-xs text-description">{cmd.cue()}</Text></If>
          </If>
        </If>
        <If when={props.item().toolSearch}><Text class="text-xs text-description">{TOOL_SEARCH_NOTE}</Text></If>
        {/* The same exact subject as the full card: an MCP tool's arguments, a file change's size. */}
        <If when={props.item().exact}>
          {(exact) => <ExactRows testID={`subagent-approval-exact:${id()}`} sections={() => exact().sections} />}
        </If>
        <If when={props.item().type === "tool" && !props.item().exact ? props.item().tool : undefined}>
          {(tool) => (
            <View testID={`subagent-approval-args:${id()}`} class="gap-0.5">
              <Each of={tool().args} key="index">
                {(row) => <Text class="font-mono text-xs text-description">{`${row()[0]}  ${row()[1]}`}</Text>}
              </Each>
            </View>
          )}
        </If>
        <If when={props.item().type === "file_change" && props.item().counts && (props.item().counts!.added || props.item().counts!.removed)}>
          <Text class="font-mono text-xs text-description">{`+${props.item().counts!.added} −${props.item().counts!.removed}`}</Text>
        </If>
        <View ref={reviewed.rowRef} onLayout={reviewed.onLayout} class="flex-row flex-wrap items-center gap-2">
          <ChoiceButton testID={`subagent-approve:${id()}`} variant="primary" label="批准一次" locked={locked() || cmd.locked()} busy={choice() === "approve"}
            press={press("approve", () => { if (!locked() && !cmd.locked()) void approveOnce(s, props.item(), reviewed.get()); })} />
          <AllowMoreMenu item={props.item} store={s} locked={locked} compact onOpenFullAccess={() => fullAccessOpen.set(true)} />
          <If when={rejectDecision(props.item()) === "decline"}>
            <ChoiceButton testID={`subagent-decline:${id()}`} variant="secondary" label="拒绝" locked={locked()} busy={choice() === "decline"}
              press={press("decline", () => { if (!locked()) void rejectApproval(s, props.item(), reviewed.get()); }, { narrow: true })} />
          </If>
          <If when={props.item().canStopTurn}>
            <ChoiceButton testID={`subagent-stop-turn:${id()}`} variant="secondary" label={STOP_TURN_LABEL} locked={locked()} busy={choice() === "cancel"}
              press={press("stop", () => { if (!locked()) void stopApprovalTurn(s, props.item(), reviewed.get()); }, { narrow: true })} />
          </If>
          <If when={isCommand() && command() && cmd.clamped()}>
            <ChoiceButton testID={`command-toggle:${id()}`} variant="tertiary" compact label={unfolded() ? "收起" : "展开"}
              trailing={unfolded() ? undefined : "chevronDown"} onPress={cmd.toggle} />
          </If>
          <If when={remaining() > 0 && props.onOpenReview && (props.reviewCount?.() ?? 0) >= 2}>
            <ChoiceButton
              testID={`subagent-review-all:${id()}`}
              variant="tertiary"
              compact
              label={`审阅全部（${props.reviewCount?.() ?? 0}）`}
              onPress={() => props.onOpenReview?.()}
            />
          </If>
        </View>
        <If when={notice()}><Text class="text-xs text-warning-fg">{notice()}</Text></If>
        <If when={asking()}>
          <View testID={`remember:${id()}`} class="gap-2 rounded-[10px] bg-surface px-3 py-2.5">
            <If when={!longPreview() || expanded()} else={<Text testID={`remember-preview:${id()}`} class="select-text text-[13px] text-body">{shownPreview()}</Text>}>
              <Each of={[previewKey()]} key={(k) => k}>
                {(k) => <ApprovalCommand text={preview()} testID={`remember-preview:${id()}`}
                  textClass="select-text text-[13px] text-body" label="完整操作" onRendered={onPreviewRenderedFor(k())} />}
              </Each>
            </If>
            <If when={longPreview()}>
              <Button testID={`remember-expand:${id()}`} label={expanded() ? "收起" : "展开完整内容"} variant="tertiary" compact
                onPress={() => { renderedPreviewKey.set(null); s.setCard(id(), { expanded: !expanded() }); }} />
            </If>
            <View ref={confirmGuard.rowRef} onLayout={confirmGuard.onLayout} class="flex-row items-center gap-2">
              <ChoiceButton testID={`remember-confirm:${id()}`} label="确认" variant="primary" compact locked={locked() || confirmGuard.locked() || previewLocked()} busy={choice() === "confirm"}
                press={confirmGuard.press("confirm", () => { if (guard.allows() && !locked() && !previewLocked()) void confirmGrant(s, props.item()); })} />
              <ChoiceButton testID={`remember-cancel:${id()}`} label="取消" variant="tertiary" compact locked={busy()}
                onPress={() => closeConfirm(s, props.item())} />
            </View>
          </View>
        </If>
        <FullAccessConfirmDialog
          open={fullAccessOpen}
          item={props.item}
          store={s}
          reviewed={reviewed.get}
          commandLocked={() => cmd.locked() || covered()}
          onClose={() => fullAccessOpen.set(false)}
        />
      </View>
    </If>
    </DecisionFold>
  );
}

/** What the subagent row's one-line subject leaves out of a command, in words. */

/** One of several waiting requests, folded to a row: what it is, and 显示 to open it. It decides nothing. */
function QueueRow(props: { item: () => ApprovalItem; store: Store }) {
  const s = props.store;
  const id = () => props.item().id;
  return (
    <View {...asGroup} testID={`approval-queued:${id()}`} accessibilityLabel={`等你批准：${askedSummary(props.item())}`}
      class="min-h-10 flex-row items-center gap-2 rounded-xl border border-hairline bg-fill-weak py-1 pl-3 pr-1.5">
      <ShieldGlyph tone="waiting" />
      <Text class="min-w-0 flex-1 text-[13px] text-subtitle" classList={{ truncate: !wholeSummary(props.item()) }}>{summaryOf(props.item())}</Text>
      <ChoiceButton testID={`approval-show:${id()}`} label="显示" variant="tertiary" compact onPress={() => showApproval(s, id())} />
    </View>
  );
}

export function ApprovalCard(props: { item: () => ApprovalItem; store: Store; covered?: () => boolean }) {
  const s = props.store;
  const id = () => props.item().id;
  const pending = () => props.item().state === "pending";
  const historical = () => pending() && s.approvalReadOnly();
  const queue = approvalQueue(s);
  // The first time this client shows the request a screen reader hears it. Nothing takes the keyboard focus.
  if (pending() && !historical()) noteArrival(s, id(), askedSummary(props.item()));
  return (
    <DecisionFold pending={pending()}>
    <If when={pending()} else={<ApprovalReceipt item={props.item} store={s} />}>
      <If when={!historical() && queue.queued(id())} else={<OpenApproval item={props.item} store={s} others={queue.others(id())} covered={props.covered} />}>
        <QueueRow item={props.item} store={s} />
      </If>
    </If>
    </DecisionFold>
  );
}

function ApprovalCommandBody(props: {
  id: () => string;
  item: () => ApprovalItem;
  project: () => string;
  machine: () => string;
  command: () => string;
  unfolded: () => boolean;
  cmd: ReturnType<typeof createCommandLock>;
}) {
  let boxRef: ViewRef | undefined;
  return (
    <View class="gap-1.5">
      <Text class="text-[13px] text-description">{`想在${props.project() || props.machine() ? ` ${props.project() || props.machine()} ` : ""}执行`}</Text>
      <If when={props.command()}>
        <View ref={(ref) => { boxRef = ref ?? undefined; }} testID={`command:${props.id()}`} class="rounded-lg bg-fill-weak px-2.5 py-2">
          <If when={!props.cmd.showFoldedPreview()} else={
            <Text class="line-clamp-3 select-text font-mono text-[13px] leading-[18px] text-title">{props.cmd.previewText()}</Text>
          }>
            <Each of={[props.cmd.stateKey()]} key={(k) => k}>
              {(k) => (
                <ApprovalCommand
                  text={props.command()}
                  testID={`full-command:${props.id()}`}
                  clampLines={props.unfolded() ? undefined : COMMAND_LINES}
                  onClamp={props.unfolded() ? undefined : props.cmd.setWrapped}
                  onRendered={props.cmd.onRenderedFor(k())}
                  viewportRef={() => boxRef}
                />
              )}
            </Each>
          </If>
        </View>
        <If when={props.cmd.cue()}><Text testID={`command-hidden:${props.id()}`} class="text-xs text-description">{props.cmd.cue()}</Text></If>
      </If>
      <If when={props.item().reason}>
        <Text class="text-[13px] text-description">{`原因：${props.item().reason}`}</Text>
      </If>
    </View>
  );
}

function ApprovalFileChangeBody(props: { id: () => string; item: () => ApprovalItem }) {
  return (
    <>
      <View class="flex-row items-baseline gap-2">
        <Text class="text-sm font-semibold text-title">{props.item().command}</Text>
        <If when={props.item().counts && (props.item().counts!.added || props.item().counts!.removed)}>
          <Text testID={`approval-counts:${props.id()}`} class="font-mono text-xs text-description">{`+${props.item().counts!.added} −${props.item().counts!.removed}`}</Text>
        </If>
      </View>
      <If when={props.item().diffs?.length} else={
        <If when={props.item().diff}>{(d) => <DiffBlock testID={`approval-diff:${props.id()}`} diff={d} />}</If>
      }>
        <View testID={`approval-diff:${props.id()}`} class="gap-2">
          <Each of={props.item().diffs ?? []} key={change => change.index}>
            {change => <DiffBlock diff={() => change().diff} />}
          </Each>
        </View>
      </If>
    </>
  );
}

function ApprovalNetworkBody(props: { item: () => ApprovalItem }) {
  return (
    <>
      <Text class="text-sm font-semibold text-title">{props.item().command}</Text>
      <If when={props.item().network?.endpoint} else={
        <View class="gap-1">
          <Each of={networkApprovalLines(props.item())} key="index">
            {(line) => <Text class="text-xs text-description">{line()}</Text>}
          </Each>
        </View>
      }>
        {(endpoint) => (
          <View class="max-w-full self-start rounded-full bg-fill-weak px-2.5 py-1.5">
            <Text class="font-mono text-xs text-title">{formatNetworkEndpoint(endpoint())}</Text>
          </View>
        )}
      </If>
      <If when={props.item().reason}>
        <Text class="text-xs text-description">{`原因：${props.item().reason}`}</Text>
      </If>
    </>
  );
}

function ApprovalToolBody(props: { id: () => string; item: () => ApprovalItem; store: Store; tool: () => NonNullable<ApprovalItem["tool"]> }) {
  return (
    <>
      <View class="flex-row items-center gap-2.5">
        <If when={!builtin(props.item())}>
          <View class="h-7 w-7 items-center justify-center rounded-lg bg-primary">
            <Text class="text-xs font-semibold text-primary-foreground">{props.tool().server.slice(0, 1).toUpperCase()}</Text>
          </View>
        </If>
        <View class="flex-1">
          <If when={props.item().toolSearch} else={<>
            <Text class="select-text text-sm font-semibold text-title">{props.tool().label ?? (builtin(props.item()) ? props.item().command : `${props.tool().server} · ${props.tool().name}`)}</Text>
            <If when={props.tool().scopeNote}>
              <Text class="text-xs text-description">{props.tool().scopeNote}</Text>
            </If>
          </>}>
            <ToolSearchLines item={props.item} />
          </If>
        </View>
      </View>
      <If when={props.tool().args.length}>
        <View testID={`tool-args:${props.id()}`} class="gap-1 rounded-[10px] bg-fill-weak px-3 py-2.5">
          <Each of={props.tool().args} key="index">
            {(row) => (
              <View accessible accessibilityLabel={`${row()[0]}：${row()[1]}`} class="flex-row gap-3.5">
                <Text class="min-w-10 shrink-0 text-[13px] text-description">{row()[0]}</Text>
                <Text class="flex-1 font-mono text-xs leading-5 text-title">{row()[1]}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
      <RawData store={props.store} itemId={props.id()} raw={props.item().raw} label="查看原始参数" />
    </>
  );
}

/** A mediated runtime's request: its title line, then every bound field exactly (ExactRows). */
function ApprovalExactBody(props: { id: () => string; item: () => ApprovalItem; store: Store; exact: () => NonNullable<ApprovalItem["exact"]> }) {
  return (
    <>
      <View class="flex-row items-center gap-2.5">
        <View class="h-7 w-7 items-center justify-center rounded-lg bg-primary">
          <Text class="text-xs font-semibold text-primary-foreground">{props.exact().title.slice(0, 1).toUpperCase()}</Text>
        </View>
        <View class="flex-1">
          <Text class="select-text text-sm font-semibold text-title">{props.exact().title}</Text>
          <If when={props.exact().note}><Text class="text-xs text-description">{props.exact().note}</Text></If>
        </View>
      </View>
      <ExactRows testID={`tool-args:${props.id()}`} sections={() => props.exact().sections} />
      {/* What the approval covers, in plain words (an edit replaces one piece of text, or writes the whole file). */}
      <Each of={props.exact().notes ?? []} key="index">
        {(note) => <Text testID={`exact-note:${props.id()}`} class="text-xs text-description">{note()}</Text>}
      </Each>
      <If when={props.item().reason}>
        <Text class="text-xs text-description">{`原因：${props.item().reason}`}</Text>
      </If>
      <RawData store={props.store} itemId={props.id()} raw={props.item().raw} label="查看原始参数" />
    </>
  );
}

/** A spawn approval that names an execution profile: where it runs, what the profile means, that it is once only, and what the
 * target machine is expected to do; or, for a profile this client cannot show, why it cannot be approved here. */
function ApprovalProfileBody(props: { id: () => string; shown: () => { view?: SourceApprovalView; blocked?: string } }) {
  return (
    <If when={props.shown().view} else={
      <Text testID={`approval-profile-blocked:${props.id()}`} class="text-xs leading-5 text-warning-fg">{props.shown().blocked ?? ""}</Text>
    }>
      {(view) => (
        <View testID={`approval-profile:${props.id()}`} class="gap-2 rounded-[10px] bg-fill-weak px-3 py-2.5">
          <Text class="text-sm font-semibold text-title">{view().title}</Text>
          <Each of={view().targets}>{(line) => <Text class="text-[13px] leading-5 text-body">{line()}</Text>}</Each>
          <View class="gap-1">
            <Each of={view().statement}>{(line) => <Text class="text-xs leading-5 text-description">{`· ${line()}`}</Text>}</Each>
          </View>
          <Text testID={`approval-profile-once:${props.id()}`} class="text-xs leading-5 text-subtitle">{view().once}</Text>
          <Each of={view().expectations}>{(line) => <Text class="text-xs leading-5 text-subtitle">{line()}</Text>}</Each>
        </View>
      )}
    </If>
  );
}

function ApprovalRememberBox(props: {
  id: () => string;
  item: () => ApprovalItem;
  store: Store;
  pin: () => ReturnType<typeof confirmation>;
  choices: () => ReturnType<typeof approvalChoices>;
  preview: () => string;
  shownPreview: () => string;
  longPreview: () => boolean;
  expanded: () => boolean;
  previewKey: () => string;
  previewLocked: () => boolean;
  locked: () => boolean;
  busy: () => boolean;
  choice: () => ReturnType<typeof pressed>;
  inCard: () => boolean;
  confirmGuard: ReturnType<typeof decisionGuard>;
  guard: ReturnType<typeof heldKeyGuard>;
  track: (kind: string) => { onFocus: () => void; onBlur: () => void };
  onPreviewRenderedFor: (key: string) => (verified: string | null) => void;
  onTogglePreview: () => void;
}) {
  return (
    <View testID={`remember:${props.id()}`} class="gap-2 rounded-[10px] bg-fill-weak px-3 py-2.5">
      <View class="flex-row flex-wrap items-center gap-2">
        <If when={!props.longPreview() || props.expanded()} else={<Text testID={`remember-preview:${props.id()}`} accessibilityLabel={props.shownPreview()} class="min-w-0 flex-1 select-text text-[13px] text-body">{props.shownPreview()}</Text>}>
          <Each of={[props.previewKey()]} key={(k) => k}>
            {(k) => <ApprovalCommand text={props.preview()} testID={`remember-preview:${props.id()}`} class="min-w-0 flex-1"
              textClass="select-text text-[13px] text-body" label="完整操作" onRendered={props.onPreviewRenderedFor(k())} />}
          </Each>
        </If>
        <If when={props.pin() && (props.pin()!.scope === "project" || props.pin()!.scope === "machine") && props.choices().remember.length > 1}>
          <View role="radiogroup" class="flex-row gap-1.5">
            <Each of={props.choices().remember} key={(x) => x}>
              {(scope) => (
                <View
                  role="radio"
                  testID={`remember-scope:${props.id()}:${scope()}`}
                  disabled={props.locked()}
                  accessibilityState={{ selected: props.pin()?.scope === scope(), disabled: props.locked() }}
                  onPress={() => { if (!props.locked()) chooseScope(props.store, props.item(), scope()); }}
                  class="h-[26px] flex-row items-center rounded-full px-2.5"
                  classList={{ "bg-primary": props.pin()?.scope === scope(), "bg-fill": props.pin()?.scope !== scope() }}
                >
                  <Text class={`text-xs ${props.pin()?.scope === scope() ? "text-primary-foreground" : "text-subtitle"}`}>{SCOPE_LABEL[scope()]}</Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
      <If when={props.longPreview()}>
        <View class="flex-row items-center gap-2">
          <Button testID={`remember-expand:${props.id()}`} label={props.expanded() ? "收起" : "展开完整内容"} variant="tertiary" compact {...props.track("expand")} onPress={props.onTogglePreview} />
          <If when={!props.expanded()}>
            <Text testID={`remember-hidden:${props.id()}`} class="text-xs text-description">{`${hiddenCue(props.preview(), props.shownPreview())}，展开后才能确认`}</Text>
          </If>
        </View>
      </If>
      <View ref={props.confirmGuard.rowRef} onLayout={props.confirmGuard.onLayout} class="flex-row items-center gap-2">
        <ChoiceButton testID={`remember-confirm:${props.id()}`} label="确认" variant="primary" compact locked={props.locked() || props.confirmGuard.locked() || props.previewLocked()} busy={props.choice() === "confirm"}
          {...props.track("confirm")} press={props.confirmGuard.press("confirm", () => { if (props.guard.allows() && !props.locked() && !props.previewLocked()) void confirmGrant(props.store, props.item()); })} />
        <ChoiceButton testID={`remember-cancel:${props.id()}`} label="取消" variant="tertiary" compact locked={props.busy()} hint={props.inCard() ? "Esc" : undefined} {...props.track("cancel")}
          onPress={() => closeConfirm(props.store, props.item())} />
      </View>
    </View>
  );
}

function OpenApproval(props: { item: () => ApprovalItem; store: Store; others: number; covered?: () => boolean }) {
  const s = props.store;
  // The list may hand a row that is being taken away a null item for a moment before it disposes it: nothing in the card reads through that.
  const id = () => props.item()?.id ?? "";
  const pending = () => props.item()?.state === "pending";
  const historical = () => pending() && s.approvalReadOnly();
  const covered = () => Boolean(props.covered?.());
  const type = () => props.item().type ?? "command";
  const menu = () => s.card<boolean>(id(), "menu", false);
  const unfolded = () => s.card<boolean>(id(), "unfolded", false);
  const feedback = () => s.card<string>(id(), "feedback", "");
  const reject = () => rejectDecision(props.item());
  // Decline with words is a decision like the buttons: it waits out the dwell and signs only what was reviewed.
  const declineWithFeedback = () => { if (!locked()) void rejectWithFeedback(s, props.item(), feedback(), reviewed.get()); };
  let card: ViewRef | undefined;
  let primary: ViewRef | undefined;
  const choices = () => approvalChoices(props.item());
  const busy = () => sending(s, props.item());
  const choice = () => pressed(s, props.item());
  const guard = heldKeyGuard();
  const reviewed = reviewedFrame(props.item);
  const press = (button: string, run: () => void, opts?: { narrow?: boolean }) => reviewed.press(button, () => { if (!covered() && guard.allows()) run(); }, opts);
  const locked = () => busy() || reviewed.settling() || covered();
  // The confirmation of a remembered scope is a decision of its own: its button waits out its own delay from the moment it opens.
  const confirmGuard = decisionGuard({ key: () => { const p = confirmation(s, props.item()); return p ? `${approvalGuardKey(props.item())}|${p.scope}` : ""; }, delayMs: () => dwell.confirmMs });
  // Which control of the card has the keyboard focus (by a Tab or a click on it), "" for none. The card is ARMED only
  // while a DECISION button has it (批准一次, 拒绝, a scope button): then the hints show and S A ⌫ Esc act. A toggle, the
  // menu button, 确认 or 取消, the card body: nothing is armed, so a click there followed by a key decides nothing. ⏎ is
  // never bound by the card: on any focused button it is that button's own press, so it can only do what that button says.
  const DECISION_KINDS = new Set(["approve", "decline", "stop", "session", "always"]);
  const focusKind = () => s.card<string>(id(), "focusKind", "");
  const focused = () => DECISION_KINDS.has(focusKind());
  const inCard = () => focusKind() !== "";
  const hint = (key: string) => focused() && windowSize().width >= 400 ? key : undefined;
  // The card itself has the focus (Tab then goes to 批准一次). Focus is the person's own (a click, a Tab, or the key that goes
  // to the next waiting item); never ours otherwise.
  const onCard = signal(false);
  const focusRequest = cardFocus(s, id);
  effect(() => {
    if (!focusRequest.at() || historical()) return;
    requestAnimationFrame(() => {
      card?.focus();
      focusRequest.done();
    });
  });
  const track = (kind: string) => ({
    onFocus: () => { onCard.set(false); s.setCard(id(), { focusKind: kind, focused: DECISION_KINDS.has(kind) }); },
    onBlur: () => { guard.up(); if (focusKind() === kind) s.setCard(id(), { focusKind: "", focused: false }); },
  });
  // The card goes (decided, folded to a row, another thread): no key state is left behind in the store.
  // The dropdown does not stay open in the store either: a card that folds to a row and opens again starts closed.
  cleanup(() => {
    if (focusKind() || menu()) s.setCard(id(), { focusKind: "", focused: false, menu: false });
  });
  // S A ⌫ Esc act on this card only while a decision button has the focus (bound per card, never while typing in a field).
  // Esc closes an open menu or confirmation first and only then declines. Not armed but a control of the card has the focus
  // and a menu or confirmation is open: Esc closes it and does nothing else. None repeats while the key is held.
  effect(() => {
    if (!pending() || historical() || covered() || (!inCard() && !menu() && !confirmation(s, props.item()))) return;
    const closeFirst = () => {
      if (menu()) { s.setCard(id(), { menu: false }); return true; }
      return false;
    };
    if (focused()) {
      const key = (name: ApprovalKey) => () => { if (!locked()) approvalKey(s, props.item(), name, reviewed.get()); };
      return keymap.bind({
        backspace: key("decline"),
        escape: () => { if (!closeFirst() && !locked()) approvalKey(s, props.item(), "escape", reviewed.get()); },
      }, { when: "notEditing", repeat: false });
    }
    if (menu() || confirmation(s, props.item())) {
      return keymap.bind("escape", () => { if (!closeFirst()) closeConfirm(s, props.item()); }, { when: "notEditing", repeat: false });
    }
  });
  const pin = () => confirmation(s, props.item());
  effect(() => dropStalePin(s, props.item()));
  const asking = () => !!pin() && !!confirmText(props.item(), pin()!.scope);
  /** "将记住这一个精确操作：运行 bun test src/a.test.ts · 范围：此项目": exactly the bound action, nothing broader. */
  const preview = () => { const p = pin(); return p ? confirmText(props.item(), p.scope) ?? "" : ""; };
  const notice = () => s.card<string>(id(), "notice", "");
  // A long exact action is collapsed to its start until expanded; the confirmation always covers all of it
  // and stays locked until ApprovalCommand verifies the complete preview is visibly rendered.
  const expanded = () => s.card<boolean>(id(), "expanded", false);
  const longPreview = () => preview().length > PREVIEW_CHARS;
  const shownPreview = () => longPreview() && !expanded() ? `${preview().slice(0, PREVIEW_CHARS - 1)}…` : preview();
  const previewKey = () => `${approvalGuardKey(props.item())}|${pin()?.scope ?? ""}|${expanded() ? "open" : "folded"}|${preview()}`;
  const renderedPreviewKey = signal<string | null>(null);
  const onPreviewRenderedFor = (expectedKey: string) => (verified: string | null) => {
    if (verified !== null && verified === preview() && expectedKey === previewKey()) {
      renderedPreviewKey.set(expectedKey);
    } else if (verified === null && renderedPreviewKey() === expectedKey) {
      renderedPreviewKey.set(null);
    }
  };
  const previewLocked = () => covered() || !preview() || (longPreview() && !expanded()) || renderedPreviewKey() !== previewKey();
  const togglePreview = () => {
    renderedPreviewKey.set(null);
    s.setCard(id(), { expanded: !expanded() });
  };
  // Shared folding + fail-closed render verification: every command starts locked until complete visible layout is verified.
  const command = () => props.item().command;
  const cmd = createCommandLock({
    active: () => type() === "command" && !props.item().exact,
    text: command,
    identity: () => approvalGuardKey(props.item()),
    unfolded,
    setUnfolded: (next) => s.setCard(id(), { unfolded: next }),
    covered,
  });
  const commandLocked = cmd.locked;
  // The dropdown's items: every scope the request offers and the card can state exactly. The keys S and A open the
  // confirmation of the session scope and of the narrower remembered one, as the items do. The menu is nsh's `Menu`: a
  // press outside it, Esc, choosing an item and Tab leaving it close it, and its trigger and items are the menu button
  // pattern for assistive technology; the card only mirrors whether it is open (so a key or a fold can close it).
  const fullAccessOpen = signal(false);
  const where = () => approvalWhere(s, props.item());
  const profileView = () => profileApprovalView(s, props.item());
  const project = () => approvalProject(s, props.item());
  const result = () => approvalResult(s, props.item());

  return (
    <View {...asGroup}
      ref={(ref) => { card = ref; }}
      focusable={!historical()}
      accessibilityLabel={historical() ? undefined : `需要你批准：${askedSummary(props.item())}`}
      // Tab from the card itself goes to 批准一次; never trapped: while the card is locked (or it has no such control) Tab goes on as usual.
      captureKeys={onCard() && !locked() && !historical() ? ["tab"] : "none"}
      // A click on the card takes the focus for it (so Tab goes on from here), and arms nothing: on its header and on its blank
      // strips only. Both are raw touches, not press handlers (a view that takes presses is one accessibility element and would hide the
      // card's texts and buttons from a screen reader). Touch handlers bubble, so the body's handler separates its own blank
      // from a touch that landed on a child (`touchedSelf`, ui/kit.tsx); a touch on a command, a tool's text, a button or the field
      // does not focus the card, which also keeps a text selection from losing the focus.
      onFocus={() => { guard.up(); onCard.set(true); }}
      onBlur={() => { guard.up(); onCard.set(false); }}
      onKeyDown={(e) => {
        guard.down(e);
        if (e.key === "Tab" && !e.modifiers.shift && onCard() && !locked()) primary?.focus();
      }}
      onKeyUp={() => guard.up()}
    >
      <TaskCard
        testID={`approval:${id()}`}
        // The one named group of a waiting card is the outer one (it carries the summary); a decided one is named here.
        label={historical() ? "历史审批" : undefined}
        onHeaderTouch={() => { if (!historical()) card?.focus(); }}
        onBlankTouch={() => { if (!historical()) card?.focus(); }}
        ring={historical() ? "neutral" : "warning"}
        icon="shield"
        header={<Origin what={props.item().networkHost ? NETWORK_TITLE : props.item().toolSearch ? TOOL_SEARCH_TITLE : "需要批准"} machine={where().machine} runtime={where().runtime} />}
        badge={<Badge text={historical() ? "历史审批" : "等你批准"} tone={historical() ? "muted" : "warning"} />}
      >
        {/* A mediated runtime's request (Antigravity, DSH) is shown exactly, in place of the usual body. */}
        <If when={props.item().exact}>
          {(exact) => <ApprovalExactBody id={id} item={props.item} store={s} exact={exact} />}
        </If>
        <If when={type() === "command" && !props.item().exact}>
          <ApprovalCommandBody id={id} item={props.item} project={project} machine={() => where().machine} command={command} unfolded={unfolded} cmd={cmd} />
        </If>
        <If when={type() === "file_change" && !props.item().exact}>
          <ApprovalFileChangeBody id={id} item={props.item} />
        </If>
        <If when={type() === "network"}>
          <ApprovalNetworkBody item={props.item} />
        </If>
        <If when={type() === "tool" && !props.item().exact ? props.item().tool : undefined}>
          {(tool) => <ApprovalToolBody id={id} item={props.item} store={s} tool={tool} />}
        </If>
        <If when={profileView()}>
          {(shown) => <ApprovalProfileBody id={id} shown={shown} />}
        </If>

        <If
          when={!historical()}
          else={
            <Text testID={`approval-result:${id()}`} class="text-xs text-helper">{result()}</Text>
          }
        >
          <View ref={reviewed.rowRef} onLayout={reviewed.onLayout} class="flex-row flex-wrap items-center gap-2">
            {/* A card that names a profile this client cannot show has no approve control at all; one it can show is approved once,
                with that profile, and remembers nothing. */}
            <If when={!profileView()?.blocked}>
              <ChoiceButton ref={(ref) => { primary = ref ?? undefined; }} testID={`approve:${id()}`} variant="primary" label={profileView()?.view?.approve ?? "批准一次"} locked={locked() || commandLocked()} busy={choice() === "approve"}
                hint={hint("⏎")} {...track("approve")} press={press("approve", () => {
                  if (!locked() && !commandLocked() && !(props.item().profile && imeComposing())) void approveOnce(s, props.item(), reviewed.get());
                })} />
            </If>
            <If when={!props.item().profile}>
              <AllowMoreMenu item={props.item} store={s} locked={locked} track={track("menu")} onOpenFullAccess={() => fullAccessOpen.set(true)} />
            </If>
            <If when={reject() === "decline"}>
              <ChoiceButton testID={`decline:${id()}`} variant="secondary" label="拒绝" locked={locked()} busy={choice() === "decline"}
                hint={hint("⌫ Esc")} {...track("decline")} press={press("decline", () => { if (!locked()) void rejectApproval(s, props.item(), reviewed.get()); }, { narrow: true })} />
            </If>
            <If when={props.item().canStopTurn}>
              <ChoiceButton testID={`stop-turn:${id()}`} variant="secondary" label={STOP_TURN_LABEL} locked={locked()} busy={choice() === "cancel"} {...track("stop")}
                press={press("stop", () => { if (!locked()) void stopApprovalTurn(s, props.item(), reviewed.get()); }, { narrow: true })} />
            </If>
            <If when={type() === "command" && command() && cmd.clamped()}>
              <ChoiceButton testID={`command-toggle:${id()}`} variant="tertiary" compact label={unfolded() ? "收起" : "展开"}
                trailing={unfolded() ? undefined : "chevronDown"} {...track("toggle")} onPress={cmd.toggle} />
            </If>
          </View>
          <FullAccessConfirmDialog
            open={fullAccessOpen}
            item={props.item}
            store={s}
            reviewed={reviewed.get}
            commandLocked={() => commandLocked() || covered()}
            onClose={() => fullAccessOpen.set(false)}
          />
          <If when={notice()}>
            <Text testID={`approval-notice:${id()}`} class="text-xs text-warning-fg">{notice()}</Text>
          </If>
          <If when={asking()}>
            <ApprovalRememberBox
              id={id}
              item={props.item}
              store={s}
              pin={pin}
              choices={choices}
              preview={preview}
              shownPreview={shownPreview}
              longPreview={longPreview}
              expanded={expanded}
              previewKey={previewKey}
              previewLocked={previewLocked}
              locked={locked}
              busy={busy}
              choice={choice}
              inCard={inCard}
              confirmGuard={confirmGuard}
              guard={guard}
              track={track}
              onPreviewRenderedFor={onPreviewRenderedFor}
              onTogglePreview={togglePreview}
            />
          </If>
          <If when={type() === "tool" && reject() === "decline"}>
            <View class="h-9 flex-row items-center gap-2 rounded-[10px] border border-border pl-3 pr-2">
              <Input
                testID={`deny-feedback:${id()}`}
                accessibilityLabel="拒绝并说明"
                placeholder="拒绝，并告诉它怎么做（例如：先部署到 staging）"
                value={feedback()}
                onChange={({ value }) => s.setCard(id(), { feedback: value })}
                onSubmit={declineWithFeedback}
                disabled={locked()}
                class="flex-1 text-[13px] text-body placeholder:text-helper"
              />
              <If when={choice() === "feedback"} else={<Kbd>⏎</Kbd>}>
                <BusyRing testID={`deny-feedback:${id()}:busy`} />
              </If>
            </View>
          </If>
        </If>
      </TaskCard>
      <If when={props.others > 0}>
        <Text testID={`approval-more:${id()}`} class="px-1 pt-1.5 text-xs text-description">{`还有 ${props.others} 个在等你`}</Text>
      </If>
    </View>
  );
}
