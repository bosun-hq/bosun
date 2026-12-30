import { useContext, useId, useRef, useState } from "react";
import { itemOfStep } from "@bosun/client-core";

import { MessageLinksContext } from "../markdown/context.ts";
import { linkedFile } from "../files/paths.ts";
import { MessageLink } from "../markdown/MessageLink.tsx";
import { drawingState, type DrawingState, type WorkRow } from "../timeline/work.ts";
import { Icon } from "./Icon.tsx";
import { DRAWN, MessageFiles, PictureWait } from "./Pictures.tsx";
import { Lightbox } from "./Lightbox.tsx";
import { usePicture, type PictureSource } from "../state/pictures.ts";
import { Chevron } from "./ToolCalls.tsx";
import { Spinner } from "./kit.tsx";

const instead: Record<DrawingState, string> = {
  waiting: "等待图片…", unsure: "没有收到图片",
  running: "正在生成图片…", ok: "图片已生成，附件未同步", failed: "图片生成失败", declined: "图片生成已拒绝", interrupted: "图片生成已中断", unknown: "图片生成已中断",
};
const words: Record<DrawingState, string> = {
  waiting: "已派发，图片还没有返回", unsure: "没有收到图片，也没有收到失败的消息", running: "进行中", ok: "已完成", failed: "失败", declined: "已拒绝", interrupted: "已中断", unknown: "已中断" };

/** The images of the reply that the details list, one by one; the rest are only in the reply. */
const CHOICES = 6;

/** What a link of the reply is called here: its own words, or the name of its file, never a whole path. */
function shownName(label: string): string {
  const parts = label.trim().replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts.length > 1 ? parts.at(-1) || "图片" : label.trim() || "图片";
}

/**
 * An image that the reply links to, shown in the place of the one that did not come. It is read for this card alone, so that
 * a later image under the same path does not take its place while the page is open.
 */
function ReplyPicture({ from, card, path, name, href, single }: { from: PictureSource; card: string; path: string; name: string; href: string; single: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const state = usePicture(box, `${from.threadId}\nreply ${card}\n${path}`, path, () => from.source.readProjectImage!(from.threadId, path), from.reach);
  const size = single ? DRAWN : { width: 236, height: 177 };
  return (
    <figure className="reply-picture" style={{ width: size.width }}>
      <div ref={box} className="pic" data-large data-state={state.phase} data-testid={`reply-picture:${path}`} style={{ width: "100%", aspectRatio: `${size.width} / ${size.height}` }}>
        {state.phase === "ready"
          ? <button type="button" aria-label={`查看图片 ${name}`} onClick={() => setOpen(true)}><img src={state.picture.url} alt="" draggable={false} /></button>
          : <PictureWait state={state} name={name} onRetry={state.again} />}
      </div>
      <figcaption className="truncate">{single && "回复里的图片："}<MessageLink href={href}>{name}</MessageLink></figcaption>
      {open && state.phase === "ready" && (
        <Lightbox shown={[{ id: path, name: path.split("/").at(-1)!, picture: state.picture }]} at={0} source={from.source} onClose={() => setOpen(false)} />
      )}
    </figure>
  );
}

/** A picture that the agent drew, with what it was asked for behind the line under it. */
export function GeneratedImage({ row, offline = false }: {
  row: Extract<WorkRow, { kind: "drawing" }>;
  /** Nothing arrives from the machine now, so nothing is said to go on. */
  offline?: boolean;
}) {
  const { step } = row;
  const [open, setOpen] = useState(false);
  const details = useId();
  const { pictures } = useContext(MessageLinksContext);
  const state = drawingState(row);
  const going = state === "running" || state === "waiting";
  const cut = going && offline;
  const files = pictures?.source.readAttachment ? step.attachments?.filter(file => file.kind === "image") ?? [] : [];
  const prompt = step.generatedImage?.prompt;
  // The call brought nothing, but the answer of its turn links to an image. Only a single one is pointed to.
  // A link counts only when it names a file of the thread's folder, the same way that a link of the message opens it.
  const linked = !files.length && state === "unsure" && !cut && pictures
    ? row.inReply?.filter(link => linkedFile(link.href, pictures.projectRoot, pictures.folder)) ?? [] : [];
  const reply = linked.length ? linked : undefined;
  const only = reply?.length === 1 ? reply[0] : undefined;
  const shown = reply && pictures?.source.readProjectImage ? reply.slice(0, CHOICES) : undefined;
  // Who watched the place while the agent drew keeps it as it is, so that nothing around it moves when the picture comes.
  const held = useRef(files.length === 0);
  if (files.length > 1) held.current = false;
  return (
    <div className="drawing" data-testid={`generated-image:${step.id}`}>
      {files.length ? <MessageFiles itemId={itemOfStep(row.broughtBy ?? step.id)} files={files} large frame={held.current ? DRAWN : undefined} /> : shown ? (
        <div data-testid={`generated-image-reply:${step.id}`}>
          {!only && <p className="drawing__note">调用没有带回图片。这一轮的回复里有 {reply!.length} 张，无法确定哪张是生成的：</p>}
          <div className="pics">
            {shown.map(link => (
              <ReplyPicture key={link.href} from={pictures!} card={step.id} href={link.href} name={shownName(link.label)} single={Boolean(only)}
                path={linkedFile(link.href, pictures!.projectRoot, pictures!.folder)!.path} />
            ))}
          </div>
          {reply!.length > CHOICES && <p className="drawing__note">另有 {reply!.length - CHOICES} 张，请在回复正文中查看。</p>}
        </div>
      ) : (
        <div className="pic" data-large data-state={going && !cut ? "loading" : "none"} style={{ width: DRAWN.width, aspectRatio: `${DRAWN.width} / ${DRAWN.height}` }}>
          <div className="pic-wait" role="status">
            {going && !cut ? <Spinner /> : <Icon name={state === "ok" || cut || reply ? "image" : "image-off"} size={16} />}
            <span data-testid={reply ? `generated-image-reply:${step.id}` : undefined}>
              {cut ? "机器离线，图片状态未知"
                : row.retried && going ? "正在重试，等待图片…"
                : only ? <>图片在回复里：<MessageLink href={only.href}>{shownName(only.label)}</MessageLink></>
                : reply ? `回复里有 ${reply.length} 个图片链接，无法确定是哪一张`
                : instead[state]}
            </span>
          </div>
        </div>
      )}
      <button type="button" className="drawing__caption" aria-expanded={open} aria-controls={details} title={prompt} onClick={() => setOpen(!open)}>
        {files.length ? "生成的图片" : "生成详情"}
        <Chevron open={open} size={12} />
      </button>
      {open && (
        <div id={details} className="drawing__details">
          {prompt && <p>提示词：{prompt}</p>}
          <p>状态：{files.length ? words.ok : cut ? "机器离线，重新连上后更新" : reply ? "调用记录没有附带图片" : words[state]}</p>
          {only && <p>这一轮的回复里只有这一个图片链接。</p>}
          {reply && !only && !shown && (
            <>
              <p>这一轮的回复里有 {reply.length} 个图片链接，无法确定哪一张是生成的图片，可在下方分别查看。</p>
              <ul aria-label="这一轮回复里的图片" style={{ margin: 0, paddingLeft: 18 }}>
                {reply.slice(0, CHOICES).map((link, at) => (
                  <li key={`${at}:${link.href}`} style={{ overflowWrap: "anywhere", wordBreak: "break-word" }}>
                    <MessageLink href={link.href}><span style={{ overflowWrap: "anywhere" }}>{shownName(link.label)}</span></MessageLink>
                  </li>
                ))}
              </ul>
              {reply.length > CHOICES && <p>另有 {reply.length - CHOICES} 个图片链接，请在回复正文中查看。</p>}
            </>
          )}
          {state === "unsure" && !reply && <p>图片可能在回复的链接里。</p>}
          {state === "failed" && step.output && step.output !== "[image]" && <p>{step.output}</p>}
        </div>
      )}
    </div>
  );
}
