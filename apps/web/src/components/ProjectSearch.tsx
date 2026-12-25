import React, { useMemo, useState } from "react";
import { Search } from "lucide-react";
import {
  formatRelativeTime,
  incompleteThreads,
  queryWords,
  searchProject,
  type BosunDataSource,
  type ProjectSearchHit,
  type ThreadId,
} from "@bosun/client-core";
import { EmptyState } from "./Primitives.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";

const PAGE = 30;

const LABEL: Readonly<Record<ProjectSearchHit["kind"], string>> = {
  title: "线程",
  result: "结论",
  message: "消息",
  decision: "决定",
};

/** The text with the words that were searched for set apart. */
function Marked({ text, words }: { text: string; words: readonly string[] }) {
  if (words.length === 0) return <>{text}</>;
  const pattern = words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const parts = text.split(new RegExp(`(${pattern})`, "gi"));
  return <>{parts.map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : part))}</>;
}

/** What a project's threads contain for a query. `source` shows only that project. */
export function ProjectSearch({
  source,
  query,
  only = null,
  listed,
  onOpenThread,
  onOpenContext,
}: {
  source: BosunDataSource;
  query: string;
  /** Leaves out what other threads contain. */
  only?: ReadonlySet<ThreadId> | null;
  /** Threads that are on the page already, so a match in the title adds nothing. */
  listed: ReadonlySet<ThreadId>;
  onOpenThread: (threadId: ThreadId, itemId?: string) => void;
  /** For a decision that the user wrote, which belongs to no thread. */
  onOpenContext: () => void;
}) {
  const [limit, setLimit] = useState(PAGE);
  const words = queryWords(query);
  const threads = source.threads();
  // A thread that is running changes several times a second. This tells when a search can find something else.
  const version = threads.map(t => `${t.id}:${t.updatedAt}:${t.messageCount}:${t.title}`).join("|");
  const found = useMemo(() => searchProject(source, query), [query, version]);
  const hits = found.filter(hit =>
    (!only || (hit.thread && only.has(hit.thread.id))) && !(hit.kind === "title" && listed.has(hit.thread!.id)));
  const incomplete = incompleteThreads(source).length;
  const shown = hits.slice(0, limit);
  const nothing = hits.length === 0 && listed.size === 0;
  if (hits.length === 0 && !nothing && incomplete === 0) return null;

  return (
    <div className="bosun-task-group" data-testid="project-search-results">
      <div className="bosun-task-board__lead bosun-project-search__note" role="status">
        <span className="tabular">{hits.length > 0 ? `消息、结论和决定里有 ${hits.length} 条结果` : nothing ? "没有找到" : ""}</span>
        {incomplete > 0 && (
          <span data-testid="project-search-incomplete">{incomplete} 个线程的消息没有同步完整，可能缺少结果。</span>
        )}
      </div>
      {nothing ? (
        <EmptyState compact icon={<Search size={24} strokeWidth={1.8} />} message="标题、消息、结论和决定里都没有这些字。" />
      ) : hits.length > 0 && (
        <div className="bosun-task-group__card">
          {shown.map(hit => (
            <div key={hit.id} className="bosun-task-row">
              <button
                type="button"
                className="bosun-task-row__link"
                data-testid={`project-search-hit:${hit.id}`}
                onClick={() => (hit.threadId ? onOpenThread(hit.threadId, hit.itemId) : onOpenContext())}
              >
                <span className="bosun-task-row__top">
                  <span className="truncate bosun-task-row__title">
                    {hit.thread ? <Marked text={hit.thread.title} words={hit.kind === "title" ? words : []} /> : "项目上下文"}
                  </span>
                </span>
                {hit.snippet && (
                  <span className="bosun-task-row__latest bosun-project-search__snippet">
                    <Marked text={hit.snippet} words={words} />
                  </span>
                )}
                <span className="bosun-task-row__meta-line">
                  {hit.thread && <RuntimeLogo runtime={hit.thread.location.runtime} size={13} />}
                  <span className="truncate bosun-task-row__meta">
                    {[
                      hit.from === "user" ? "你的消息" : hit.from === "agent" ? "Agent 的消息" : LABEL[hit.kind],
                      hit.thread?.location.machineName,
                    ].filter(Boolean).join(" · ")}
                  </span>
                  <span className="tabular bosun-task-row__when">{formatRelativeTime(hit.ts)}</span>
                </span>
              </button>
            </div>
          ))}
        </div>
      )}
      {shown.length < hits.length && (
        <button type="button" className="btn btn--ghost btn--sm" data-testid="project-search-more" onClick={() => setLimit(n => n + PAGE)}>
          显示更多（还有 {hits.length - shown.length} 条）
        </button>
      )}
    </div>
  );
}
