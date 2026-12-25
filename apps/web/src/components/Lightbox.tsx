import { useEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { formatBytes, type BosunDataSource } from "@bosun/client-core";

import { useFlash } from "../markdown/CodeBlock.tsx";
import type { Picture } from "../state/pictures.ts";
import { Icon } from "./Icon.tsx";
import { ActionButton } from "./kit.tsx";
import { useModalFocus } from "./useModalFocus.ts";

export type Shown = { id: string; name: string; picture: Picture };

const MAX_ZOOM = 8;

async function copyPicture({ blob }: Picture): Promise<void> {
  if (!navigator.clipboard || typeof ClipboardItem === "undefined") throw new Error("no image clipboard");
  // A clipboard takes only PNG.
  const png = blob.type === "image/png" ? blob : createImageBitmap(blob).then(bitmap => {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
    return new Promise<Blob>((resolve, reject) => canvas.toBlob(out => (out ? resolve(out) : reject(new Error("no picture"))), "image/png"));
  });
  // Safari takes the promise only while the press is still being handled.
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

/** Returns whether the app itself saved it. A browser shows its own downloads. */
async function savePicture(source: BosunDataSource, { name, picture }: Shown): Promise<boolean> {
  if (source.saveFile) {
    await source.saveFile(name, new Uint8Array(await picture.blob.arrayBuffer()));
    return true;
  }
  const link = document.createElement("a");
  link.href = picture.url;
  link.download = name;
  link.click();
  return false;
}

/** The pictures of one message over the whole window: the next and the one before, larger and smaller, copy and save. */
export function Lightbox({ shown, at, source, onClose }: { shown: readonly Shown[]; at: number; source: BosunDataSource; onClose: () => void }) {
  const [index, setIndex] = useState(at);
  const [view, setView] = useState({ zoom: 1, x: 0, y: 0 });
  const [said, say] = useFlash<string>();
  const panel = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const drag = useRef<{ x: number; y: number; view: typeof view; spread?: number }>(undefined);
  useModalFocus(panel);
  const current = shown[index]!;
  const { picture, name } = current;

  /** Keeps a part of the picture in the window. */
  const place = (zoom: number, x: number, y: number) => {
    const next = Math.min(MAX_ZOOM, Math.max(1, zoom));
    const [w, h] = [image.current?.offsetWidth ?? 0, image.current?.offsetHeight ?? 0];
    const within = (value: number, size: number) => Math.max(-size * next / 2, Math.min(size * next / 2, value));
    setView(next === 1 ? { zoom: 1, x: 0, y: 0 } : { zoom: next, x: within(x, w), y: within(y, h) });
  };
  const zoomBy = (factor: number) => place(view.zoom * factor, view.x * factor, view.y * factor);
  const step = (by: number) => {
    if (!shown[index + by]) return;
    setIndex(index + by);
    setView({ zoom: 1, x: 0, y: 0 });
  };
  /** One pixel of the picture on one of the page, and back. */
  const toggle = () => place(view.zoom > 1 ? 1 : Math.max(2, picture.width / (image.current?.offsetWidth || picture.width)), 0, 0);

  const keys = useRef((_: KeyboardEvent) => {});
  keys.current = event => {
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    const act = ({
      Escape: onClose, ArrowLeft: () => step(-1), ArrowRight: () => step(1),
      "+": () => zoomBy(1.25), "=": () => zoomBy(1.25), "-": () => zoomBy(0.8), 0: () => place(1, 0, 0),
    } as Record<string, () => void>)[event.key];
    // The page behind has keys of its own.
    if (event.key !== "Tab" && event.key !== "Enter" && event.key !== " ") event.stopPropagation();
    if (!act) return;
    event.preventDefault();
    act();
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => keys.current(event);
    window.addEventListener("keydown", onKey, true);
    panel.current?.focus();
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const spread = () => {
    const [a, b] = [...fingers.current.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : undefined;
  };
  const begin = (event: PointerEvent) => {
    const distance = spread();
    drag.current = { x: event.clientX, y: event.clientY, view, ...(distance ? { spread: distance } : {}) };
  };
  const onDown = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture?.(event.pointerId);
    fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    begin(event);
  };
  const onMove = (event: PointerEvent) => {
    if (!fingers.current.has(event.pointerId) || !drag.current) return;
    fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const { x, y, view: from, spread: first } = drag.current;
    const now = spread();
    if (first && now) place(from.zoom * now / first, from.x * now / first, from.y * now / first);
    else if (from.zoom > 1) place(from.zoom, from.x + event.clientX - x, from.y + event.clientY - y);
  };
  const onUp = (event: PointerEvent) => {
    const from = drag.current;
    fingers.current.delete(event.pointerId);
    drag.current = undefined;
    if (!from || from.spread || from.view.zoom > 1 || event.type === "pointercancel") return;
    const [dx, dy] = [event.clientX - from.x, event.clientY - from.y];
    if (dy > 70 && dy > Math.abs(dx)) onClose();
    else if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
  };

  const large = view.zoom > 1.05;
  return createPortal(
    <div ref={panel} className="lightbox" role="dialog" aria-modal="true" aria-label={`查看图片 ${name}`} data-testid="lightbox" tabIndex={-1}>
      <div className="lightbox__head">
        <div className="lightbox__name">
          <strong className="truncate">{name}</strong>
          <span>{picture.width}×{picture.height} · {formatBytes(picture.blob.size)}</span>
        </div>
        <span className="lightbox__said" role="status">{said}</span>
        <button type="button" className="lightbox__wide" aria-label="缩小" disabled={view.zoom <= 1} onClick={() => zoomBy(0.8)}>−</button>
        <button type="button" className="lightbox__wide lightbox__fit" aria-label={large ? "适应窗口" : "放大到原始大小"} onClick={toggle}>{large ? "适应" : "1:1"}</button>
        <button type="button" className="lightbox__wide" aria-label="放大" disabled={view.zoom >= MAX_ZOOM} onClick={() => zoomBy(1.25)}>+</button>
        <ActionButton aria-label="复制图片" title="复制图片" onClick={() => copyPicture(picture).then(() => say("已复制图片"), () => say("无法复制"))}>
          <Icon name="copy" size={15} />
        </ActionButton>
        <ActionButton aria-label="保存" title="保存" onClick={() => savePicture(source, current).then(here => { if (here) say("已保存到“下载”"); }, () => say("保存失败"))}>
          <Icon name="download" size={15} />
        </ActionButton>
        <button type="button" aria-label="关闭" title="关闭" onClick={onClose}><Icon name="x" size={14} /></button>
      </div>
      <div className="lightbox__body">
        {shown.length > 1 && <button type="button" aria-label="上一张" disabled={index === 0} onClick={() => step(-1)}><Icon name="chevron-left" size={16} /></button>}
        <div
          className="lightbox__stage"
          data-large={view.zoom > 1 || undefined}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onDoubleClick={toggle}
          onWheel={event => { if (event.ctrlKey || view.zoom > 1) zoomBy(Math.exp(-event.deltaY / 300)); }}
        >
          <img
            ref={image}
            src={picture.url}
            alt={name}
            draggable={false}
            style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}
          />
        </div>
        {shown.length > 1 && <button type="button" aria-label="下一张" disabled={index === shown.length - 1} onClick={() => step(1)}><Icon name="chevron-right" size={16} /></button>}
      </div>
      <div className="lightbox__foot">
        {index + 1} / {shown.length} · {view.zoom > 1 ? `${Math.round(view.zoom * 100)}% · 双击还原` : "双击放大"}
      </div>
    </div>,
    document.body,
  );
}
