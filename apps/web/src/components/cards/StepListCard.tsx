import React from "react";
import type { StepListItem } from "@bosun/client-core";
import { MarkdownBody } from "../MarkdownBody.tsx";
import { OpenInPanel, useItemPlace } from "./Card.tsx";
import { Steps } from "./Steps.tsx";

/** What the agent means to do in this turn, and how far it is. */
export function StepListCard({ item, highlighted }: { item: StepListItem; highlighted?: boolean }) {
  const { id, md, steps, active } = item;
  const place = useItemPlace(id);
  const done = steps.filter(step => step.state === "done").length;
  return (
    <section {...place} className="ask steps-card" data-testid={`step-list:${id}`} data-highlight={highlighted || undefined} aria-label={steps.length ? `任务清单，已完成 ${done} / ${steps.length}` : "计划"}>
      {md && <MarkdownBody markdown={md} streaming={false} size="card" />}
      {steps.length > 0 && <Steps steps={steps} active={active === true} />}
      <OpenInPanel id={id} />
    </section>
  );
}
