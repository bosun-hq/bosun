import React, { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { ApprovalItem, BosunDataSource, QuestionItem, WorkTaskRequest, WorkTaskTarget } from "@bosun/client-core";
import { ActionButton } from "./kit.tsx";

const MAX_OPTIONS = 4;

/** The request behind a row, when it is small enough to settle without opening the Thread. */
function answerable(source: BosunDataSource, request: WorkTaskRequest): ApprovalItem | QuestionItem | null {
  const { target } = request;
  if (target.type !== "thread" || !target.itemId || source.connection() !== "connected") return null;
  const item = source
    .thread(target.threadId)
    ?.items.find(i => i.id === target.itemId || ((i.kind === "approval" || i.kind === "question") && i.requestId === target.itemId));
  // Only a whole command of one line is fully visible in a row. Every other approval has more to read before the user signs it.
  if (item?.kind === "approval") {
    const complete = item.type === "command" && item.commandComplete && !/[\r\n]/.test(item.command?.trim() ?? "") && !item.scopeSummary && !item.diffs?.length && !item.hosts?.length;
    return item.state === "pending" && complete ? item : null;
  }
  if (item?.kind !== "question" || item.state !== "waiting" || item.questions.length !== 1) return null;
  const question = item.questions[0]!;
  return !question.multiSelect && question.options.length > 0 && question.options.length <= MAX_OPTIONS ? item : null;
}

/** One thing a Thread asks for. Short ones are answered here, the rest open where they were asked. */
export function TaskRequestRow({
  request,
  source,
  onOpenTarget,
}: {
  request: WorkTaskRequest;
  source: BosunDataSource;
  onOpenTarget: (target: WorkTaskTarget) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const item = answerable(source, request);
  const { target } = request;

  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : "没有发送成功，请重试。");
    } finally {
      setBusy(false);
    }
  };

  const question = item?.kind === "question" ? item.questions[0]! : null;
  // The whole command or question is shown before it can be answered.
  const full = item?.kind === "approval" ? item.command : question?.prompt;

  return (
    <div className="bosun-task-request-group">
      <button
        type="button"
        data-testid={`task-request:${request.id}`}
        className="bosun-task-request"
        onClick={() => onOpenTarget(target)}
      >
        <span className="badge badge--warning">{request.label}</span>
        <span className={`bosun-task-request__title${item ? " bosun-task-request__title--full" : " truncate"}`}>
          {full || request.title}
          {item?.kind === "approval" && item.cwd && <small title="工作目录">{item.cwd}</small>}
          {item?.kind === "approval" && item.reason && <small title="原因">{item.reason}</small>}
        </span>
        <ChevronRight size={14} strokeWidth={1.8} />
      </button>
      {item && target.type === "thread" && (
        <div className="bosun-task-request__answers">
          {item.kind === "approval" ? (
            <>
              <ActionButton
                type="button"
                className="btn btn--secondary btn--sm"
                data-testid={`task-request-decline:${request.id}`}
                disabled={busy}
                onClick={() => run(() => source.approve(target.threadId, item.id, "decline"))}
              >
                拒绝
              </ActionButton>
              <ActionButton
                type="button"
                className="btn btn--primary btn--sm"
                data-testid={`task-request-approve:${request.id}`}
                disabled={busy}
                onClick={() => run(() => source.approve(target.threadId, item.id, "approve_once"))}
              >
                批准一次
              </ActionButton>
            </>
          ) : (
            question!.options.map(option => (
              <ActionButton
                key={option.label}
                type="button"
                className="btn btn--secondary btn--sm"
                title={option.description}
                disabled={busy}
                onClick={() =>
                  run(() =>
                    source.answerQuestion(target.threadId, item.id, { [question!.id]: { selected: [option.label], other: null } }),
                  )
                }
              >
                <span className="truncate">{option.label}</span>
              </ActionButton>
            ))
          )}
        </div>
      )}
      {error && (
        <p className="bosun-task-request__error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
