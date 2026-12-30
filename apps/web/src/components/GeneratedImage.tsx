import { useContext, useId, useRef, useState } from "react";
import { itemOfStep } from "@bosun/client-core";

import { MessageLinksContext } from "../markdown/context.ts";
import type { WorkRow } from "../timeline/work.ts";
import { callState, type CallState } from "../timeline/tool-run.ts";
import { Icon } from "./Icon.tsx";
import { DRAWN, MessageFiles } from "./Pictures.tsx";
import { Chevron } from "./ToolCalls.tsx";
import { Spinner } from "./kit.tsx";

const instead: Record<CallState, string> = {
  running: "正在生成图片…", ok: "图片已生成，附件未同步", failed: "图片生成失败", declined: "图片生成已拒绝", interrupted: "图片生成已中断", unknown: "图片生成已中断",
};
const words: Record<CallState, string> = { running: "进行中", ok: "已完成", failed: "失败", declined: "已拒绝", interrupted: "已中断", unknown: "已中断" };

/** A picture that the agent drew, with what it was asked for behind the line under it. */
export function GeneratedImage({ row: { step, turn } }: { row: Extract<WorkRow, { kind: "drawing" }> }) {
  const [open, setOpen] = useState(false);
  const details = useId();
  const { pictures } = useContext(MessageLinksContext);
  const state = callState(step, turn);
  const files = pictures?.source.readAttachment ? step.attachments?.filter(file => file.kind === "image") ?? [] : [];
  const prompt = step.generatedImage?.prompt;
  // Who watched the place while the agent drew keeps it as it is, so that nothing around it moves when the picture comes.
  const held = useRef(files.length === 0);
  if (files.length > 1) held.current = false;
  return (
    <div className="drawing" data-testid={`generated-image:${step.id}`}>
      {files.length ? <MessageFiles itemId={itemOfStep(step.id)} files={files} large frame={held.current ? DRAWN : undefined} /> : (
        <div className="pic" data-large data-state={state === "running" ? "loading" : "none"} style={{ width: DRAWN.width, aspectRatio: `${DRAWN.width} / ${DRAWN.height}` }}>
          <div className="pic-wait" role="status">
            {state === "running" ? <Spinner /> : <Icon name={state === "ok" ? "image" : "image-off"} size={16} />}
            <span>{instead[state]}</span>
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
          <p>状态：{words[state]}</p>
          {state === "failed" && step.output && step.output !== "[image]" && <p>{step.output}</p>}
        </div>
      )}
    </div>
  );
}
