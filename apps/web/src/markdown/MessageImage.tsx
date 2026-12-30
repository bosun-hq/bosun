import { useContext, useRef, useState } from "react";
import { resolveProjectImagePath } from "@bosun/client-core";
import { Icon } from "../components/Icon.tsx";
import { Lightbox } from "../components/Lightbox.tsx";
import { PictureWait } from "../components/Pictures.tsx";
import { usePicture, type PictureSource } from "../state/pictures.ts";
import { drawnImage } from "../files/paths.ts";
import { MessageItemContext, MessageLinksContext, useMessageText } from "./context.ts";
import { DrawnImageLink } from "./DrawnImageLink.tsx";
import { parseWebUrl } from "./web-url.ts";

/** Why a picture is not shown, and where it would come from. */
function reason(src: string): string {
  const web = parseWebUrl(src);
  if (web.ok) return `此主机未获准访问（${web.host}）${web.secure ? "" : " · 未加密"}`;
  if (web.reason === "login") return "含登录信息的地址不加载";
  if (web.reason === "invalid") return "无法确认的地址，不加载";
  if (/^data:/i.test(src.trim())) return "内嵌数据 · 未加载";
  return `${/^[a-z][a-z0-9+.-]*:/i.test(src.trim()) ? "无法确认的地址" : "相对路径"} · 未加载`;
}

/**
 * A picture of the thread's project, read from its machine. A later answer can link to the same path after the file was
 * replaced, so each message reads it for itself.
 */
function ProjectPicture({ from, path, name }: { from: PictureSource; path: string; name: string }) {
  const box = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const messageId = useContext(MessageItemContext);
  const state = usePicture(box, `${from.threadId}\nmessage ${messageId ?? ""}\n${path}`, path, () => from.source.readProjectImage!(from.threadId, path), from.reach);
  return (
    <span ref={box} className="pic pic--project" data-state={state.phase} data-testid={`project-picture:${path}`}>
      {state.phase === "ready" ? (
        <button type="button" aria-label={`查看图片 ${name}`} onClick={() => setOpen(true)}><img src={state.picture.url} alt="" draggable={false} /></button>
      ) : <PictureWait state={state} name={name} onRetry={state.again} />}
      {open && state.phase === "ready" && (
        <Lightbox shown={[{ id: path, name: path.split("/").at(-1)!, picture: state.picture }]} at={0} source={from.source} onClose={() => setOpen(false)} />
      )}
    </span>
  );
}

/**
 * A picture that a message links to. One of the project is read from its machine. One of the web is never fetched: asking for
 * it would tell its host that the message was read.
 */
export function MessageImage({ src = "", alt = "" }: { src?: string | undefined; alt?: string | undefined }) {
  const { pictures: from } = useContext(MessageLinksContext);
  const { streaming } = useMessageText();
  const drawn = drawnImage(src);
  if (drawn !== undefined) return <DrawnImageLink name={drawn}>{alt || drawn || "图片"}</DrawnImageLink>;
  const place = from?.source.readProjectImage ? resolveProjectImagePath(src, from.projectRoot, { scratch: from.scratch, ...(from.folder ? { baseDir: from.folder } : {}) }) : undefined;
  if (from && place?.kind === "project" && !streaming) return <ProjectPicture from={from} path={place.relativePath} name={alt || place.name} />;
  const why = place?.kind === "denied" ? place.message : place?.kind === "project" ? "回复完成后读取" : reason(src);
  return (
    <span className="md-image" role="img" aria-label={`图片未加载：${alt || "无说明"}，${why}`}>
      <Icon name="image" size={13} />
      <span className="truncate">{alt || "图片"}</span>
      <small>· {why}</small>
    </span>
  );
}
