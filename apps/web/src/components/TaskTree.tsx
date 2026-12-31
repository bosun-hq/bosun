import { stripMarkdown, type ArtifactItem, type BosunDataSource, type ThreadId, type WorkTaskPullRequest } from "@bosun/client-core";
import { PullRequestLink } from "./TaskRow.tsx";
import { ARTIFACT_KIND_LABEL } from "./TimelineCards.tsx";
import "../styles/task-tree.css";

const FILES_SHOWN = 4;

/** The files that a session made and still has, the newest first. */
export const outputsOf = (source: BosunDataSource, threadId: ThreadId | undefined): ArtifactItem[] =>
  (threadId ? source.thread(threadId)?.items ?? [] : []).filter((item): item is ArtifactItem => item.kind === "artifact" && item.state === "active").reverse();

function OutputFile({ item, onOpen }: { item: ArtifactItem; onOpen?: (() => void) | undefined }) {
  const face = (
    <>
      <b>{item.title}</b>
      <small aria-hidden="true" data-text={item.previewText ? "" : undefined}>{item.previewText ? stripMarkdown(item.previewText.slice(0, 200)) : ARTIFACT_KIND_LABEL[item.artifactKind]}</small>
    </>
  );
  return onOpen
    ? <button type="button" className="task-file" title={item.title} aria-label={`打开产物 ${item.title}`} data-testid={`task-file:${item.id}`} onClick={onOpen}>{face}</button>
    : <span className="task-file" title={item.title} data-testid={`task-file:${item.id}`}>{face}</span>;
}

/** The pull requests and the files of a task, under its row. */
export function TaskTree({ pullRequests, files = [], threadId, inThread, onOpenFile }: {
  pullRequests: readonly WorkTaskPullRequest[];
  files?: readonly ArtifactItem[];
  threadId?: ThreadId | undefined;
  inThread?: ThreadId | undefined;
  onOpenFile?: ((id: string) => void) | undefined;
}) {
  if (pullRequests.length + files.length === 0) return null;
  return (
    <ul className="task-tree" aria-label="PR 和产物">
      {pullRequests.length > 0 && <li>{pullRequests.map(pr => <PullRequestLink key={pr.url} pr={pr} threadId={threadId} inThread={inThread} />)}</li>}
      {files.length > 0 && (
        <li>
          {files.slice(0, FILES_SHOWN).map(item => <OutputFile key={item.id} item={item} onOpen={onOpenFile && (() => onOpenFile(item.id))} />)}
          {files.length > FILES_SHOWN && <span className="task-tree__more">还有 {files.length - FILES_SHOWN} 个</span>}
        </li>
      )}
    </ul>
  );
}
