import { MATTER_FACE, matterTitle, type Matter } from "../state/matters.ts";
import { Icon } from "./Icon.tsx";
import "../styles/plan-panel.css";

/** Everything in the thread that waits for the person, in the line under its header: how many, and the first of them. It stays in view and goes when nothing waits. */
export function NeedsYouBar({ matters, onOpen }: { matters: readonly Matter[]; onOpen: (itemId: string) => void }) {
  const [first] = matters;
  if (!first) return null;
  return (
    <div className="needs-you" role="region" aria-label="需要你处理的事项" data-testid="needs-you">
      <button type="button" className="needs-you__open" data-testid={`needs-you:${first.id}`} title={matterTitle(first)} aria-label={`需要你处理 ${matters.length} 项，第一项是${MATTER_FACE[first.kind].label}：${matterTitle(first)}`} onClick={() => onOpen(first.id)}>
        <span className="needs-you__count" role="status" data-testid="needs-you-count">需要你 · {matters.length}</span>
        <span className="truncate">{matterTitle(first)}</span>
        <Icon name="chevron-right" size={14} />
      </button>
    </div>
  );
}
