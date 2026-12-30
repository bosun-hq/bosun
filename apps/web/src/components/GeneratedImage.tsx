import { useContext, useId, useRef, useState } from "react";
import { itemOfStep } from "@bosun/client-core";

import { MessageLinksContext } from "../markdown/context.ts";
import { drawingState, type DrawingState, type WorkRow } from "../timeline/work.ts";
import { Icon } from "./Icon.tsx";
import { DRAWN, MessageFiles } from "./Pictures.tsx";
import { Chevron } from "./ToolCalls.tsx";
import { Spinner } from "./kit.tsx";

const instead: Record<DrawingState, string> = {
  waiting: "等待图片…", unsure: "没有收到图片",
  running: "正在生成图片…", ok: "图片已生成，附件未同步", failed: "图片生成失败", declined: "图片生成已拒绝", interrupted: "图片生成已中断", unknown: "图片生成已中断",
};
const words: Record<DrawingState, string> = {
  waiting: "已派发，图片还没有返回", unsure: "没有收到图片，也没有收到失败的消息", running: "进行中", ok: "已完成", failed: "失败", declined: "已拒绝", interrupted: "已中断", unknown: "已中断" };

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
  // Who watched the place while the agent drew keeps it as it is, so that nothing around it moves when the picture comes.
  const held = useRef(files.length === 0);
  if (files.length > 1) held.current = false;
  return (
    <div className="drawing" data-testid={`generated-image:${step.id}`}>
      {files.length ? <MessageFiles itemId={itemOfStep(row.broughtBy ?? step.id)} files={files} large frame={held.current ? DRAWN : undefined} /> : (
        <div className="pic" data-large data-state={going && !cut ? "loading" : "none"} style={{ width: DRAWN.width, aspectRatio: `${DRAWN.width} / ${DRAWN.height}` }}>
          <div className="pic-wait" role="status">
            {going && !cut ? <Spinner /> : <Icon name={state === "ok" || cut ? "image" : "image-off"} size={16} />}
            <span>{cut ? "机器离线，图片状态未知" : row.retried && going ? "正在重试，等待图片…" : instead[state]}</span>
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
          <p>状态：{files.length ? words.ok : cut ? "机器离线，重新连上后更新" : words[state]}</p>
          {state === "unsure" && <p>图片可能在回复的链接里。</p>}
          {state === "failed" && step.output && step.output !== "[image]" && <p>{step.output}</p>}
        </div>
      )}
    </div>
  );
}
