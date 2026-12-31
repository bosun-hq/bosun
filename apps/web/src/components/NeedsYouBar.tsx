import { MATTER_FACE, matterTitle, type Matter } from "../state/matters.ts";
import { Icon } from "./Icon.tsx";
import "../styles/plan-panel.css";

/** Everything in the thread that waits for the person, under its header. It stays in view and goes when nothing waits. */
export function NeedsYouBar({ matters, onOpen }: { matters: readonly Matter[]; onOpen: (itemId: string) => void }) {
  const [first] = matters;
  if (!first) return null;
  return (
    <div className="needs-you" role="region" aria-label="需要你处理的事项" data-testid="needs-you">
      <button type="button" className="needs-you__count" data-testid="needs-you-count" onClick={() => onOpen(first.id)}>
        <span className="needs-you__dot" aria-hidden="true" />
        <span role="status">需要你 · {matters.length}</span>
      </button>
      <div className="needs-you__list">
        {matters.map(item => (
          <button key={item.id} type="button" className="needs-you__item" data-testid={`needs-you:${item.id}`} title={matterTitle(item)} aria-label={`${MATTER_FACE[item.kind].label}：${matterTitle(item)}`} onClick={() => onOpen(item.id)}>
            <Icon name={MATTER_FACE[item.kind].icon} size={14} />
            <span className="truncate">{matterTitle(item)}</span>
            <Icon name="chevron-right" size={12} />
          </button>
        ))}
      </div>
    </div>
  );
}
