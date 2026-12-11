// The controls of work paused at a usage limit (§8.8, §8.1b, §5.7), shared by the desktop and the phone: 改派 with its
// destination list, carry toggle and excerpt, 放弃原尝试, the lines a card says about retirement and carried context, and
// the confirmation of switching a paused thread's runtime. Each control exists only where the store offers it, and nothing
// is signed until the person confirms.
import { type JSX, signal, Scroll, Text, View, windowSize } from "nsh";
import { Dialog, Sheet } from "nsh/base";
import {
  abandonedText, ACCOUNT_NOTE, CARRY_LABEL, CARRY_NOTE, carryStatements, CARRY_ON_LABEL, DISPATCH_UNKNOWN, END_LABEL,
  excerptSize, GIVE_UP_LABEL, giveUpConfirmation, mustReadExcerpt, PREVIEW_RETRY_LABEL, REASSIGN_LABEL, REASSIGN_TITLE,
  REASSIGN_TO_LABEL, retirementText, SCROLL_TO_END, SWITCH_LABEL, VIEW_EXCERPT, type ReassignRow,
} from "../data/paused-actions";
import type { SubtaskState, ThreadId } from "../data/types";
import type { Store } from "../store";
import { imeComposing } from "./ime";
import { Button } from "./kit";
import { Bullets } from "./settings/AccountPage";

/** A centred dialog, or a bottom sheet where a phone-width window has no room for one. */
function Surface(props: { id: string; title: string; close: () => void; children: JSX.Element }) {
  const body = () => (
    <View testID={props.id} class="gap-3.5">
      <Text class="text-lg font-medium leading-[26px] text-title">{props.title}</Text>
      <Scroll class="shrink" contentClass="gap-3.5 pb-1" style={{ maxHeight: Math.max(200, windowSize().height - 140) }}>
        {props.children}
      </Scroll>
    </View>
  );
  return (
    <If when={windowSize().width < 768} else={
      <Dialog open accessibilityLabel={props.title} backdropClass="bg-overlay" onOpenChange={({ open }) => { if (!open) props.close(); }}
        style={{ width: Math.min(480, windowSize().width - 32), marginLeft: Math.max(16, (windowSize().width - 480) / 2), marginTop: 48 }}
        class="rounded-2xl bg-surface px-6 py-5 shadow-lg">
        {body()}
      </Dialog>
    }>
      <Sheet open accessibilityLabel={props.title} side="bottom" closeOnSwipe onOpenChange={({ open }) => { if (!open) props.close(); }}
        popupClass="rounded-t-[20px] bg-surface p-4 shadow-lg" backdropClass="bg-overlay" popupStyle={{ maxHeight: windowSize().height - 32 }}>
        {body()}
      </Sheet>
    </If>
  );
}

/**
 * What one subtask card says and offers about its paused or unretired attempt: 改派, the retirement lines, 放弃原尝试, the
 * abandoned attempt, and whether the carried context arrived.
 */
export function PausedSubtaskControls(props: {
  store: Store; parent: () => ThreadId | null; item: () => string; state: () => SubtaskState; primary?: boolean;
}) {
  const p = props.store.paused;
  const parent = () => props.parent();
  const fields = () => parent() ? p.fields(parent()!, props.item()) : undefined;
  const offer = () => parent() ? p.offerOf(parent()!, props.item()) : undefined;
  const giveUp = () => parent() ? p.giveUpOffer(parent()!, props.item()) : undefined;
  const lines = () => {
    const current = fields();
    return current ? retirementText(current, p.writerId(parent()!), p.machineName) : [];
  };
  const abandoned = () => {
    const current = fields()?.abandoned;
    if (!current) return;
    return abandonedText(current, props.state(), p.attemptOf(parent()!, props.item()), p.machineName,
      new Date(current.at).toLocaleString("zh-CN", { hour12: false }));
  };
  const delivery = () => parent() ? p.delivery(parent()!, props.item()) : undefined;
  const message = () => parent() ? p.note(parent()!, props.item()) : undefined;
  return (
    <View class="gap-1">
      <If when={fields()?.dispatchUnknown}>
        <Text testID={`paused-dispatch-unknown:${props.item()}`} class="text-xs text-warning-fg">{DISPATCH_UNKNOWN}</Text>
      </If>
      <Each of={lines()}>
        {(line) => <Text testID={`paused-retirement:${props.item()}`} class="text-xs leading-5 text-description">{line()}</Text>}
      </Each>
      <If when={abandoned()}>
        {(text) => <Text testID={`paused-abandoned:${props.item()}`} class="text-xs leading-5 text-description">{text()}</Text>}
      </If>
      <If when={delivery()}>
        {(text) => <Text testID={`paused-delivery:${props.item()}`} class="text-xs leading-5 text-description">{text()}</Text>}
      </If>
      <If when={offer() || giveUp()}>
        <View class="flex-row flex-wrap gap-2">
          <If when={offer()}>
            <Button testID={`paused-reassign:${props.item()}`} label={props.primary ? REASSIGN_TO_LABEL : REASSIGN_LABEL}
              variant={props.primary ? "primary" : "secondary"} onPress={() => p.openReassign(parent()!, [props.item()])} />
          </If>
          <If when={giveUp()}>
            <Button testID={`paused-give-up:${props.item()}`} label={GIVE_UP_LABEL} variant="secondary"
              onPress={() => p.requestGiveUp(parent()!, props.item())} />
          </If>
        </View>
      </If>
      <If when={message()}>{(text) => <Text testID={`paused-note:${props.item()}`} class="text-xs text-danger">{text()}</Text>}</If>
    </View>
  );
}

function DestinationRow(props: { row: () => ReassignRow; picked: boolean; onPick: () => void }) {
  const row = () => props.row();
  const title = () => `${row().machine} · ${row().runtime}`;
  return (
    <If when={!row().disabled} else={
      <View accessible testID={`reassign-row:${row().key}`} accessibilityState={{ disabled: true }}
        accessibilityLabel={`${title()}，${row().disabled}，不可选`} class="gap-0.5 rounded-[10px] px-2.5 py-2 opacity-55">
        <Text class="text-[13px] text-title">{title()}</Text>
        <Text class="text-xs text-warning-fg">{row().disabled ?? ""}</Text>
      </View>
    }>
      <View role="button" testID={`reassign-row:${row().key}`} accessibilityState={{ selected: props.picked }}
        accessibilityLabel={`${title()}，${ACCOUNT_NOTE}`} onPress={props.onPick}
        class="gap-0.5 rounded-[10px] px-2.5 py-2 hover:bg-fill-weak active:bg-fill focus-visible:ring-2 focus-visible:ring-ring"
        classList={{ "bg-fill-weak": props.picked }}>
        <Text class="text-[13px] text-title">{row().online ? title() : `${title()} · 离线`}</Text>
        <Text class="text-xs text-description">{ACCOUNT_NOTE}</Text>
      </View>
    </If>
  );
}

/** An excerpt not here yet: being read, or why it could not be, with 重试 where asking again can help. */
function Unread(props: { store: Store; items: string[] }) {
  const p = props.store.paused;
  const failure = () => p.previewFailure(props.items);
  return (
    <View class="gap-1">
      <Text testID="reassign-excerpt-status" class="text-xs text-description">{failure()?.failed ?? "正在读取摘要…"}</Text>
      <If when={failure()?.retry}>
        <View class="flex-row">
          <Button testID="reassign-excerpt-retry" label={PREVIEW_RETRY_LABEL} variant="tertiary" compact onPress={p.retryPreviews} />
        </View>
      </If>
    </View>
  );
}

/** The excerpt itself: shown in full and read to its end when it leaves the machine, else behind 查看摘要. */
function Excerpt(props: { store: Store; item: string }) {
  const p = props.store.paused;
  const expanded = signal(false);
  let viewport = 0;
  let content = 0;
  const fits = () => { if (viewport > 0 && content > 0 && content <= viewport + 4) p.markRead(); };
  const entry = () => p.sheet()?.previews[props.item];
  const preview = () => { const current = entry(); return current && "preview" in current ? current.preview : undefined; };
  const across = () => {
    const sheet = p.sheet();
    const row = p.picked();
    const offer = sheet && p.offerOf(sheet.parent, props.item);
    return !!offer && !!row && mustReadExcerpt(offer, row);
  };
  const text = () => (
    <Scroll testID={`reassign-excerpt:${props.item}`} class="max-h-[240px] rounded-lg bg-fill-weak px-3 py-2" scrollEventThrottle={50}
      onLayout={({ bounds }) => { viewport = bounds.size.height; fits(); }}
      onScroll={(e) => { if (e.offset.y + e.size.height >= e.contentSize.height - 8) p.markRead(); }}>
      <View selectable onLayout={({ bounds }) => { content = bounds.size.height; fits(); }}>
        <Text class="text-[12px] leading-[18px] text-body">{preview()?.text ?? ""}</Text>
      </View>
    </Scroll>
  );
  return (
    <If when={preview()} else={<Unread store={props.store} items={[props.item]} />}>
      {(current) => (
        <View class="gap-1.5">
          <Text testID={`reassign-excerpt-size:${props.item}`} class="text-xs text-description">{excerptSize(current())}</Text>
          <If when={across()} else={<>
            <View class="flex-row">
              <Button testID={`reassign-view:${props.item}`} label={expanded() ? "收起摘要" : VIEW_EXCERPT} variant="tertiary" compact
                onPress={() => expanded.update(open => !open)} />
            </View>
            <If when={expanded()}>{text()}</If>
          </>}>
            {text()}
          </If>
        </View>
      )}
    </If>
  );
}

function ReassignDialog(props: { store: Store }) {
  const p = props.store.paused;
  const sheet = () => p.sheet()!;
  const group = () => sheet().items.length > 1;
  const offer = () => p.offerOf(sheet().parent, sheet().items[0]!);
  const row = () => p.picked();
  const statements = () => { const o = offer(); const r = row(); return o && r && sheet().carry ? carryStatements(o, r) : []; };
  const across = () => { const o = offer(); const r = row(); return !!o && !!r && mustReadExcerpt(o, r); };
  const confirm = () => { if (!imeComposing()) void p.confirmReassign(); };
  return (
    <Surface id="reassign-dialog" title={group() ? `改派 ${sheet().items.length} 个子任务` : REASSIGN_TITLE} close={p.closeReassign}>
      <View class="gap-3.5">
        <View testID="reassign-rows" class="gap-0.5">
          <Each of={p.rows()} key={(r: ReassignRow) => r.key}>
            {(r) => <DestinationRow row={r} picked={sheet().picked === r().key} onPick={() => p.pick(r().key)} />}
          </Each>
        </View>
        <If when={row()}>
          <View class="gap-2">
            <View role="switch" testID="reassign-carry" accessibilityLabel={CARRY_LABEL}
              accessibilityState={{ checked: sheet().carry, disabled: p.carryReason() !== undefined }}
              onPress={() => p.toggleCarry()}
              class="min-h-11 flex-row items-center gap-2.5 rounded-[10px] px-2.5 active:bg-fill"
              classList={{ "opacity-55": p.carryReason() !== undefined }}>
              <View class={`h-4 w-7 shrink-0 justify-center rounded-full px-0.5 ${sheet().carry ? "items-end bg-primary" : "items-start bg-fill-strong"}`}>
                <View class="h-3 w-3 rounded-full bg-primary-foreground" />
              </View>
              <View class="min-w-0 flex-1">
                <Text class="text-[13px] text-subtitle">{CARRY_LABEL}</Text>
                <Text class="text-xs text-description">{p.carryReason() ?? CARRY_NOTE}</Text>
              </View>
            </View>
            <If when={sheet().carry}>
              <View class="gap-2">
                <Each of={statements()}>{(line) => <Text class="text-sm leading-[22px] text-warning-fg">{line()}</Text>}</Each>
                {/* A group's excerpts are fetched for their signatures and not displayed; only a failed read is said. */}
                <If when={!group()}><Excerpt store={props.store} item={sheet().items[0]!} /></If>
                <If when={group() && p.previewFailure(sheet().items)}><Unread store={props.store} items={sheet().items} /></If>
                <If when={across() && !sheet().readToEnd}>
                  <Text testID="reassign-scroll-note" class="text-xs text-description">{SCROLL_TO_END}</Text>
                </If>
              </View>
            </If>
          </View>
        </If>
        <If when={p.confirmation()}>
          {(c) => <View testID="reassign-confirmation"><Bullets lines={c().lines} /></View>}
        </If>
        <View class="mt-1.5 flex-row justify-end gap-2">
          <Button testID="reassign-cancel" label="取消" variant="tertiary" onPress={p.closeReassign} />
          <Button testID="reassign-confirm" label={REASSIGN_LABEL} variant="primary" disabled={!p.ready()} onPress={confirm} />
        </View>
      </View>
    </Surface>
  );
}

function GiveUpDialog(props: { store: Store }) {
  const p = props.store.paused;
  const words = () => giveUpConfirmation(p.machineName(p.giveUpRequest()!.target));
  const close = () => p.giveUpRequest.set(null);
  return (
    <Surface id="give-up-dialog" title={words().title} close={close}>
      <View class="gap-3.5">
        <Bullets lines={words().lines} />
        <View class="mt-1.5 flex-row justify-end gap-2">
          <Button testID="give-up-cancel" label={words().cancel} variant="primary" onPress={close} />
          <Button testID="give-up-confirm" label={words().confirm} variant="secondary"
            onPress={() => { if (!imeComposing()) void p.confirmGiveUp(); }} />
        </View>
      </View>
    </Surface>
  );
}

function SwitchDialog(props: { store: Store }) {
  const p = props.store.paused;
  const request = () => p.switchRequest()!;
  const consent = () => request().consent;
  const sheet = () => { const current = consent(); return current && "sheet" in current ? current.sheet : undefined; };
  const blocked = () => { const current = consent(); return current && "blocked" in current ? current.blocked : undefined; };
  const close = () => p.switchRequest.set(null);
  return (
    <Surface id="paused-switch-dialog" title={sheet()?.title ?? `换成 ${request().runtime}？`} close={close}>
      <View class="gap-3.5">
        <Text class="text-sm leading-[22px] text-body">这一轮不会再续跑；排队的消息会在新运行时上按顺序处理。</Text>
        <If when={sheet()}>
          {(s) => (
            <View class="gap-1.5">
              <Text class="text-sm leading-6 text-body">{s().intro}</Text>
              <Bullets lines={s().lines} />
              <Text class="text-xs leading-5 text-description">{s().footer}</Text>
            </View>
          )}
        </If>
        <If when={blocked()}>{(text) => <Text class="text-sm text-danger">{text()}</Text>}</If>
        <View class="mt-1.5 flex-row justify-end gap-2">
          <Button testID="paused-switch-cancel" label="取消" variant="tertiary" onPress={close} />
          <Button testID="paused-switch-confirm" label={sheet()?.confirm ?? "切换"} variant="primary" disabled={blocked() !== undefined}
            onPress={() => { if (!imeComposing()) void p.confirmSwitch(); }} />
        </View>
      </View>
    </Surface>
  );
}

/** The runtimes of every machine; only the thread's own machine can be picked. */
function SwitchList(props: { store: Store }) {
  const p = props.store.paused;
  return (
    <Surface id="paused-switch-list" title={SWITCH_LABEL} close={() => p.switchOpen.set(false)}>
      <View class="gap-0.5">
        <Each of={p.switchRows()} key={(r) => r.key}>
          {(r) => (
            <If when={!r().disabled} else={
              <View accessible testID={`switch-row:${r().key}`} accessibilityState={{ disabled: true }}
                accessibilityLabel={`${r().machine} · ${r().runtime}，${r().disabled}，不可选`} class="gap-0.5 rounded-[10px] px-2.5 py-2 opacity-55">
                <Text class="text-[13px] text-title">{`${r().machine} · ${r().runtime}`}</Text>
                <Text class="text-xs text-warning-fg">{r().disabled ?? ""}</Text>
              </View>
            }>
              <View role="button" testID={`switch-row:${r().key}`} accessibilityLabel={`换成 ${r().runtime}`}
                onPress={() => p.requestSwitch(r().runtime)}
                class="rounded-[10px] px-2.5 py-2 hover:bg-fill-weak active:bg-fill focus-visible:ring-2 focus-visible:ring-ring">
                <Text class="text-[13px] text-title">{`${r().machine} · ${r().runtime}`}</Text>
              </View>
            </If>
          )}
        </Each>
      </View>
    </Surface>
  );
}

/** The window's one instance of each of these dialogs, so a card that scrolls away does not take its confirmation with it. */
export function PausedDialogs(props: { store: Store }) {
  const p = props.store.paused;
  return (
    <>
      <If when={p.sheet()}><ReassignDialog store={props.store} /></If>
      <If when={p.giveUpRequest()}><GiveUpDialog store={props.store} /></If>
      <If when={p.switchOpen()}><SwitchList store={props.store} /></If>
      <If when={p.switchRequest()}><SwitchDialog store={props.store} /></If>
    </>
  );
}

/** The two controls of a paused thread's strip. */
export function PausedStripActions(props: { store: Store }) {
  const p = props.store.paused;
  return (
    <If when={p.openPause()}>
      <View class="flex-row flex-wrap items-center gap-1.5">
        <Button testID="strip-switch-pause" label={SWITCH_LABEL} variant="tertiary" compact disabled={p.pauseBusy()}
          onPress={() => p.switchOpen.set(true)} />
        <Button testID="strip-end" label={END_LABEL} variant="tertiary" compact disabled={p.pauseBusy() || p.ending()}
          onPress={() => void p.endPause()} />
        <If when={p.endError() ?? p.switchError()}>{(text) => <Text class="text-xs text-danger">{text()}</Text>}</If>
      </View>
    </If>
  );
}

/** After a switch with nothing queued: one tap sends an ordinary message. Nothing is sent by itself. */
export function CarryOnChip(props: { store: Store }) {
  const p = props.store.paused;
  return (
    <If when={p.carryOnShown()}>
      <View class="flex-row px-3 pt-2">
        <View role="button" testID="carry-on" accessibilityLabel={CARRY_ON_LABEL} onPress={() => void p.sendCarryOn()}
          class="h-[28px] justify-center rounded-full bg-fill-weak px-3 active:bg-fill">
          <Text class="text-xs font-medium text-subtitle">{CARRY_ON_LABEL}</Text>
        </View>
      </View>
    </If>
  );
}
