import React, { useRef } from "react";
import { PERMISSION_MODE_META, retryLines, type SubtaskItem } from "@bosun/client-core";
import { Bullets, Button, Modal } from "./kit.tsx";

/** The confirmation before an ended subtask runs again. */
export function SubtaskRetryDialog({ task, available, onClose, onConfirm }: {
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
          <Bullets lines={retryLines(task, mode ? PERMISSION_MODE_META[mode].label : "")} />
        </>
      ) : <p data-testid="subtask-retry-changed">任务已经变化，这次什么都没有发出。看过任务现在的内容再决定。</p>}
    </Modal>
  );
}
