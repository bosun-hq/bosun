import React, { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { ActionButton } from "../kit.tsx";
import { Icon } from "../Icon.tsx";
import { RuntimeLogo } from "../RuntimeLogo.tsx";
import "../../styles/cards.css";

export type CardTone = "warning" | "info" | "success" | "danger" | "neutral" | "muted";

/** Where a request comes from: "提问 · Mac mini · Claude Code". */
export interface CardOrigin {
  what: string;
  machine?: string | undefined;
  runtime?: string | undefined;
}

/** Set where a request stands inside another card, which has the frame and says who asks. */
export const InsideCard = createContext(false);

/** Where a request stands. In the panel it is not the item's place in the conversation, and there it opens nothing. `aside` stands beside the buttons of a question. */
export const MatterPlace = createContext<{ panel?: boolean; aside?: ReactNode; open?: ((itemId: string) => void) | undefined }>({});

/** Makes an element the place of an item, so that a link can jump there. */
export function useItemPlace(id: string | undefined): { id?: string } {
  const { panel } = useContext(MatterPlace);
  return id && !panel ? { id: `timeline-item-${id}` } : {};
}

export function OpenInPanel({ id }: { id: string }) {
  const { panel, open } = useContext(MatterPlace);
  if (panel || !open) return null;
  return (
    <button type="button" className="ask__panel" aria-label="在计划面板中查看" title="在计划面板中查看" data-testid={`open-in-panel:${id}`} onClick={() => open(id)}>
      <Icon name="external" size={14} />
    </button>
  );
}

/** A card in the conversation that asks the person for something. Its border has a color while it waits. */
export function Card({ id, testId, ring, icon, origin, badge, highlighted, label, children }: {
  /** The item, so that a link can jump to the card. Without it the card is not the item's place in the conversation. */
  id?: string | undefined;
  testId: string;
  ring: CardTone;
  icon: string;
  origin: CardOrigin;
  badge: { text: string; tone: CardTone };
  highlighted?: boolean | undefined;
  label: string;
  children: ReactNode;
}) {
  const inside = useContext(InsideCard);
  const place = useItemPlace(id);
  if (inside) return <div className="ask__inside" role="group" data-testid={testId} aria-label={label}>{children}</div>;
  const from = [origin.what, origin.machine].filter(Boolean).join(" · ");
  return (
    <section {...place} className="ask" data-testid={testId} data-ring={ring} data-highlight={highlighted || undefined} aria-label={label}>
      <header className="ask__head" data-testid={testId.replace(":", "-head:")}>
        <span className="ask__icon" aria-hidden="true"><Icon name={icon} size={14} /></span>
        <span className="ask__origin">
          <span className="truncate">{from}</span>
          {origin.runtime && <><span aria-hidden="true">·</span><RuntimeLogo runtime={origin.runtime} size={14} /><span className="truncate">{origin.runtime}</span></>}
        </span>
        <span className="ask__badge" data-tone={badge.tone}>{badge.text}</span>
        {id && <OpenInPanel id={id} />}
      </header>
      <div className="ask__body">{children}</div>
    </section>
  );
}

/** How long a request is on screen before a press answers it. Tests set it to 0. */
export const pressGuard = { ms: 500 };

/** Whether what `key` names has been on screen long enough to have been read, so that a press meant for what was there before answers nothing. */
export function useSettled(key: string): boolean {
  const [settled, setSettled] = useState<string>();
  useEffect(() => {
    const timer = setTimeout(() => setSettled(key), pressGuard.ms);
    return () => clearTimeout(timer);
  }, [key]);
  return pressGuard.ms === 0 || settled === key;
}

/** A button of a card. The one that was pressed keeps its color and turns, and the others go pale. */
export function Choice({ label, variant = "secondary", compact, hint, trailing, testId, busy, decides, disabled, submit, onClick, title }: {
  label: string;
  variant?: "primary" | "secondary" | "tertiary";
  compact?: boolean;
  /** Its key, shown while the keyboard is on the buttons. */
  hint?: string;
  trailing?: string;
  testId?: string;
  busy?: boolean;
  /** It answers the request, so the card's keys work while it has the focus. */
  decides?: boolean;
  disabled?: boolean;
  submit?: boolean;
  onClick?: () => unknown;
  title?: string | undefined;
}) {
  return (
    <ActionButton
      type={submit ? "submit" : "button"} title={title} data-decides={decides || undefined} className={`kit-btn kit-btn--${variant}${compact ? " kit-btn--compact" : ""}`}
      {...(testId ? { "data-testid": testId } : {})} {...(busy ? { busy } : {})} {...(disabled !== undefined ? { disabled } : {})} {...(onClick ? { onClick } : {})}
    >
      <span>{label}</span>
      {hint && <span className="ask__hint" aria-hidden="true">{hint}</span>}
      {trailing && <Icon name={trailing} size={14} />}
    </ActionButton>
  );
}

export const Kbd = ({ children }: { children: ReactNode }) => <kbd className="ask__kbd">{children}</kbd>;

export function Indicator({ checked, multi = false }: { checked: boolean; multi?: boolean }) {
  return <span className="ask__mark" data-on={checked || undefined} data-multi={multi || undefined} aria-hidden="true">{checked && <Icon name="check" size={12} />}</span>;
}

/** Why the machine did not take an answer. */
export const CardError = ({ testId, children }: { testId: string; children: ReactNode }) =>
  <p className="ask__error" role="alert" data-testid={testId}>{children}</p>;

export const errorText = (error: unknown) => (error instanceof Error && error.message ? error.message : "没能发送，请重试。");
