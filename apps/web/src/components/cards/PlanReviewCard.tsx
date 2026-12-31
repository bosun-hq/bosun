import React, { useRef, useState } from "react";
import { PERMISSION_MODE_META, type PermissionMode, type PlanReviewItem } from "@bosun/client-core";
import { keptValue, useKept } from "../../state/kept.ts";
import { MarkdownBody } from "../MarkdownBody.tsx";
import { Icon } from "../Icon.tsx";
import { Menu } from "../Menu.tsx";
import { ActionButton, Spinner } from "../kit.tsx";
import { Card, CardError, Choice, errorText, useSettled, type CardTone } from "./Card.tsx";

export type PlanDecision =
  | { start: true; mode: PermissionMode; steps?: string[]; decisions?: Record<string, string> }
  | { start: false; feedback: string };

const BADGES: Record<PlanReviewItem["state"], { text: string; tone: CardTone }> = {
  waiting: { text: "等你确认", tone: "info" },
  approved: { text: "已开始", tone: "success" },
  declined: { text: "已退回", tone: "muted" },
  cancelled: { text: "已取消", tone: "muted" },
};

const defaultMode = (item: PlanReviewItem): PermissionMode =>
  item.allowedModes.includes(item.currentMode) ? item.currentMode : item.allowedModes.at(-1) ?? "auto_edit";

export function PlanReviewCard({ item, highlighted, onReview }: {
  item: PlanReviewItem;
  highlighted?: boolean;
  onReview: (itemId: string, decision: PlanDecision) => Promise<void>;
}) {
  const { id } = item;
  const kept = `plan:${item.requestId ?? id}:`;
  const [feedback, setFeedback] = useKept(`${kept}feedback`, "");
  // Only what the person changed is kept here, so that a new copy of the item changes nothing they did.
  const [draft, setDraft] = useKept<string[] | undefined>(`${kept}steps`, undefined);
  const [editing, setEditing] = useKept(`${kept}editing`, false);
  const [chosen, setChosen] = useKept<Record<string, string>>(`${kept}chosen`, {});
  const [menu, setMenu] = useState(false);
  const [sending, setSending] = useKept<"start" | "revise" | undefined>(`${kept}sending`, undefined);
  const [error, setError] = useKept<string | undefined>(`${kept}error`, undefined);
  const modes = useRef<HTMLSpanElement>(null);
  const settled = useSettled(`${item.requestId ?? id}|${item.bindDigest ?? ""}`);

  const waiting = item.state === "waiting";
  const words = feedback.trim();
  const locked = !settled || sending !== undefined;
  const mode = defaultMode(item);
  const others = item.allowedModes.filter(one => one !== mode);
  const steps = (waiting && draft) || item.steps;
  const changed = draft?.map(step => step.trim()).filter(Boolean);
  const edited = changed !== undefined && changed.length > 0 && changed.join("\n") !== item.steps.join("\n");
  const markdown = edited ? undefined : item.markdown;
  const hasPlan = Boolean(markdown || steps.length > 0 || item.title.trim());
  const done = item.stepStates?.filter(state => state === "done").length ?? 0;

  const send = async (decision: PlanDecision) => {
    if (keptValue(`${kept}sending`)) return;
    setSending(decision.start ? "start" : "revise");
    setError(undefined);
    try {
      await onReview(id, decision);
      setEditing(false);
      setDraft(undefined);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSending(undefined);
    }
  };

  const start = (withMode: PermissionMode) => {
    const decisions = Object.fromEntries((item.decisions ?? []).map(fork => [fork.id, chosen[fork.id] ?? fork.chosen ?? fork.recommended ?? fork.options[0] ?? ""]));
    return send({
      start: true,
      mode: withMode,
      // The machine puts these in the place of the plan, so they are sent only when the person changed them.
      ...(edited ? { steps: changed } : {}),
      ...(item.decisions?.length ? { decisions } : {}),
    });
  };
  const revise = () => (words && !locked ? send({ start: false, feedback: words }) : undefined);
  const put = (index: number, step: string) => setDraft(steps.map((one, k) => (k === index ? step : one)));

  return (
    <Card
      id={id} testId={`plan-card:${id}`} label="计划确认" ring={waiting ? "info" : "neutral"} icon="list" highlighted={highlighted}
      origin={{ what: "计划", machine: item.machine, runtime: item.runtime }} badge={BADGES[item.state]}
    >
      <div className="ask-plan" data-testid={`plan-body:${id}`}>
        {editing && waiting ? (
          <div className="ask-options">
            {steps.map((step, index) => (
              <div key={index} className="ask__row">
                <span className="ask__small">{index + 1}</span>
                <label className="ask__field"><input data-testid={`plan-step-input:${index}`} aria-label={`第 ${index + 1} 步`} value={step} onChange={event => put(index, event.target.value)} /></label>
                {steps.length > 1 && <ActionButton className="bosun-icon-btn" aria-label={`删除第 ${index + 1} 步`} data-testid={`plan-step-remove:${index}`} onClick={() => setDraft(steps.filter((_, k) => k !== index))}><Icon name="x" size={14} /></ActionButton>}
              </div>
            ))}
            <div className="ask__row"><Choice testId={`plan-step-add:${id}`} label="添加一步" variant="tertiary" compact onClick={() => setDraft([...steps, ""])} /></div>
          </div>
        ) : markdown ? (
          <MarkdownBody markdown={markdown} streaming={false} size="card" />
        ) : (
          <>
            <p className="ask__title">{item.title}</p>
            <ol>
              {steps.map((step, index) => {
                const state = item.state === "approved" ? item.stepStates?.[index] : undefined;
                return (
                  <li key={index} data-state={state}>
                    {state === "done" ? <Icon name="check" size={14} /> : state === "running" ? <Spinner size={14} /> : <span>{index + 1}.</span>}
                    <span>{step}</span>
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </div>
      {item.state === "approved" && item.stepStates && item.stepStates.length > 0 && <p className="ask__small" data-testid={`plan-progress:${id}`}>进度 {done} / {item.stepStates.length}</p>}
      {item.decisions && item.decisions.length > 0 && (
        <div className="ask-options" data-testid={`plan-decisions:${id}`}>
          {item.decisions.map(fork => {
            const now = chosen[fork.id] ?? fork.chosen ?? fork.recommended ?? fork.options[0];
            return (
              <div key={fork.id} className="ask-options">
                <p className="ask-question__prompt">{/^d\d+$/i.test(fork.id) && <span className="qa__label">决策 {fork.id.toLowerCase()}：</span>}{fork.question}</p>
                {waiting ? (
                  <div className="ask-choices">
                    {fork.options.map(option => (
                      <button key={option} type="button" aria-pressed={option === now} disabled={sending !== undefined} data-testid={`plan-decision:${fork.id}:${option}`} onClick={() => setChosen({ ...chosen, [fork.id]: option })}>
                        {option}{option === fork.recommended && !option.includes("推荐") ? "（推荐）" : ""}
                      </button>
                    ))}
                  </div>
                ) : <p className="ask-answer"><Icon name="check" size={14} />{now}</p>}
              </div>
            );
          })}
        </div>
      )}
      {waiting ? (
        <>
          <form className="ask__row" onSubmit={event => { event.preventDefault(); void revise(); }}>
            <label className="ask__field">
              <input data-testid={`plan-feedback:${id}`} aria-label="修改意见" placeholder="要改哪里？写了就是「继续修改」" value={feedback} disabled={sending !== undefined} onChange={event => setFeedback(event.target.value)} />
            </label>
          </form>
          <div className="ask__row">
            <Choice testId={`plan-approve:${id}`} label="开始执行" variant="primary" busy={sending === "start"} disabled={locked || words !== "" || !hasPlan} onClick={() => start(mode)} />
            {others.length > 0 && (
              <span ref={modes}>
                <Choice testId={`plan-mode-toggle:${id}`} label={`以「${PERMISSION_MODE_META[mode].label}」模式开始`} variant="tertiary" trailing="chevron-down" disabled={locked || words !== "" || !hasPlan} onClick={() => setMenu(!menu)} />
              </span>
            )}
            {item.steps.length > 0 && (
              <Choice testId={`plan-edit-toggle:${id}`} label={editing ? "完成编辑" : "编辑步骤"} variant="tertiary" disabled={sending !== undefined} onClick={() => setEditing(!editing)} />
            )}
            <span className="ask__space" />
            <Choice testId={`plan-revise:${id}`} label="继续修改" busy={sending === "revise"} disabled={locked || words === ""} onClick={revise} />
          </div>
          {error && <CardError testId={`plan-error:${id}`}>{error}</CardError>}
          {menu && (
            <Menu
              label="用哪种模式开始" testId={`plan-mode-choices:${id}`} width={260} align="start" anchor={modes} onClose={() => setMenu(false)}
              items={others.map(one => ({ id: `plan-mode:${one}`, label: `以「${PERMISSION_MODE_META[one].label}」模式开始`, note: PERMISSION_MODE_META[one].description, onSelect: () => void start(one) }))}
            />
          )}
        </>
      ) : (
        <>
          {(item.resolution || item.state === "cancelled") && <p className="ask__small" data-testid={`plan-resolution:${id}`}>{item.resolution ?? "这份计划已不能确认。"}</p>}
          {item.feedback && !item.resolution?.includes(item.feedback) && <p>你的修改意见：{item.feedback}</p>}
        </>
      )}
    </Card>
  );
}
