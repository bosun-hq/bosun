import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ArtifactItem, ArtifactSite, BosunDataSource, ThreadId } from "@bosun/client-core";
import { MAX_ANCHORS, MAX_PARTS, partsTitle, type AnnotationEvent, type Place, type Rect } from "../artifact/annotation.ts";
import {
  MAX_ANNOTATION_TEXT, MAX_ANNOTATIONS, annotationText, useAnnotations, type Annotation, type AnnotationActions, type AnnotationDraft, type Delivery, type Note,
} from "../state/annotations.ts";
import { artifactReplyFailure } from "../artifact/bridge.ts";
import { ArtifactFrame, type ArtifactFrameEvents } from "./ArtifactFrame.tsx";
import { composes } from "./composing.ts";
import { Icon } from "./Icon.tsx";
import { Button, TextButton } from "./kit.tsx";
import { MoreMenu } from "./Menu.tsx";
import "../styles/annotations.css";

const EDGE = 12;
const GAP = 8;
const PIN = 22;
const CARD_WIDTH = 320;
/** The panel is too narrow for a box beside the target. */
const NARROW = 400;

const DELIVERY_TEXT: Record<Delivery["state"], string> = {
  sending: "正在发送…", dispatched: "已发给 Agent", queued: "已排队，等当前回复结束后处理", applied: "已发给 Agent", failed: "", unknown: "不确定是否送达，请先到会话里核对",
};
const ROW_STATE: Record<Delivery["state"], string> = { sending: "发送中", dispatched: "已发送", queued: "已排队", applied: "已发送", failed: "发送失败", unknown: "待核对" };
const deliveryText = (delivery: Delivery) => (delivery.state === "failed" ? delivery.message : DELIVERY_TEXT[delivery.state]);

/** Why nothing can be sent from here, or nothing when it can. What is written can be saved all the same. */
function sendBlocked(source: BosunDataSource, threadId: ThreadId, item: ArtifactItem): string | undefined {
  const thread = source.thread(threadId)?.summary;
  if (!source.replyArtifact) return "这里不能向会话发送消息，批注仍可保存";
  if (!item.replies) return "这个产物没有开启回复，批注仍可保存";
  if (thread?.archived) return artifactReplyFailure("thread_archived");
  if (thread?.imported || thread?.location.machineRemoved) return artifactReplyFailure("read_only_thread");
  return undefined;
}

const asText = (line: Rect) => ({ ...line, text: true });

/** Each part of a 批注, under a name of its own for the page. */
const partsOf = (id: string, { anchor, more = [] }: { anchor: Annotation["anchor"]; more?: Annotation["more"] | undefined }) =>
  [{ id, anchor }, ...more.map((part, index) => ({ id: `${id}+${index + 1}`, anchor: part }))];

/** On the corner of an element, so that its words stay readable, and always inside the frame. */
function pinAt(type: "element" | "region" | "text", { x, y, rect, lines }: Extract<Place, { state: "shown" }>, { w, h }: { w: number; h: number }): React.CSSProperties {
  const inside = (value: number, max: number) => Math.max(PIN / 2, Math.min(value, max - PIN / 2));
  // After the last word, where it hides none of them.
  const last = type === "text" ? lines?.at(-1) : undefined;
  if (last) return { left: inside(last.x + last.w + 6, w), top: inside(last.y, h) };
  return type !== "region" ? { left: inside(rect.x + rect.w, w), top: inside(rect.y, h) } : { left: x, top: y };
}

/** Closes on Escape before anything behind it does, except while an input method chooses words. */
function useEscape(on: boolean, onEscape: () => void): void {
  const latest = useRef(onEscape);
  latest.current = onEscape;
  useEffect(() => {
    if (!on) return;
    const listen = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || composes(event) || event.defaultPrevented || document.querySelector(".kit-menu:not([data-closing]), .kit-modal")) return;
      event.preventDefault();
      event.stopPropagation();
      latest.current();
    };
    window.addEventListener("keydown", listen, true);
    return () => window.removeEventListener("keydown", listen, true);
  }, [on]);
}

function TextBox({ label, value, placeholder, testId, autoFocus, onChange, onSubmit }: {
  label: string; value: string; placeholder: string; testId: string; autoFocus?: boolean; onChange: (value: string) => void; onSubmit: () => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const area = box.current!;
    area.style.height = "auto";
    area.style.height = `${area.scrollHeight}px`;
  }, [value]);
  useEffect(() => { if (autoFocus) box.current?.focus({ preventScroll: true }); }, []);
  return (
    <textarea
      ref={box} className="annotation-text" aria-label={label} data-testid={testId} rows={1} maxLength={MAX_ANNOTATION_TEXT} value={value} placeholder={placeholder}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !composes(event)) { event.preventDefault(); onSubmit(); } }}
    />
  );
}

/** A card beside `rect`, or at the bottom when there is no such place or no room. */
function BesideCard({ rect, size, label, testId, children }: { rect: Rect | undefined; size: { w: number; h: number }; label: string; testId: string; children: React.ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(180);
  useLayoutEffect(() => { setHeight(panel.current!.offsetHeight || 180); });
  const docked = !rect || size.w < NARROW;
  const style: React.CSSProperties = {};
  if (!docked) {
    const below = rect.y + rect.h + GAP;
    const above = rect.y - GAP - height;
    style.top = Math.max(EDGE, below + height + EDGE <= size.h ? below : above >= EDGE ? above : size.h - height - EDGE);
    style.left = Math.max(EDGE, Math.min(rect.x, size.w - CARD_WIDTH - EDGE));
    style.width = CARD_WIDTH;
  }
  return <div ref={panel} className="annotation-panel annotation-card" role="dialog" aria-label={label} data-testid={testId} data-docked={docked || undefined} style={style}>{children}</div>;
}

/** The buttons under what is typed. */
function Actions({ agent, testId, disabled, blocked, onSend, onComment }: { agent: string; testId: string; disabled: boolean; blocked: string | undefined; onSend: () => void; onComment: () => void }) {
  return (
    <div className="annotation-panel__foot">
      <Button testId={`${testId}-comment`} label="评论" compact disabled={disabled} onClick={onComment} />
      <Button testId={`${testId}-send`} label={`发给 ${agent}`} variant="primary" compact disabled={disabled || Boolean(blocked)} onClick={onSend} />
    </div>
  );
}

function Composer({ draft, rect, size, stale, agent, blocked, full, onChange, onComment, onSend, onPickAgain, onClose }: {
  draft: AnnotationDraft; rect: Rect | undefined; size: { w: number; h: number }; stale: string | undefined; agent: string; blocked: string | undefined; full: boolean;
  onChange: (text: string) => void; onComment: () => void; onSend: () => void; onPickAgain: () => void; onClose: () => void;
}) {
  const empty = !draft.text.trim() || Boolean(stale) || full;
  return (
    <BesideCard rect={rect} size={size} label="添加批注" testId="annotation-composer">
      <div className="annotation-panel__head">
        <small className="truncate" data-testid="annotation-target" title={partsTitle(draft)}>{partsTitle(draft)}</small>
        <button type="button" className="artifact-tool" aria-label="关闭批注输入框" title="关闭" data-testid="annotation-composer-close" onClick={onClose}><Icon name="x" size={14} /></button>
      </div>
      <TextBox label="批注内容" testId="annotation-input" value={draft.text} placeholder="想怎么改？" autoFocus onChange={onChange} onSubmit={() => { if (!empty) onComment(); }} />
      {stale && <p className="annotation-note" data-tone="warning" role="status" data-testid="annotation-stale">{stale} <TextButton label="重新选择" testId="annotation-pick-again" onClick={onPickAgain} /></p>}
      {full && <p className="annotation-note" data-tone="warning" role="status">一个产物最多保存 {MAX_ANNOTATIONS} 条批注，请先删除一些。</p>}
      {!stale && blocked && <p className="annotation-note" data-testid="annotation-blocked">{blocked}</p>}
      <Actions agent={agent} testId="annotation" disabled={empty} blocked={blocked} onSend={onSend} onComment={onComment} />
    </BesideCard>
  );
}

/** What came of a message. Nothing is said about one that was only saved. */
function Outcome({ delivery }: { delivery: Delivery }) {
  const icon = { sending: "clock", queued: "clock", dispatched: "check", applied: "check", failed: "alert", unknown: "alert" } as const;
  return (
    <small className="annotation-outcome" data-state={delivery.state} data-testid="annotation-delivery" role="status">
      <Icon name={icon[delivery.state]} size={12} />{deliveryText(delivery)}
    </small>
  );
}

const canSend = ({ delivery }: Note) => !delivery || delivery.state === "failed";

/** The name of what is under the pointer, above it and never past an edge. */
function PointerName({ x, y, title, size }: { x: number; y: number; title: string; size: { w: number } }) {
  const name = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => { setWidth(name.current!.offsetWidth); }, [title]);
  const left = Math.max(4, Math.min(x - width / 2, size.w - width - 4));
  return <span ref={name} className="annotation-name truncate" data-testid="annotation-name" style={{ left, top: y < 44 ? y + 20 : y - 36 }}>{title}</span>;
}

/** One 批注 with what was said, beside its place. */
function Conversation({ annotation, rect, size, lost, agent, blocked, actions, onSend, onMove, onRemove, onClose }: {
  annotation: Annotation; rect: Rect | undefined; size: { w: number; h: number }; lost: boolean; agent: string; blocked: string | undefined; actions: AnnotationActions;
  onSend: (note: Note) => void; onMove: (() => void) | undefined; onRemove: () => void; onClose: () => void;
}) {
  const [text, setText] = useState("");
  const empty = !text.trim();
  const { resolvedAt } = annotation;
  const add = () => {
    const note = actions.addNote(annotation.id, text);
    setText("");
    return note;
  };
  return (
    <BesideCard rect={rect} size={size} label={`批注 ${annotation.number}`} testId="annotation-details">
      <div className="annotation-panel__head">
        <small className="truncate" title={partsTitle(annotation)}>{partsTitle(annotation)}</small>
        <button
          type="button" className="artifact-tool" data-testid="annotation-resolve" aria-pressed={Boolean(resolvedAt)} aria-label={resolvedAt ? "重新打开" : "标记解决"} title={resolvedAt ? "重新打开" : "标记解决"}
          onClick={() => { actions.setResolved(annotation.id, !resolvedAt); if (!resolvedAt) onClose(); }}
        >
          <Icon name="check" size={16} />
        </button>
        <MoreMenu
          label="更多操作" testId="annotation-more" className="artifact-tool" size={16}
          items={[
            ...(onMove ? [{ id: "annotation-move", icon: "edit", label: "重新选择位置", onSelect: onMove }] : []),
            { id: "annotation-delete", icon: "trash", label: "删除", danger: true, onSelect: onRemove },
          ]}
        />
        <button type="button" className="artifact-tool" aria-label="关闭批注" title="关闭" onClick={onClose}><Icon name="x" size={14} /></button>
      </div>
      <div className="annotation-said">
        {annotation.notes.map(note => (
          <div key={note.id}>
            <p>{note.text}</p>
            {note.delivery && <Outcome delivery={note.delivery} />}
            {!blocked && canSend(note) && <button type="button" className="annotation-link" data-testid="annotation-send-saved" onClick={() => onSend(note)}>{note.delivery ? "重试" : `发给 ${agent}`}</button>}
          </div>
        ))}
        {lost && <p className="annotation-note" data-tone="warning">原位置已失效。{onMove && <button type="button" className="annotation-link" onClick={onMove}>重新选择</button>}</p>}
      </div>
      <div className="annotation-reply">
        <TextBox label={`继续回复批注 ${annotation.number}`} testId="annotation-followup" value={text} placeholder="继续回复" onChange={setText} onSubmit={() => { if (!empty) add(); }} />
        {blocked && <p className="annotation-note">{blocked}</p>}
        {!empty && <Actions agent={agent} testId="annotation-followup" disabled={false} blocked={blocked} onSend={() => onSend(add())} onComment={() => void add()} />}
      </div>
    </BesideCard>
  );
}

/** An artifact's running page with 批注: the tools at the bottom right, the marks over the page, the box to write in and the list. */
export function AnnotatedFrame({ item, html, theme, site, source, threadId, reloads, ...events }: ArtifactFrameEvents & {
  item: ArtifactItem; html: string; theme: "light" | "dark"; site?: ArtifactSite | undefined; source: BosunDataSource; threadId: ThreadId; reloads: number;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const listButton = useRef<HTMLButtonElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const { book, actions } = useAnnotations({ thread: threadId, artifact: item.id, title: item.title });
  const [picking, setPicking] = useState(false);
  const [listing, setListing] = useState(false);
  const [all, setAll] = useState(false);
  const [opened, setOpened] = useState<string>();
  /** The annotation whose place is chosen again. */
  const [moving, setMoving] = useState<string>();
  const [page, setPage] = useState<string>();
  const [hovered, setHovered] = useState<{ rect: Rect; x: number; y: number; title: string } | null>(null);
  /** The row under the pointer. */
  const [pointed, setPointed] = useState<string>();
  const [dragged, setDragged] = useState<{ rect: Rect; lines?: Rect[] | undefined } | null>(null);
  const [places, setPlaces] = useState<ReadonlyMap<string, Place>>(new Map());
  const [cancelled, setCancelled] = useState(0);
  const [reveal, setReveal] = useState<{ id: string }>();
  const [removed, setRemoved] = useState<readonly Annotation[]>();
  const [still, setStill] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [copied, setCopied] = useState<"copied" | "failed">();
  const { draft, list } = book;
  const agent = source.thread(threadId)?.summary.location.runtime ?? "Agent";
  const blocked = sendBlocked(source, threadId, item);

  useLayoutEffect(() => {
    const element = wrap.current!;
    const measure = () => setSize({ w: element.clientWidth, h: element.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const isHere = (entry: { version: number; page: string }) => entry.version === item.version && entry.page === page;
  const open = list.filter(entry => !entry.resolvedAt);
  const marked = list.filter(entry => isHere(entry) && (!entry.resolvedAt || entry.id === opened));
  const draftHere = draft && isHere(draft);
  const anchors = useMemo(
    () => [...(draftHere ? partsOf("draft", draft) : []), ...marked.flatMap(entry => partsOf(entry.id, entry))].slice(0, MAX_ANCHORS),
    // Only a new place goes to the page, not a new word.
    [JSON.stringify(marked.map(({ id, anchor, more }) => [id, anchor, more])), draftHere && draft.anchor, draftHere && draft.more],
  );
  const stale = !draft || page === undefined || draftHere ? (draftHere && partsOf("draft", draft).some(({ id }) => places.get(id)?.state === "lost") ? "原位置已失效。" : undefined)
    : draft.version !== item.version ? `产物已更新到 v${item.version}。` : "页面已切换。";

  const stopPicking = () => {
    setPicking(false);
    setStill(false);
    setHidden(false);
    setMoving(undefined);
    setHovered(null);
    setDragged(null);
  };
  const closeComposer = () => {
    actions.setDraft(undefined);
    toggle.current?.focus({ preventScroll: true });
  };
  const escape = () => {
    if (dragged) setCancelled(count => count + 1);
    else if (draft) closeComposer();
    else if (opened && !listing) setOpened(undefined);
    else if (listing) {
      setListing(false);
      listButton.current?.focus({ preventScroll: true });
    } else if (picking) {
      stopPicking();
      toggle.current?.focus({ preventScroll: true });
    }
  };
  const busy = picking || listing || Boolean(draft) || Boolean(opened);
  useEscape(busy, escape);

  const onEvent = (event: AnnotationEvent) => {
    if (event.type === "places") return setPlaces(new Map(event.places.map(place => [place.id, place])));
    if (event.type === "escape") return escape();
    // A page that was told to stop may still have said something before.
    if (!picking || page === undefined) return;
    if (event.type === "hover") return setHovered(event.rect && { rect: event.rect, x: event.x, y: event.y, title: event.title });
    if (event.type === "drag") return setDragged(event.rect && { rect: event.rect, lines: event.lines });
    setHovered(null);
    setDragged(null);
    if (moving) {
      actions.setAnchor(moving, event.anchor);
      return stopPicking();
    }
    setListing(false);
    setOpened(undefined);
    const { more, anchor, rect, lines } = event;
    if (more && draft && draftHere) {
      // Another press on the same part takes it out again.
      const parts = [draft.anchor, ...(draft.more ?? [])];
      const others = parts.filter(part => part.type !== "element" || part.path !== anchor.path);
      const [first, ...rest] = others.length < parts.length ? others : [...parts, anchor].slice(0, MAX_PARTS);
      return actions.setDraft(first && { ...draft, anchor: first, more: rest });
    }
    setPlaces(known => new Map([...known, ["draft", { id: "draft", state: "shown", x: rect.x, y: rect.y, rect, ...(lines && { lines }) }]]));
    actions.setDraft({ text: draft?.text ?? "", anchor, version: item.version, page });
  };
  const onPage = (next: string) => {
    setPage(next);
    setStill(false);
    setPlaces(new Map());
    setHovered(null);
    setDragged(null);
  };

  const send = (annotation: Annotation, note: Note) => {
    if (!blocked) void actions.send(annotation, note, reply => source.replyArtifact!(threadId, reply));
  };
  const submit = (deliver: boolean) => {
    // The target is checked again now: the artifact can have changed since it was chosen.
    if (!draft || !draftHere || stale || !draft.text.trim()) return;
    const added = actions.add(draft);
    if (!added) return;
    stopPicking();
    toggle.current?.focus({ preventScroll: true });
    if (!deliver) return;
    setOpened(added.id);
    send(added, added.notes[0]!);
  };
  const remove = (annotations: readonly Annotation[]) => {
    actions.remove(annotations.map(({ id }) => id));
    setRemoved(annotations);
    setOpened(undefined);
  };
  const ofVersion = list.filter(entry => entry.version === item.version);
  const copy = async () => {
    const text = ofVersion.filter(entry => !entry.resolvedAt).map(entry => annotationText({ thread: threadId, artifact: item.id, title: item.title }, entry)).join("\n\n---\n\n");
    setCopied(await Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(() => "copied" as const, () => "failed" as const));
  };
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(undefined), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    if (!removed) return;
    const timer = setTimeout(() => setRemoved(undefined), 8000);
    return () => clearTimeout(timer);
  }, [removed]);

  const show = (annotation: Annotation) => {
    setListing(false);
    setPointed(undefined);
    setOpened(annotation.id);
    if (isHere(annotation)) setReveal({ id: annotation.id });
  };
  const move = (annotation: Annotation) => {
    setMoving(annotation.id);
    setPicking(true);
    setListing(false);
    setOpened(undefined);
  };
  const rows = (entries: readonly Annotation[]) => entries.map(entry => {
    const current = isHere(entry);
    const lost = current && places.get(entry.id)?.state === "lost";
    const last = entry.notes.findLast(note => note.delivery)?.delivery;
    return (
      <li key={entry.id} data-testid={`annotation-row:${entry.number}`} data-resolved={Boolean(entry.resolvedAt) || undefined} onPointerEnter={() => setPointed(entry.id)} onPointerLeave={() => setPointed(undefined)}>
        <button type="button" className="annotation-row" onClick={() => show(entry)}>
          <span className="annotation-row__number tabular">{entry.number}</span>
          <span className="annotation-row__text">
            <span>{entry.notes[0]!.text}</span>
            <small className="truncate">
              {[lost && "原位置已失效", entry.resolvedAt && "已解决", last && ROW_STATE[last.state], !current && entry.version === item.version && entry.page && `页面 ${entry.page}`, partsTitle(entry)].filter(Boolean).join(" · ")}
            </small>
          </span>
        </button>
      </li>
    );
  });
  const shown = all ? list : open;
  const now = shown.filter(entry => entry.version === item.version);
  const earlier = shown.filter(entry => entry.version !== item.version);
  const done = list.length - open.length;
  const draftPlace = places.get("draft");
  const conversation = !draft && !listing ? list.find(({ id }) => id === opened) : undefined;
  const conversationPlace = conversation && places.get(conversation.id);
  const pointedAt = list.find(({ id }) => id === (listing ? pointed : conversation?.id));
  /** What is highlighted: a drag, what is chosen for the draft with the part under the pointer, or the 批注 that is looked at. */
  const chosen = draftHere ? partsOf("draft", draft) : pointedAt && !picking ? partsOf(pointedAt.id, pointedAt) : [];
  const outlines: (Rect & { text?: boolean })[] = [
    ...(dragged ? dragged.lines?.map(asText) ?? [dragged.rect] : hovered ? [hovered.rect] : []),
    ...chosen.flatMap(({ id }) => { const place = places.get(id); return place?.state === "shown" ? place.lines?.map(asText) ?? [place.rect] : []; }),
  ];

  return (
    <div ref={wrap} className="bosun-artifact-pane__frame-wrap annotated">
      <ArtifactFrame
        key={`${item.id}:v${item.version}:${reloads}`}
        item={item}
        html={html}
        theme={theme}
        site={site}
        reply={source.replyArtifact ? message => source.replyArtifact!(threadId, message) : undefined}
        annotations={{ on: picking, escape: busy, still, cancelled, anchors, reveal, onEvent, onPage }}
        {...events}
      />
      <div className="annotation-marks">
        {outlines.map((outline, index) => (
          <div key={index} className="annotation-outline" data-testid="annotation-outline" data-text={outline.text} data-drag={(index === 0 && dragged && !dragged.lines) || undefined} style={{ left: outline.x, top: outline.y, width: outline.w, height: outline.h }}>
          </div>
        ))}
        {!dragged && hovered?.title && <PointerName {...hovered} size={size} />}
        {!hidden && marked.map(entry => {
          const place = places.get(entry.id);
          return place?.state === "shown" && (
            <button
              key={entry.id} type="button" className="annotation-pin tabular" data-testid={`annotation-pin:${entry.number}`} aria-label={`批注 ${entry.number}：${entry.notes[0]!.text}`} title={entry.notes[0]!.text}
              data-selected={opened === entry.id || undefined} style={pinAt(entry.anchor.type, place, size)}
              onClick={() => { setListing(false); setOpened(opened === entry.id ? undefined : entry.id); if (draft && !draft.text.trim()) actions.setDraft(undefined); }}
            >
              {entry.number}
            </button>
          );
        })}
      </div>

      {draft && page !== undefined && (
        <Composer
          draft={draft} rect={!stale && draftPlace?.state === "shown" ? draftPlace.rect : undefined} size={size} stale={stale} agent={agent} blocked={blocked} full={list.length >= MAX_ANNOTATIONS}
          onChange={text => actions.setDraft({ ...draft, text })}
          onComment={() => submit(false)} onSend={() => submit(true)} onPickAgain={() => setPicking(true)} onClose={closeComposer}
        />
      )}
      {conversation && (
        <Conversation
          key={conversation.id} annotation={conversation} rect={conversationPlace?.state === "shown" ? conversationPlace.rect : undefined} size={size} lost={isHere(conversation) && conversationPlace?.state === "lost"}
          agent={agent} blocked={blocked} actions={actions} onSend={note => send(conversation, note)} onMove={isHere(conversation) ? () => move(conversation) : undefined} onRemove={() => remove([conversation])} onClose={() => setOpened(undefined)}
        />
      )}
      {listing && !draft && (
        <section className="annotation-panel annotation-list" aria-label="批注列表" data-testid="annotation-list">
          <div className="annotation-panel__head">
            <b>批注{open.length > 0 && <span className="annotation-list__count tabular">{open.length}</span>}</b>
            {done > 0 && <TextButton label={all ? "隐藏已解决" : `显示已解决 ${done}`} testId="annotation-show-resolved" onClick={() => setAll(!all)} />}
            <button type="button" className="artifact-tool" aria-label="关闭批注列表" title="关闭" onClick={() => { setListing(false); listButton.current?.focus({ preventScroll: true }); }}><Icon name="x" size={14} /></button>
          </div>
          <div className="annotation-list__body">
            {shown.length === 0 && <p className="annotation-empty">{done > 0 ? "没有未解决的批注" : "还没有批注。点“添加批注”，再选中页面里的内容。"}</p>}
            {now.length > 0 && <ul>{rows(now)}</ul>}
            {earlier.length > 0 && <><h3>旧版本的批注</h3><ul data-testid="annotation-earlier">{[...new Set(earlier.map(entry => entry.version))].sort((a, b) => b - a).map(version => (
              <React.Fragment key={version}><li className="annotation-version">v{version}</li>{rows(earlier.filter(entry => entry.version === version))}</React.Fragment>
            ))}</ul></>}
          </div>
          <p className="annotation-scope" data-testid="annotation-scope">
            {book.unsaved ? "刚才的改动没有保存到这台设备，关闭页面后会丢失。" : book.kept ? "只保存在这台设备上" : "只保留到关闭页面，登录账号后会保存在这台设备上"}
          </p>
        </section>
      )}

      <div className="annotation-dock">
        {removed
          ? <span className="annotation-hint" role="status">已删除{removed.length > 1 ? ` ${removed.length} 条批注` : `批注 ${removed[0]!.number}`}<button type="button" data-testid="annotation-undo" onClick={() => { actions.restore(removed); setRemoved(undefined); }}>撤销</button></span>
          : copied ? <span className="annotation-hint" role="status">{copied === "copied" ? "已复制未解决的批注" : "复制失败"}</span>
          : picking && <span className="annotation-hint" role="status" data-testid="annotation-hint">{draft ? "按住 ⌘ 或 Ctrl 点击，可以再选几处" : "点击元素、划选文字或拖动框选"}</span>}
        <div className="annotation-tools" role="toolbar" aria-label="批注" data-open={picking || undefined}>
          {picking && <>
            <Tool icon={still ? "play" : "pause"} label={still ? "继续播放动画" : "暂停动画"} testId="annotation-still" pressed={still} onClick={() => setStill(!still)} />
            <Tool icon={hidden ? "eye-off" : "eye"} label={hidden ? "显示标记" : "隐藏标记"} testId="annotation-hide" pressed={hidden} disabled={marked.length === 0} onClick={() => setHidden(!hidden)} />
            <Tool icon="copy" label="复制未解决的批注" testId="annotation-copy" disabled={!ofVersion.some(entry => !entry.resolvedAt)} onClick={() => void copy()} />
            <Tool icon="trash" label="清空这个版本的批注" testId="annotation-clear" disabled={ofVersion.length === 0} onClick={() => remove(ofVersion)} />
          </>}
          <button
            ref={listButton} type="button" className="annotation-tool" data-testid="annotation-list-toggle" disabled={!book.loaded} aria-expanded={listing} title="批注列表"
            aria-label={open.length > 0 ? `批注列表，${open.length} 条未解决` : "批注列表"} onClick={() => { setListing(!listing); setOpened(undefined); }}
          >
            <Icon name="list" size={16} />
            {open.length > 0 && <span className="tabular" data-testid="annotation-count">{open.length}</span>}
          </button>
          {picking && <i className="annotation-tools__rule" />}
          <button
            ref={toggle} type="button" className="annotation-tool" data-testid="annotation-toggle" disabled={!book.loaded} aria-pressed={picking} aria-label={picking ? "退出批注" : "添加批注"} title={picking ? "退出批注（Esc）" : "添加批注"}
            onClick={() => { if (picking) stopPicking(); else { setPicking(true); setListing(false); setOpened(undefined); } }}
          >
            <Icon name={picking ? "x" : "comment-plus"} size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}

function Tool({ icon, label, testId, pressed, disabled, onClick }: { icon: string; label: string; testId: string; pressed?: boolean; disabled?: boolean; onClick: () => void }) {
  return <button type="button" className="annotation-tool" data-testid={testId} aria-label={label} title={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}><Icon name={icon} size={16} /></button>;
}
