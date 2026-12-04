import { Canvas, effect, List, platform, Scroll, signal, Text, token, View } from "nsh";
import { Input } from "nsh/base";
import { diffSnapshot, lineKey, reviewLine, splitDiffLines, type DiffSide, type ReviewedLine } from "../data/diffs";
import { matchesDiffSource, sameDiffAttempt, type DiffAttempt, type DiffNote } from "../data/live-diff-notes";
import type { DiffLine, ReplyTarget } from "../data/types";
import type { DiffReviewSource, Quote, Store } from "../store";
import { DIFF_LINE_HEIGHT, DiffCodeLine } from "./Code";
import { Button, IconButton } from "./kit";
import { measured } from "./measure";
import { targetWho } from "../data/subtask-target";

function EmptySplitCell(props: { side: DiffSide }) {
  return (
    <View class="min-w-0 flex-1 flex-row">
      <View class="w-10 shrink-0" />
      <Canvas testID={`diff-empty:${props.side}`} class="min-w-0 flex-1"
        draw={(ctx, { width, height }) => {
          // Pierre's 45° buffer stripes repeat every eight horizontal points.
          ctx.strokeStyle = token("fill-medium");
          ctx.lineWidth = Math.SQRT2;
          ctx.beginPath();
          for (let x = -height; x < width; x += 8) {
            ctx.moveTo(x, height);
            ctx.lineTo(x + height, 0);
          }
          ctx.stroke();
        }}
      />
    </View>
  );
}

export function DiffReview(props: { store: Store; review: DiffReviewSource; fill?: boolean }) {
  const s = props.store;
  const review = props.review;
  const { diff, target, id, live } = review;
  const origin = live?.parent?.attempt;
  const context = live?.parent?.thread ?? live?.thread;
  const defaultRecipient = target ? { ...target, ...(origin && { attempt: origin }) } : null;
  const timeline = s.timelineKey();
  let mounted = true;
  effect(() => () => { mounted = false; });
  const path = diff.file ?? "diff";
  const layout = signal<"unified" | "split">("unified");
  const selected = signal<ReadonlyMap<string, ReviewedLine>>(new Map());
  const note = signal("");
  const notes = signal<ReviewNote[]>([]);
  const recipient = signal<Recipient | null>(s.preferences.state().value.account.subtaskReplyTarget === "child" ? defaultRecipient : null);
  const choosingReply = signal(false);
  const sending = signal(false);
  const uncertain = signal(false);
  const sendError = signal("");
  let anchor: ReviewedLine | undefined;
  let lastNote = 0;

  const targets = () => [
    ...(defaultRecipient ? [defaultRecipient] : []),
    ...s.items().flatMap((item) => {
      if (item.kind !== "subtask" || item.id === target?.subtaskId || (live && !item.diffAttempt)) return [];
      const who = targetWho(item, s.machineLabel);
      return [{ subtaskId: item.id, label: `回复子任务 · ${who.machine} · ${who.runtime}`, runtime: who.runtime, attempt: item.diffAttempt }];
    }),
  ];
  const locked = () => sending() || uncertain();
  const select = (line: DiffLine, side: DiffSide, extend: boolean) => {
    if (locked()) return;
    const clicked = reviewLine(line, side);
    if (!clicked) return;
    const next = new Map(selected());
    if (extend && anchor?.side === side) {
      const min = Math.min(anchor.number, clicked.number);
      const max = Math.max(anchor.number, clicked.number);
      for (const row of diff.lines) {
        const entry = reviewLine(row, side);
        if (entry && entry.number >= min && entry.number <= max) next.set(lineKey(entry), entry);
      }
    } else if (!next.delete(lineKey(clicked))) next.set(lineKey(clicked), clicked);
    selected.set(next);
    anchor = clicked;
  };

  const buildNote = (): ReviewNote | null => {
    const lines = [...selected().values()].sort((a, b) => a.side === b.side ? a.number - b.number : a.side === "old" ? -1 : 1);
    const first = lines[0];
    if (!first) return null;
    const last = lines.at(-1)!;
    const range = first.side === last.side
      ? `${first.side === "old" ? "旧 " : ""}L${first.number}${first.number === last.number ? "" : `–${last.number}`}`
      : `${lines.length} 行`;
    const text = live ? note() : note().trim();
    return {
      id: `diff:${id}:${lines.map(lineKey).join(",")}:${++lastNote}`,
      label: `${path.split("/").pop()} ${range}`,
      snapshot: diffSnapshot(path, lines, text),
      lines,
      text,
    };
  };
  const save = () => {
    if (locked()) return;
    const next = buildNote();
    if (!next) return;
    notes.update((items) => [...items, next]);
    selected.set(new Map());
    note.set("");
    anchor = undefined;
  };
  const attach = () => {
    save();
    if (!notes().length) return;
    s.attachDiffNotes(recipient(), notes().map(({ id, label, snapshot }) => ({ id, label, snapshot })));
    s.diffReview.set(null);
  };

  const isOpen = () => mounted && !!context && s.view() === "thread" && s.loadedId() === context && s.selectedId() === context &&
    s.timelineKey() === timeline && s.settled() && !s.readOnly() && s.diffReview() === review;
  const currentAttempt = (attempt: DiffAttempt) => {
    const item = s.items().find((item) => item.id === attempt.item);
    return item?.kind === "subtask" && sameDiffAttempt(attempt, item.diffAttempt);
  };
  const send = async () => {
    const actions = s.source.commandActions;
    if (!live || !actions?.sendDiffNotes || locked() || !isOpen()) return;
    const next = buildNote();
    const batch = next ? [...notes(), next] : notes();
    if (!batch.length) return;
    const chosen = recipient();
    const attempt = chosen?.attempt ?? null;
    const stillCurrent = () => {
      if (!isOpen() || recipient() !== chosen) return false;
      if (origin) {
        if (!currentAttempt(origin)) return false;
      } else {
        const item = s.items().find((item) => item.id === live.item);
        if (item?.kind !== "worklog" || !item.diffs?.some(change => matchesDiffSource(change, live))) return false;
      }
      return attempt ? currentAttempt(attempt) : chosen === null;
    };
    sending.set(true);
    choosingReply.set(false);
    sendError.set("");
    try {
      await actions.sendDiffNotes({ source: live, recipient: attempt, notes: batch }, stillCurrent);
      if (isOpen()) s.diffReview.set(null);
    } catch (error) {
      if (isOpen()) {
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        if (code === "delivery_unknown" || code === "expired") {
          uncertain.set(true);
          sendError.set("无法确认批注是否已送达，请查看目标会话。");
        } else if (code === "stale_diff" || code === "unverified_subtask") {
          sendError.set("差异或回复对象已变更，批注未发送。");
        } else {
          sendError.set("批注发送失败，请重试。");
        }
      }
    } finally {
      sending.set(false);
    }
  };

  const split = splitDiffLines(diff.lines);
  const isSelected = (line: DiffLine, side: DiffSide) => {
    const entry = reviewLine(line, side);
    return entry !== undefined && selected().has(lineKey(entry));
  };
  const pane = (line: () => DiffLine, side?: DiffSide) => (
    <DiffCodeLine line={line} side={side} selected={(which) => isSelected(line(), which)}
      onSelect={(which, extend) => select(line(), which, extend)} />
  );

  return (
    <View testID="diff-review" class={`${!props.fill && platform.desktop ? "w-[480px] max-w-[65%] shrink-0 border-l border-hairline" : "flex-1"} bg-surface`}>
      <View class="gap-2 border-b border-hairline px-3 py-2">
        <View class="flex-row items-start justify-between gap-2">
          <Text ref={measured("desk:diff-path")} class="min-w-0 flex-1 font-mono text-sm leading-5 text-title">{path}</Text>
          <View ref={measured("desk:diff-close")} class="shrink-0"><IconButton icon="x" label="关闭差异" onPress={() => s.diffReview.set(null)} /></View>
        </View>
        <View class="flex-row gap-1">
          <Button testID="diff-unified" label="统一" compact variant={layout() === "unified" ? "secondary" : "tertiary"} onPress={() => layout.set("unified")} />
          <Button testID="diff-split" label="并排" compact variant={layout() === "split" ? "secondary" : "tertiary"} onPress={() => layout.set("split")} />
        </View>
      </View>
      <If when={diff.header}><Text class="bg-fill-weak px-3 py-1 font-mono text-xs text-description">{diff.header}</Text></If>
      <If when={layout() === "unified"} else={
        <List testID="diff-split-lines" class="min-h-0 flex-1" each={split} estimatedItemSize={DIFF_LINE_HEIGHT}
          keyExtractor={(row) => `${row.old?.oldLine ?? ""}:${row.new?.newLine ?? ""}`}>
          {(row) => (
            <View class="flex-row">
              <If when={row().old} else={<EmptySplitCell side="old" />}>{(line) => pane(line, "old")}</If>
              <View class="w-px bg-fill-strong" />
              <If when={row().new} else={<EmptySplitCell side="new" />}>{(line) => pane(line, "new")}</If>
            </View>
          )}
        </List>
      }>
        <List testID="diff-unified-lines" class="min-h-0 flex-1" each={diff.lines} estimatedItemSize={DIFF_LINE_HEIGHT}
          keyExtractor={(line) => `${line.oldLine ?? ""}:${line.newLine ?? ""}`}>
          {(line) => pane(line)}
        </List>
      </If>
      <View class="gap-2 border-t border-hairline p-3">
        <If when={selected().size > 0} else={<Text class="text-xs text-description">点击行号选择要批注的行</Text>}>
          <Text testID="diff-selection" class="text-xs text-description">{`已选 ${selected().size} 行`}</Text>
          <View class="flex-row items-center gap-2">
            <Input testID="diff-note-input" accessibilityLabel="批注" placeholder="写批注" value={note()} onChange={({ value }) => { if (!locked()) note.set(value); }}
              onSubmit={save} class="h-8 min-w-0 flex-1 rounded-md border border-hairline px-2 text-sm text-body" />
            <View class="shrink-0"><Button testID="diff-save-note" label="添加批注" compact disabled={locked()} onPress={save} /></View>
          </View>
        </If>
        <If when={notes().length > 0}>
          <List class="h-[88px]" each={notes()} estimatedItemSize={34} keyExtractor={(entry) => entry.id}>
            {(entry) => (
              <View class="flex-row items-center gap-2">
                <Text class="min-w-0 flex-1 truncate text-xs text-body">{entry().label}</Text>
                <View class="shrink-0">
                  <IconButton icon="x" label={`移除 ${entry().label}`} onPress={() => {
                    if (!locked()) notes.update((items) => items.filter((item) => item.id !== entry().id));
                  }} />
                </View>
              </View>
            )}
          </List>
        </If>
        <If when={choosingReply()}>
          <Scroll class="max-h-[160px] rounded-md border border-hairline" contentClass="gap-1 p-1">
            <Button testID="diff-target-main" label={live && !origin ? "当前线程" : "主线程"} compact
              onPress={() => { if (!locked()) { recipient.set(null); choosingReply.set(false); } }} />
            <Each of={targets()} key={(candidate) => candidate.subtaskId}>
              {(candidate) => <Button testID={`diff-target:${candidate().subtaskId}`} label={candidate().label} compact
                onPress={() => { if (!locked()) { recipient.set(candidate()); choosingReply.set(false); } }} />}
            </Each>
          </Scroll>
        </If>
        <View class="flex-row flex-wrap items-center justify-between gap-1">
          <Button testID="diff-reply-target" label={recipient()?.label ?? (live && !origin ? "回复当前线程" : "回复主线程")} trailing="chevronDown" compact disabled={locked()}
            onPress={() => choosingReply.update((value) => !value)} />
          <Button testID={live ? "diff-send" : "diff-attach"} label={live ? (sending() ? "发送中…" : "发送批注") : "添加到回复"}
            variant="primary" compact disabled={locked() || (!notes().length && !selected().size)} onPress={live ? () => void send() : attach} />
        </View>
        <If when={sendError()}>{(message) => <Text testID="diff-send-error" class="text-xs text-danger">{message()}</Text>}</If>
      </View>
    </View>
  );
}

type ReviewNote = Quote & DiffNote;
type Recipient = ReplyTarget & { attempt?: DiffAttempt };
