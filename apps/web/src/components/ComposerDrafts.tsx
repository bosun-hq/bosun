import { useState } from "react";
import type { DraftQuote, StoredDraft, ThreadSnapshot } from "@bosun/client-core";
import { dropUnconfirmed, useUnconfirmed } from "../state/drafts.ts";
import { Icon } from "./Icon.tsx";
import { Button, CopyButton } from "./kit.tsx";
import "../styles/drafts.css";

/** The pieces of the conversation that go with the next message. */
export function QuoteChips({ quotes, desktop, onRemove }: {
  quotes: readonly DraftQuote[];
  desktop: boolean;
  onRemove: (id: string) => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  if (quotes.length === 0) return null;
  const open = quotes.find(q => q.id === openId);
  return (
    <>
      <div data-testid="composer-chips" className="bosun-composer-chips">
        {quotes.map(q => (
          <span key={q.id} data-testid={`quote:${q.id}`} className="bosun-chip">
            <button type="button" className="quote-chip__open" aria-expanded={q.id === openId}
              onClick={() => setOpenId(q.id === openId ? null : q.id)}>
              <span className="bosun-chip__path">{q.label}</span>
              {desktop && <span className="quote-chip__kind">快照</span>}
            </button>
            <button type="button" className="bosun-chip__remove" aria-label={`移除引用 ${q.label}`} onClick={() => onRemove(q.id)}>
              <Icon name="x" size={12} />
            </button>
          </span>
        ))}
      </div>
      {open && <div data-testid="quote-snapshot" className="quote-snapshot">{open.text}</div>}
    </>
  );
}

/** Whether the conversation shows the message, so it did arrive. Clocks of two devices can differ. */
const arrived = (copy: StoredDraft, snapshot: ThreadSnapshot): boolean => {
  const same = (text: string) => text.trim() === copy.text.trim();
  return snapshot.items.some(item => item.kind === "user" && item.ts >= copy.at - 120_000 && same(item.md))
    || snapshot.queued.some(message => same(message.text));
};

/** Messages that were on their way when the app closed. Nobody knows whether the agent got them. */
export function DraftRecovery({ snapshot }: { snapshot: ThreadSnapshot }) {
  const copies = useUnconfirmed(snapshot.summary.id).filter(copy => !arrived(copy, snapshot));
  const [deleting, setDeleting] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  if (copies.length === 0) return null;
  const drop = async (id: string) => {
    setFailed(null);
    setDeleting(id);
    try {
      await dropUnconfirmed(id);
    } catch {
      setFailed(id);
    } finally {
      setDeleting(null);
    }
  };
  return (
    <div data-testid="composer-draft-recovery" className="draft-recovery">
      <p>发送结果未知。再次发送前，请先核对对话。</p>
      <ul>
        {copies.map((copy, i) => (
          <li key={copy.id}>
            {copies.length > 1 && <span className="draft-recovery__text">{copy.text}</span>}
            {copy.files && (
              <span className="draft-recovery__chips">
                {copy.files.map((name, n) => <span key={n} className="msg-chip"><span className="truncate">附件 · {name} · 不可恢复</span></span>)}
              </span>
            )}
            {failed === copy.id && <span role="alert" className="draft-recovery__error">副本未删除，请重试。</span>}
            <span className="draft-recovery__actions">
              <CopyButton label={copies.length === 1 ? "复制原文" : `复制第 ${i + 1} 条原文`} text={copy.text} />
              <Button compact variant="tertiary" label="删除副本" busy={deleting === copy.id} disabled={deleting !== null}
                onClick={() => drop(copy.id)} />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What another device of the account has typed here and not sent. */
export function DraftElsewhere({ device, text, onTake, onDismiss }: { device: string; text: string; onTake?: (() => void) | undefined; onDismiss: () => void }) {
  return (
    <div data-testid="synced-draft" className="synced-draft">
      <span className="synced-draft__device">草稿 · {device}</span>
      <span className="synced-draft__text" title={text}>{text}</span>
      {onTake && <Button testId="synced-draft-take" compact variant="tertiary" label="放进输入框" onClick={onTake} />}
      <button type="button" className="bosun-chip__remove" aria-label={`不再显示 ${device} 的草稿`} onClick={onDismiss}><Icon name="x" size={12} /></button>
    </div>
  );
}
