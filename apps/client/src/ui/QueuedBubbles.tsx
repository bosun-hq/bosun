// Messages that wait for this turn to end, and messages just sent that the machine has not confirmed: drawn at the end of the conversation
// as the user's own bubble (right-aligned, the same width, radius and text size as `UserRow`) with a dashed hairline border, no fill and
// the description colour, so they read as "not part of the conversation yet". They are the timeline's footer: they scroll with it and keep
// its bottom anchor. Under a queued bubble: ↑ 立即发送 (steers it into the running turn), 编辑 and 取消 (icons), quiet. Under a message that is
// being sent the same-height line says 正在发送…: the bubble does not move when the machine confirms it. A subtask's result waiting
// for the agent is not the user's message: it is one quiet line (./TaskResultRow) with no actions, because the writer accepts none.
import { createAnimatedValue, effect, reduceMotion, signal, Text, token, untracked, View } from "nsh";
import { Input } from "nsh/base";
import { type QueueAction, queueActionError } from "../data/queue-copy";
import type { Attachment, QueuedMessage, ReferenceLink } from "../data/types";
import type { Store } from "../store";
import { Icon, IconButton } from "./kit";
import { RuntimeLogo } from "./RuntimeLogo";
import { animateTo, EASE, MOTION } from "./motion";
import { measured } from "./measure";
import { MESSAGE_ACTION_HEIGHT, MessageAttachments } from "./Timeline";
import { ReferenceChips } from "./References";
import { QueuedTaskResult } from "./TaskResultRow";

/** A bubble taller than this many lines starts collapsed (and says 展开 only when its text really is cut). */
export const COLLAPSE_LINES = 12;
export const QUEUED_LINE_HEIGHT = 22;
const LINE = QUEUED_LINE_HEIGHT;
/** Visual height of the quiet icon buttons under a queued bubble; hit target is expanded via `QUEUED_ACTION_HIT_SLOP` to >= 28pt. */
const ACTIONS = 18;
export const QUEUED_ACTION_HIT_SLOP = { top: 6, bottom: 6, left: 5, right: 5 } as const;
export const QUEUED_ACTION_HIT_HEIGHT = ACTIONS + QUEUED_ACTION_HIT_SLOP.top + QUEUED_ACTION_HIT_SLOP.bottom;

type VisualRow = QueuedMessage & { position: number; leaving?: boolean; acknowledged?: boolean };

/** Only a reversal or unmount cancels removal. An interrupted native timing
 * still releases the inert row, just like a completed fade. */
export function finishQueueExit(fade: ReturnType<typeof animateTo>, onGone: () => void) {
  let cancelled = false;
  void fade.then(() => { if (!cancelled) onGone(); });
  return () => { cancelled = true; };
}

/** Keep a departed row only as an inert visual. A thread change, a limit or
 * reduced motion discards it immediately. Only the store supplies live rows. */
function queuePresentation(store: Store) {
  const rows = signal<VisualRow[]>([]);
  let thread = store.selectedId();
  let echoes = store.queuedEchoes();
  effect(() => {
    const current = store.selectedId();
    const live = store.queued();
    const shown = !store.limits.gated() || store.readOnly();
    const animate = shown && current === thread && !store.readOnly() && !reduceMotion();
    const pending = store.queuedEchoes();
    const previous = untracked(rows);
    const existing = new Set(previous.map(row => row.id));
    const next: VisualRow[] = live.map((item, position) => ({
      ...item, position,
      acknowledged: existing.has(item.id) || echoes.some(echo => echo.item ? echo.item === item.id : echo.md === item.text),
    }));
    // A turn boundary promotes queued messages directly into the timeline.
    // Keeping a second copy there would double the message and shift the footer.
    if (animate && untracked(store.working)) {
      const ids = new Set(live.map(item => item.id));
      previous.forEach((old, index) => {
        if (!old.taskResult && !ids.has(old.id)) {
          next.splice(index, 0, old.leaving ? old : { ...old, leaving: true });
        }
      });
    }
    thread = current;
    echoes = pending;
    rows.set(shown ? next : []);
  });
  return {
    rows,
    finish: (gone: VisualRow) => rows.update(list => list.filter(row => row !== gone)),
  };
}

function Bubble(props: { leaving?: boolean; onGone?: () => void; acknowledged?: boolean; id: string; itemId: string; text: string; reply?: { runtime: string; label: string };
  files?: Attachment[]; refs?: ReferenceLink[]; echo?: boolean; error?: string; store: Store; children?: import("nsh").JSX.Element }) {
  const entering = !props.acknowledged && !props.leaving;
  const opacity = createAnimatedValue(entering ? 0 : 1);
  const y = createAnimatedValue(entering ? 6 : 0);
  effect(() => {
    if (!props.leaving) {
      // Editing and acknowledgement reuse the existing position.
      void animateTo(y, 0, entering ? 180 : 0);
      void animateTo(opacity, 1, entering ? 180 : 0);
      return;
    }
    void animateTo(y, -4, MOTION.quick, EASE.in);
    return finishQueueExit(animateTo(opacity, 0, MOTION.quick, EASE.in), () => props.onGone?.());
  });
  const open = signal(false);
  const lines = signal(0);
  // The measured lines (what the layout wrapped), or the text's own line breaks where nothing is measured (a headless engine reports one line).
  const cut = () => Boolean(props.text) && Math.max(lines(), props.text.split("\n").length) > COLLAPSE_LINES;
  return (
    <View ref={measured(`p5:queued-row:${props.id}`)} testID={`queued-row:${props.id}`} class="w-full items-end py-2.5"
      accessibilityElementsHidden={props.leaving} importantForAccessibility={props.leaving ? "no-hide-descendants" : "auto"}
      style={{ opacity, transform: [{ translateY: y }], pointerEvents: props.leaving ? "none" : "auto" }}>
      <View class="items-end gap-1.5 max-w-[80%]">
        <If when={props.reply}>
          {(t) => (
            <View class="min-w-0 flex-row items-center gap-1">
              <RuntimeLogo runtime={t().runtime} size={14} />
              <Text class="min-w-0 truncate text-xs text-subtitle">{t().label.replace("回复子任务 · ", "→ ")}</Text>
            </View>
          )}
        </If>
        <If when={props.text}>
          <View ref={measured(`p5:queued-bubble:${props.id}`)} testID={`queued-bubble:${props.id}`} class="rounded-2xl border border-dashed border-hairline px-3.5 py-2.5">
            {/* Inner clip sits inside the border+padding so a collapsed 12-line bubble never leaks a sliced 13th line into the bottom padding. */}
            <View ref={measured(`p5:queued-clip:${props.id}`)} testID={`queued-clip:${props.id}`} class="overflow-hidden"
              style={cut() && !open() ? { maxHeight: COLLAPSE_LINES * LINE } : undefined}>
              <Text testID={`queued-text:${props.id}`} class="select-text text-sm leading-[22px] text-description"
                onTextLayout={(e) => lines.set(e.lines.length)}>{props.text}</Text>
            </View>
          </View>
        </If>
        <If when={cut()}>
          <View testID={`queued-more:${props.id}`} role="button" accessibilityLabel={open() ? "收起" : "展开"}
            disabled={props.leaving} hitSlop={QUEUED_ACTION_HIT_SLOP} onPress={() => open.set(!open())} class="self-end">
            <Text class="text-xs text-description">{open() ? "收起" : "展开"}</Text>
          </View>
        </If>
        <If when={props.refs?.length ? props.refs : undefined}>
          {(refs) => <ReferenceChips refs={refs()} store={props.store} right displayOnly={props.echo || props.leaving} />}
        </If>
        <If when={props.files?.length ? props.files : undefined}>
          {(files) => <MessageAttachments item={() => ({ kind: "user", id: props.itemId, md: "", attachments: files() })} store={props.store} right />}
        </If>
        {/* Matches DesktopMessageFooter's exact height (24pt) and gap-1.5 so promoting/sending a queued bubble into UserRow causes zero vertical jump. */}
        <View class="flex-row items-center justify-end gap-0.5" style={{ height: MESSAGE_ACTION_HEIGHT }}>{props.children}</View>
        <If when={props.error}>
          {(err) => <Text testID={`queued-error:${props.id}`} class="text-right text-xs text-danger">{err()}</Text>}
        </If>
      </View>
    </View>
  );
}

export function QueuedBubbles(props: { store: Store }) {
  const s = props.store;
  const presentation = queuePresentation(s);
  const editing = signal<{ id: string; text: string } | null>(null);
  const pending = signal<ReadonlyMap<string, object>>(new Map());
  const itemErrors = signal<Readonly<Record<string, string>>>({});
  let thread = s.selectedId();
  effect(() => {
    const current = s.selectedId();
    const live = new Set(s.queued().filter(q => !q.taskResult).map(q => q.id));
    const keep = (id: string) => current === thread && live.has(id);
    const editor = untracked(editing);
    if (editor && !keep(editor.id)) editing.set(null);
    const errors = untracked(itemErrors);
    if (Object.keys(errors).some(id => !keep(id))) itemErrors.set(Object.fromEntries(Object.entries(errors).filter(([id]) => keep(id))));
    const actions = untracked(pending);
    if ([...actions.keys()].some(id => !keep(id))) pending.set(new Map([...actions].filter(([id]) => keep(id))));
    thread = current;
  });
  const isPending = (id: string) => pending().has(id);
  const hasPayload = (q: QueuedMessage) => Boolean(q.files?.length || q.refs?.length);
  const setItemError = (id: string, message: string | null) => {
    itemErrors.update((cur) => {
      if (message === null) {
        if (!(id in cur)) return cur;
        const { [id]: _removed, ...rest } = cur;
        return rest;
      }
      return { ...cur, [id]: message };
    });
  };
  const runAction = (id: string, work: () => Promise<void>, action: QueueAction): Promise<boolean> => {
    if (pending().has(id)) return Promise.resolve(false);
    const request = {};
    pending.update((cur) => new Map(cur).set(id, request));
    setItemError(id, null);
    return work().then(
      () => pending().get(id) === request,
      (error: unknown) => {
        if (pending().get(id) === request) setItemError(id, queueActionError(action, error));
        return false;
      },
    ).finally(() => {
      pending.update((cur) => {
        if (cur.get(id) !== request) return cur;
        const next = new Map(cur);
        next.delete(id);
        return next;
      });
    });
  };
  const save = (item: QueuedMessage) => {
    const e = editing();
    if (!e || e.id !== item.id || isPending(item.id)) return;
    const trimmed = e.text.trim();
    // Never delete a queued message that carries files or references when text is cleared.
    if (!trimmed && hasPayload(item)) return;
    const action = trimmed
      ? runAction(item.id, () => s.editQueued(item.id, trimmed), "edit")
      : runAction(item.id, () => s.removeQueued(item.id), "cancel");
    void action.then((ok) => {
      if (ok && editing()?.id === item.id) editing.set(null);
    });
  };
  // A waiting subtask result is not one of the user's messages: the summary counts only those.
  const count = () => s.queued().filter((q) => !q.taskResult).length + s.queuedEchoes().length;
  const summarySpace = () => presentation.rows().filter(row => !row.taskResult).length + s.queuedEchoes().length > 1;
  return (
    <If when={(!s.limits.gated() || s.readOnly()) && presentation.rows().length + s.queuedEchoes().length > 0}>
      <View testID="queued" class="w-full max-w-[808px] self-center px-6">
        <If when={summarySpace()}>
          <View class="h-5 pt-1">
            <If when={count() > 1}>
              <Text testID="queued-summary" class="text-right text-xs leading-4 text-description">{`排队 ${count()} 条，这一轮结束后依次发送`}</Text>
            </If>
          </View>
        </If>
        <Each of={presentation.rows()} key={(q) => q.id}>
          {q => {
            const i = () => q().position;
            return <If when={!q().taskResult} else={<QueuedTaskResult item={q} index={i} store={s} />}>
              <If
                when={!q().leaving && !s.readOnly() && editing()?.id === q().id}
                else={
                  <Bubble id={q().leaving ? `leaving-${q().id}` : String(i())} itemId={q().id}
                    leaving={q().leaving} onGone={() => presentation.finish(q())} acknowledged={q().acknowledged}
                    text={q().text} reply={q().replyTo} files={q().files} refs={q().refs}
                    error={itemErrors()[q().id]} store={s}>
                    <If when={!q().leaving}>
                      <If when={!s.readOnly()} else={<Text testID={`queued-readonly:${i()}`} class="text-xs text-helper">已排队 · 离线缓存</Text>}>
                        <If when={s.working()}>
                          <View ref={measured(`p5:queued-promote:${i()}`)} testID={`queued-promote:${i()}`} role="button" accessibilityLabel="立即发送"
                            disabled={isPending(q().id)} accessibilityState={{ disabled: isPending(q().id) }}
                            hitSlop={QUEUED_ACTION_HIT_SLOP}
                            onPress={() => { if (!isPending(q().id)) void runAction(q().id, () => s.promoteQueued(q().id), "promote"); }}
                            class="h-[18px] flex-row items-center gap-0.5 rounded-md px-1 hover:bg-fill-weak active:bg-fill"
                            classList={{ "opacity-50": isPending(q().id) }}>
                            <Icon name="arrowUp" size={12} color={token("description")} />
                            <Text class="text-xs text-description">立即发送</Text>
                          </View>
                        </If>
                        <IconButton testID={`queued-edit:${i()}`} icon="edit" label="编辑" quiet size={ACTIONS} hitSlop={QUEUED_ACTION_HIT_SLOP}
                          disabled={isPending(q().id)}
                          onPress={() => { setItemError(q().id, null); editing.set({ id: q().id, text: q().text }); }} />
                        <IconButton testID={`queued-remove:${i()}`} icon="x" label="取消" quiet size={ACTIONS} hitSlop={QUEUED_ACTION_HIT_SLOP}
                          disabled={isPending(q().id)}
                          onPress={() => void runAction(q().id, () => s.removeQueued(q().id), "cancel")} />
                      </If>
                    </If>
                  </Bubble>
                }
              >
                <View class="w-full items-end py-2.5">
                  <View class="w-[80%] gap-1.5">
                    <View class="rounded-2xl border border-dashed border-hairline px-3.5 py-2.5">
                      <Input testID={`queued-input:${i()}`} accessibilityLabel="编辑排队消息" multiline autoFocus autoCorrect={false}
                        disabled={isPending(q().id)}
                        value={editing()?.text ?? ""} onChange={({ value }) => { setItemError(q().id, null); editing.set({ id: q().id, text: value }); }}
                        class="min-h-[44px] text-sm leading-[22px] text-body" />
                    </View>
                    <View class="flex-row justify-end gap-1.5">
                      <IconButton testID={`queued-cancel:${i()}`} icon="x" label="取消" quiet disabled={isPending(q().id)}
                        onPress={() => { setItemError(q().id, null); editing.set(null); }} />
                      <IconButton testID={`queued-save:${i()}`} icon="check" label="保存"
                        disabled={isPending(q().id) || (!(editing()?.text ?? "").trim() && hasPayload(q()))}
                        onPress={() => save(q())} />
                    </View>
                    <If when={itemErrors()[q().id]}>
                      {(err) => <Text testID={`queued-error:${i()}`} class="text-right text-xs text-danger">{err()}</Text>}
                    </If>
                  </View>
                </View>
              </If>
            </If>;
          }}
        </Each>
        {/* Just sent: shown at once in the same bubble, replaced by the queued entry when the machine confirms it. */}
        <Each of={s.queuedEchoes()} key={(q) => q.id}>
          {(q, i) => (
            <Bubble id={`s${i()}`} itemId={q().id} text={q().md} files={q().attachments} refs={q().refs} store={s} echo>
              <Text testID={`queued-sending:${i()}`} class="text-xs text-description">正在发送…</Text>
            </Bubble>
          )}
        </Each>
      </View>
    </If>
  );
}
