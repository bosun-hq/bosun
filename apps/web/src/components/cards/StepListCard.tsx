import React from "react";
import type { StepListItem } from "@bosun/client-core";
import { Icon } from "../Icon.tsx";
import { Spinner } from "../kit.tsx";
import { MarkdownBody } from "../MarkdownBody.tsx";
import { Card } from "./Card.tsx";

/** What the agent means to do in this turn, and how far it is. */
export function StepListCard({ item, highlighted }: { item: StepListItem; highlighted?: boolean }) {
  const { steps, active } = item;
  const done = steps.filter(step => step.state === "done").length;
  return (
    <Card
      id={item.id} testId={`step-list:${item.id}`} label="任务清单" ring="neutral" icon="list" highlighted={highlighted}
      origin={{ what: steps.length ? "任务清单" : "计划" }}
      badge={{ text: steps.length ? `${done} / ${steps.length}` : "", tone: steps.length && done === steps.length ? "success" : "muted" }}
    >
      <div className="ask-plan">
        {item.md && <MarkdownBody markdown={item.md} streaming={false} size="card" />}
        {steps.length > 0 && (
          <ol>
            {steps.map((step, index) => (
              <li key={index} data-state={step.state}>
                {step.state === "done" ? <Icon name="check" size={14} /> : step.state === "running" && active ? <Spinner size={14} /> : <span>{index + 1}.</span>}
                <span>{step.text}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </Card>
  );
}
