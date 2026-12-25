import { useContext, useRef, useState } from "react";
import { formatBytes, type AttachmentMeta } from "@bosun/client-core";

import { MessageLinksContext } from "../markdown/context.ts";
import { usePicture, type Picture, type PictureSource, type PictureState } from "../state/pictures.ts";
import { Icon } from "./Icon.tsx";
import { Button, Spinner } from "./kit.tsx";
import { Lightbox, type Shown } from "./Lightbox.tsx";

const THUMB = 260;
/** A picture that the agent drew is the answer, not a thumbnail. */
const LARGE = 480;

/** The size of a picture inside a square of `max`, never above its own. */
export function fitSize(width: number, height: number, max: number): { width: number; height: number } {
  const scale = Math.min(max / width, max / height, 1);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/** What stands in the box of a picture until it is there, or why it is not. */
export function PictureWait({ state, name, onRetry }: { state: Exclude<PictureState, { phase: "ready" }>; name: string; onRetry: () => void }) {
  if (state.phase === "loading") {
    return <span className="pic-wait" role="status" aria-label={`正在读取 ${name}`}><Spinner /><span>读取中…</span></span>;
  }
  return (
    <span className="pic-wait" role="group" aria-label={`${name}：${state.message}`}>
      <Icon name="image-off" size={16} />
      <span>{state.message}</span>
      {state.retry && <Button compact label="重试" ariaLabel={`重新读取 ${name}`} onClick={onRetry} />}
    </span>
  );
}

function Thumb({ from, itemId, file, large, onReady, onOpen }: {
  from: PictureSource;
  itemId: string;
  file: AttachmentMeta;
  large: boolean;
  onReady: (picture: Picture) => void;
  onOpen: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const state = usePicture(box, `${from.threadId}\n${itemId}\n${file.id}`, file.name, () => from.source.readAttachment!(from.threadId, itemId, file.id));
  const max = large ? LARGE : THUMB;
  const { width: w, height: h } = state.phase === "ready" ? state.picture : { width: file.width ?? 240, height: file.height ?? 160 };
  const size = fitSize(w, h, max);
  const width = Math.max(72, size.width);
  if (state.phase === "ready") onReady(state.picture);
  return (
    <div
      ref={box}
      className="pic"
      data-large={large || undefined}
      data-state={state.phase}
      data-testid={`picture:${file.id}`}
      style={{ width, aspectRatio: `${width} / ${Math.max(54, size.height)}` }}
    >
      {state.phase === "ready" ? (
        <button type="button" aria-label={`查看图片 ${file.name}，${formatBytes(state.picture.blob.size)}`} onClick={onOpen}>
          <img src={state.picture.url} alt="" draggable={false} />
        </button>
      ) : <PictureWait state={state} name={file.name} onRetry={state.again} />}
    </div>
  );
}

/** The files of a message or a tool: pictures as thumbnails that open, the others by name. */
export function MessageFiles({ itemId, files, large = false }: { itemId: string; files: readonly AttachmentMeta[]; large?: boolean }) {
  const { pictures: from } = useContext(MessageLinksContext);
  const ready = useRef(new Map<string, Picture>());
  const [open, setOpen] = useState<{ shown: Shown[]; at: number }>();
  const pictures = from?.source.readAttachment ? files.filter(file => file.kind === "image") : [];
  const others = files.filter(file => !pictures.includes(file));
  const show = (id: string) => {
    const shown = pictures.flatMap(({ id, name }) => {
      const picture = ready.current.get(id);
      return picture ? [{ id, name, picture }] : [];
    });
    setOpen({ shown, at: Math.max(0, shown.findIndex(entry => entry.id === id)) });
  };
  return (
    <>
      {from && pictures.length > 0 && (
        <div className="pics">
          {pictures.map(file => (
            <Thumb
              key={file.id}
              from={from}
              itemId={itemId}
              file={file}
              large={large}
              onReady={picture => ready.current.set(file.id, picture)}
              onOpen={() => show(file.id)}
            />
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className="msg-chips">
          {others.map(file => (
            <span key={file.id} className="msg-chip"><span className="truncate">{file.name}{file.bytes > 0 && ` · ${formatBytes(file.bytes)}`}</span></span>
          ))}
        </div>
      )}
      {open && from && <Lightbox {...open} source={from.source} onClose={() => setOpen(undefined)} />}
    </>
  );
}
