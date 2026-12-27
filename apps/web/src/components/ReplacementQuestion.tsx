import React, { useState } from "react";
import type { BosunDataSource, ReplacementQuestion as Question } from "@bosun/client-core";
import { answerQuestion, useReplacementQuestions } from "../state/machine-replacements.ts";
import { Button, ErrorLine } from "./kit.tsx";

/** Asks whether an offline machine is an earlier enrollment of one that is online. */
function ReplacementCard({ source, question: { old, now }, onLater }: { source: BosunDataSource; question: Question; onLater?: () => void }) {
  const [busy, setBusy] = useState<"same" | "other">();
  const [failed, setFailed] = useState(false);
  const answer = async (same: boolean) => {
    setBusy(same ? "same" : "other");
    setFailed(false);
    try {
      await answerQuestion(source, old.id, now.id, same);
    } catch {
      setFailed(true);
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <div className="bosun-replacement" role="group" aria-label="确认重装后的机器" data-testid={`replacement-question:${old.id}`}>
      <p>
        <b>{old.name}</b> 离线了，<b>{now.name}</b> 在线。它们是重装前后的同一台机器吗？
        <small>确认后，旧注册会从所有设备的机器列表里收起。历史会话都会保留，也不会撤销它的权限。</small>
      </p>
      {failed && <ErrorLine>没有保存成功，请重试。</ErrorLine>}
      <div>
        <Button testId="replacement-same" label="这是重装后的同一台机器" busyLabel="正在保存…" variant="primary" compact busy={busy === "same"} disabled={busy !== undefined} onClick={() => void answer(true)} />
        <Button testId="replacement-other" label="是两台机器" busyLabel="正在保存…" compact busy={busy === "other"} disabled={busy !== undefined} onClick={() => void answer(false)} />
        {onLater && <Button testId="replacement-later" label="以后再说" variant="tertiary" compact onClick={onLater} />}
      </div>
    </div>
  );
}

/** The first open question. With `about`, only those about one machine, also when they were put off. */
export function ReplacementQuestion({ source, about }: { source: BosunDataSource; about?: string }) {
  const { all, asked, later } = useReplacementQuestions(source);
  const question = about === undefined ? asked[0] : all.find(({ old }) => old.id === about);
  if (!question) return null;
  return <ReplacementCard key={`${question.old.id}:${question.now.id}`} source={source} question={question} {...(about === undefined ? { onLater: () => later(question) } : {})} />;
}
