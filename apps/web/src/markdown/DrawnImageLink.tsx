import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Lightbox } from "../components/Lightbox.tsx";
import { usePicture, type PictureSource } from "../state/pictures.ts";
import { MessageItemContext, MessageLinksContext, type DrawnImage } from "./context.ts";

/** Reads the image and shows it over the window. What keeps it from being shown stands next to the link. */
function Opened({ from, image, onClose }: { from: PictureSource; image: DrawnImage; onClose: () => void }) {
  const place = useRef<HTMLSpanElement>(null);
  const state = usePicture(place, `${from.threadId}\n${image.itemId}\n${image.id}`, image.name, () => from.source.readAttachment!(from.threadId, image.itemId, image.id), from.reach);
  return (
    <span ref={place} role="status">
      {state.phase === "loading" && <small> · 正在读取…</small>}
      {state.phase === "error" && <small> · {state.message}</small>}
      {state.phase === "ready" && <Lightbox shown={[{ id: image.id, name: image.name, picture: state.picture }]} at={0} source={from.source} onClose={onClose} />}
    </span>
  );
}

/** A link to an image that Antigravity drew. The card of the image has it too, so it is not drawn a second time. */
export function DrawnImageLink({ name, children }: { name: string; children?: ReactNode }) {
  const { drawn, pictures } = useContext(MessageLinksContext);
  const messageId = useContext(MessageItemContext);
  const [open, setOpen] = useState(false);
  const image = name && pictures?.source.readAttachment && drawn?.(name, messageId);
  useEffect(() => setOpen(false), [image ? image.id : ""]);
  if (!image) return <span className="md-link md-link--inert" title={name}>{children}</span>;
  return (
    <>
      <button type="button" className="md-link" title={name} onClick={() => setOpen(true)}>{children}</button>
      {open && <Opened from={pictures!} image={image} onClose={() => setOpen(false)} />}
    </>
  );
}
