import { useContext, useRef, useState } from "react";
import { formatBytes, type AttachmentMeta, type PendingAttachment } from "@bosun/client-core";

import { MessageLinksContext } from "../markdown/context.ts";
import { localPicture, sentPicture, usePicture, type Picture, type PictureSource, type PictureState } from "../state/pictures.ts";
import { saveBlob } from "../files/save.ts";
import { FileCard } from "./FileCard.tsx";
import { Icon } from "./Icon.tsx";
import { Button } from "./kit.tsx";
import { Lightbox, type Shown } from "./Lightbox.tsx";

const THUMB = 260;
/** A picture that the agent drew is the answer, not a thumbnail. */
const LARGE = 480;

/** Pictures that were sent together all have this size. One alone keeps its shape. */
export const SEVERAL = { width: 172, height: 129 };
export const SEVERAL_ON_PHONE = { width: 146, height: 110 };

const UNKNOWN = { width: 240, height: 160 };

/** The box of a picture. It has it from the start, so that nothing moves when the picture is there. */
function boxOf(size: { width: number; height: number }): { width: number; aspectRatio: string } {
  const width = Math.max(72, size.width);
  return { width, aspectRatio: `${width} / ${Math.max(54, size.height)}` };
}

/** The size of a picture inside a square of `max`, never above its own. */
export function fitSize(width: number, height: number, max: number): { width: number; height: number } {
  const scale = Math.min(max / width, max / height, 1);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/** The place of a picture that the agent draws, before its size is known. Most of them are drawn in this shape. */
export const DRAWN = { width: LARGE, height: LARGE / 1.5 };

/** What stands in the box of a picture until it is there, or why it is not. */
export function PictureWait({ state, name, onRetry }: { state: Exclude<PictureState, { phase: "ready" }>; name: string; onRetry: () => void }) {
  if (state.phase === "loading") {
    return <span className="pic-wait" role="status" aria-label={`正在读取 ${name}`}></span>;
  }
  return (
    <span className="pic-wait" role="group" aria-label={`${name}：${state.message}`}>
      <Icon name="image-off" size={16} />
      <span>{state.message}{state.waits && "，会自动重试"}</span>
      {state.retry && <Button compact label="重试" ariaLabel={`重新读取 ${name}`} onClick={onRetry} />}
    </span>
  );
}

function Thumb({ from, itemId, file, large, frame, onReady, onOpen }: {
  from: PictureSource;
  itemId: string;
  file: AttachmentMeta;
  large: boolean;
  frame?: Frame | undefined;
  onReady: (picture: Picture) => void;
  onOpen: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const state = usePicture(box, `${from.threadId}\n${itemId}\n${file.id}`, file.name, () => localPicture(file.id) ?? from.source.readAttachment!(from.threadId, itemId, file.id), from.reach);
  const max = large ? LARGE : THUMB;
  const unknown = large ? DRAWN : UNKNOWN;
  // What was sent from here is there already.
  const [here] = useState(() => sentPicture(file.id));
  const { width: w, height: h } = state.phase === "ready" ? state.picture : file.width && file.height ? { width: file.width, height: file.height } : here?.size ?? unknown;
  const size = frame ?? fitSize(w, h, max);
  if (state.phase === "ready") onReady(state.picture);
  return (
    <div
      ref={box}
      className="pic"
      data-large={large || undefined}
      data-state={here && state.phase === "loading" ? "ready" : state.phase}
      data-testid={`picture:${file.id}`}
      style={boxOf(size)}
    >
      {state.phase === "ready" ? (
        <button type="button" aria-label={`查看图片 ${file.name}，${formatBytes(state.picture.blob.size)}`} onClick={onOpen}>
          <img src={here?.url ?? state.picture.url} alt="" draggable={false} />
        </button>
      ) : here && state.phase === "loading" ? <img src={here.url} alt={file.name} draggable={false} /> : <PictureWait state={state} name={file.name} onRetry={state.again} />}
    </div>
  );
}

/** A picture that is on its way, in the box that it has when it is there. */
export function SendingPicture({ file, frame, sending }: { file: PendingAttachment; frame?: Frame | undefined; sending: boolean }) {
  const [size, setSize] = useState(() => (file.width && file.height ? { width: file.width, height: file.height } : sentPicture(file.id)?.size));
  const { width, height } = size ?? UNKNOWN;
  return (
    <span className="pic" data-state={sending ? "sending" : "ready"} style={boxOf(frame ?? fitSize(width, height, THUMB))}>
      <img src={file.previewUrl} alt={file.name} onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => { if (!size && naturalWidth) setSize({ width: naturalWidth, height: naturalHeight }); }} />
    </span>
  );
}

export interface Frame { width: number; height: number }

/** The files of a message or a tool: pictures as thumbnails that open, the others by name. With a `frame`, each picture has a box of that size. */
export function MessageFiles({ itemId, files, large = false, frame }: { itemId: string; files: readonly AttachmentMeta[]; large?: boolean; frame?: Frame | undefined }) {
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
              frame={frame}
              onReady={picture => ready.current.set(file.id, picture)}
              onOpen={() => show(file.id)}
            />
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className="msg-chips">
          {others.map(file => (
            <FileCard
              key={file.id} name={file.name} bytes={file.bytes}
              onSave={from?.source.readAttachment && (async () => {
                const bytes = await from.source.readAttachment!(from.threadId, itemId, file.id);
                return saveBlob(from.source, file.name, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: file.mime }));
              })}
            />
          ))}
        </div>
      )}
      {open && from && <Lightbox {...open} source={from.source} onClose={() => setOpen(undefined)} />}
    </>
  );
}
