import React, { useMemo, useRef, useState } from "react";
import { PERMISSION_MODE_META, retryConfirmation, textStart, type BosunDataSource, type SubtaskItem } from "@bosun/client-core";
import { Bullets, Button, Modal } from "./kit.tsx";

/** The confirmation before an ended subtask runs again. */
export function SubtaskRetryDialog({ source, task, available, onClose, onConfirm }: {
  source: BosunDataSource;
  task: SubtaskItem;
  /** False once the task has changed and cannot be run again as it was. */
  available: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  // What was read is what gets confirmed: another attempt meanwhile is another task to read about.
  const read = useRef(task);
  const same = available && read.current.attemptId === task.attemptId && read.current.retryOffer?.action === task.retryOffer?.action;
  const mode = task.retryOffer?.mode ?? task.permissionMode;
  const { lines, statement, warnings, base } = useMemo(
    () => retryConfirmation(source, task, mode ? PERMISSION_MODE_META[mode].label : ""),
    [source, task, mode],
  );
  const [wholeId, setWholeId] = useState(false);
  const [wholeText, setWholeText] = useState(false);
  const text = task.retryOffer?.text;
  const { start, cut } = textStart(text ?? "");
  return (
    <Modal id="subtask-retry-dialog" title="重试这个子任务？" onClose={onClose}
      footer={request => same ? (
        <>
          <Button testId="subtask-retry-cancel" label="取消" variant="tertiary" onClick={request} />
          <Button testId="subtask-retry-confirm" label="重试" variant="primary" onClick={onConfirm} />
        </>
      ) : <Button testId="subtask-retry-cancel" label="关闭" variant="tertiary" onClick={request} />}>
      {same ? (
        <>
          <p className="bosun-retry-task">{task.title}</p>
          <Bullets lines={lines} />
          {base && (
            <div className="bosun-retry-part">
              <Button testId="subtask-retry-base-expand" label={wholeId ? "收起 ID" : "显示完整 ID"} variant="tertiary" compact onClick={() => setWholeId(open => !open)} />
              {wholeId && <p className="bosun-retry-task mono" data-testid="subtask-retry-base">{base}</p>}
            </div>
          )}
          {statement && (
            <div className="bosun-retry-part" data-testid="subtask-retry-profile">
              <h3>DSH 执行配置意味着：</h3>
              <Bullets lines={statement} />
            </div>
          )}
          {warnings.length > 0 && (
            <div className="bosun-retry-warnings" data-testid="subtask-retry-warnings">
              {warnings.map(line => <p key={line}>{line}</p>)}
            </div>
          )}
          {text !== undefined && (
            <div className="bosun-retry-part">
              <h3>任务内容（与上一次完全相同，原样再发一次）</h3>
              <p className="bosun-retry-task" data-testid="subtask-retry-text">{wholeText ? text : start}</p>
              {cut && <Button testId="subtask-retry-expand" label={wholeText ? "收起" : "展开全文"} variant="tertiary" compact onClick={() => setWholeText(open => !open)} />}
            </div>
          )}
        </>
      ) : <p data-testid="subtask-retry-changed">任务已经变化，这次什么都没有发出。看过任务现在的内容再决定。</p>}
    </Modal>
  );
}
