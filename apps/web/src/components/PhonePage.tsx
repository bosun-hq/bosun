import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { BosunDataSource, ThreadId, ThreadSnapshot } from "@bosun/client-core";
import { tabKey, type PanelTab } from "../state/right-panel.ts";
import { Icon } from "./Icon.tsx";
import { PANEL_VIEWS } from "./panel-views.tsx";
import { PrPage } from "./pr-panel/PrPage.tsx";
import { useModalFocus } from "./useModalFocus.ts";
import "../styles/phone-page.css";

/** What a phone shows over the whole window, and the right panel shows beside the thread. */
export type PhoneTab = Extract<PanelTab, { kind: "plan" | "files" | "diff" | "pr" | "issue" }>;

const TITLE = { plan: "计划", files: "文件", diff: "改动" };

/** A page over the whole window of a phone. */
export function PhonePage({ title, testId, onClose, children }: { title: string; testId: string; onClose: () => void; children: ReactNode }) {
  const page = useRef<HTMLDivElement>(null);
  useModalFocus(page);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      close.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return createPortal(
    <div ref={page} className="phone-page" role="dialog" aria-modal="true" aria-label={title} data-testid={testId} tabIndex={-1}>
      <div className="phone-page__bar">
        <button type="button" className="phone-page__back" aria-label="返回" onClick={onClose}><Icon name="chevron-left" size={20} /></button>
        <strong>{title}</strong>
      </div>
      {children}
    </div>,
    document.body,
  );
}

/** Shows one of those as a page. It shows nothing once the thread is gone. */
export function PhoneTabPage({ source, tab, onClose }: { source: BosunDataSource; tab: PhoneTab; onClose: () => void }) {
  const snapshot: ThreadSnapshot | null | undefined = source.thread(tab.threadId as ThreadId);
  if (!snapshot) return null;
  if (tab.kind === "pr" || tab.kind === "issue") return <PrPage source={source} snapshot={snapshot} target={{ kind: tab.kind, repo: tab.repo, number: tab.number }} onClose={onClose} />;
  const { View } = PANEL_VIEWS.find(({ kind }) => kind === tab.kind)!;
  return (
    <PhonePage title={TITLE[tab.kind]} testId={`phone-page:${tab.kind}`} onClose={onClose}>
      <View key={tabKey(tab)} source={source} snapshot={snapshot} subtasks={source.subtasks().filter(task => task.parentThreadId === tab.threadId)} openTabs={[]} tab={tab} onClose={onClose} />
    </PhonePage>
  );
}
