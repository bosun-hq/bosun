import React, { useEffect, useRef, useState } from "react";
import { secretDeleteTime, secretEndsAt, secretEndText, secretLifetime, type SecretDelivery, type SecretItem } from "@bosun/client-core";
import { parseWebUrl } from "../../markdown/web-url.ts";
import { Icon } from "../Icon.tsx";
import { Card, CardError, Choice, errorText, Indicator, useSettled, type CardTone } from "./Card.tsx";

const BADGES: Record<SecretItem["state"], { text: string; tone: CardTone }> = {
  waiting: { text: "等你填写", tone: "info" },
  saved: { text: "已保存", tone: "success" },
  declined: { text: "已拒绝", tone: "neutral" },
  expired: { text: "已过期", tone: "muted" },
  cancelled: { text: "已取消", tone: "muted" },
  deleted: { text: "已删除", tone: "muted" },
};

const loginOf = (item: SecretItem) => item.login?.runtime ?? item.runtime;

const optionText = (item: SecretItem, delivery: SecretDelivery) =>
  delivery === "use" ? `由 bosund 代为调用 ${item.consumer?.host ?? ""}（推荐）`
  : delivery === "runtime_login" ? `交给 ${loginOf(item)} 保存，之后由 ${loginOf(item)} 管理`
  : "存成本机文件";

/** What happens to the value, said before it is sent. */
function deliveryText(item: SecretItem, delivery: SecretDelivery | undefined): string {
  const keep = secretLifetime(item);
  const login = loginOf(item);
  switch (delivery) {
    case "use": return `只加密发给 ${item.machine}，值只在 bosund 内存里，由它代为调用 ${item.consumer?.host ?? ""}，${keep}。智能体拿不到这个值，也不会进入对话记录。`;
    case "runtime_login": return `只加密发给 ${item.machine}，交给 ${login} 登录后由 ${login} 自己保存。之后 Bosun 无法让它过期或删除，需在 ${login} 中退出登录才能清除；${login} 的凭据文件通常同一用户运行的工具都能读到。`;
    case "file": return `只加密发给 ${item.machine}，存成本机私密文件，${keep}。不进入对话记录，也不会发给模型；同一用户运行的工具都能读到这个文件。`;
    default: return "请选择一种交付方式，选好才能保存。";
  }
}

const savedText = (item: SecretItem) =>
  item.deliveredMode === "runtime_login" ? `已交给 ${loginOf(item)} 保存，需在 ${loginOf(item)} 中退出登录才能清除`
  : item.deliveredMode === "file" ? "文件 · 0600 · 同一用户的工具可读"
  : item.deliveredMode === "use" ? `代为调用 · ${item.consumer?.host ?? ""}` : undefined;

export interface SecretCardProps {
  item: SecretItem;
  highlighted?: boolean;
  onProvide: (itemId: string, value: string, delivery: SecretDelivery) => Promise<void>;
  onDecline: (itemId: string) => Promise<void>;
  /** Has the machine delete the value before its time. */
  onDelete?: ((itemId: string) => Promise<void>) | undefined;
}

/** setTimeout takes no longer wait than this. */
const MAX_WAIT_MS = 2_147_483_647;

/** Whether the time of the request, or of the value that was given, is over. The machine's own record can come later. */
function useEnded(at: number | undefined): boolean {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const left = at === undefined ? 0 : at - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(left, MAX_WAIT_MS));
    return () => clearTimeout(timer);
  }, [at, now]);
  return at !== undefined && at <= Math.max(now, Date.now());
}

export function SecretCard({ item, highlighted, onDelete, ...actions }: SecretCardProps) {
  const state = useEnded(secretEndsAt(item)) ? "expired" : item.state;
  return (
    <Card
      id={item.id} testId={`secret-card:${item.id}`} label={`需要密钥：${BADGES[state].text}`} ring={state === "waiting" ? "info" : "neutral"} icon="key" highlighted={highlighted}
      origin={{ what: "需要密钥", machine: item.machine, runtime: item.runtime }} badge={BADGES[state]}
    >
      <p className="ask__title">{item.label}</p>
      {state === "waiting" ? (
        <>
          {item.reason && <p>{item.reason}</p>}
          <WaitingSecret key={item.requestId ?? item.id} item={item} {...actions} />
        </>
      ) : state === "saved" ? (
        <>
          <p className="ask-secret__saved"><Icon name="check" size={14} />{item.resolution ?? "密钥已加密送达。"}</p>
          <SavedSecret item={item} onDelete={onDelete} />
        </>
      ) : (
        <p>
          {state === "declined" ? `你拒绝了，${item.runtime} 收到「用户拒绝提供」，会换一种方式继续或停下来问你。`
            : state === "deleted" ? item.resolution ?? "已删除" : secretEndText(item, state)}
        </p>
      )}
    </Card>
  );
}

/** Where the value is now, until when, and the way to have it deleted. */
function SavedSecret({ item, onDelete }: Pick<SecretCardProps, "item" | "onDelete">) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string>();
  const settled = useSettled(`${item.id}|saved`);
  const place = savedText(item);
  const until = secretDeleteTime(item);
  const remove = async () => {
    setDeleting(true);
    setError(undefined);
    try {
      await onDelete!(item.id);
    } catch (reason) {
      setError(errorText(reason));
    }
    setDeleting(false);
  };
  return (
    <>
      <div className="ask__row">
        {place && <span className="ask-secret__chip">{place}</span>}
        {until && <span className="ask__small" data-testid={`secret-until:${item.id}`}>{until}</span>}
        <span className="ask__space" />
        {/* A runtime that keeps the value is where the person signs out of it. */}
        {onDelete && item.deliveredMode && item.deliveredMode !== "runtime_login" && (
          <Choice testId={`secret-delete:${item.id}`} label="立即删除" variant="tertiary" compact busy={deleting} disabled={!settled} onClick={remove} />
        )}
      </div>
      {error && <CardError testId={`secret-delete-error:${item.id}`}>{error}</CardError>}
    </>
  );
}

function WaitingSecret({ item, onProvide, onDecline }: Omit<SecretCardProps, "highlighted" | "onDelete">) {
  const { id } = item;
  // The value is kept only here, and leaves with the card.
  const [value, setValue] = useState("");
  const [shown, setShown] = useState(false);
  // The other ways let programs on that machine read the value, so the person chooses them.
  const [delivery, setDelivery] = useState<SecretDelivery | undefined>(item.consumer ? "use" : undefined);
  const [sending, setSending] = useState<"save" | "decline">();
  const inFlight = useRef(false);
  const [error, setError] = useState<string>();
  const settled = useSettled(id);

  const send = async (what: "save" | "decline", run: () => Promise<void>) => {
    if (inFlight.current || !settled) return;
    inFlight.current = true;
    setSending(what);
    setError(undefined);
    try {
      await run();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      inFlight.current = false;
      setSending(undefined);
      setValue("");
      setShown(false);
    }
  };
  const save = () => (value.trim() && delivery ? send("save", () => onProvide(id, value, delivery)) : undefined);

  const web = item.url ? parseWebUrl(item.url) : undefined;
  const offered: SecretDelivery[] = [...(item.consumer ? ["use" as const] : []), ...(item.login ? ["runtime_login" as const] : []), "file"];
  return (
    <>
      {web && (web.ok
        ? <a className="kit-btn kit-btn--secondary kit-btn--compact ask-secret__open" data-testid={`secret-url:${id}`} href={web.href} target="_blank" rel="noopener noreferrer"><Icon name="external" size={14} />打开 {web.host}</a>
        : <p className="ask__small" data-testid={`secret-url:${id}`}>地址无法确认，不提供链接</p>)}
      <form className="ask__row" onSubmit={event => { event.preventDefault(); void save(); }}>
        <div className="ask__field" data-filled={value ? true : undefined}>
          <input
            data-testid={`secret-input:${id}`} aria-label={item.label} type={shown ? "text" : "password"} placeholder="sk-…" data-mono
            autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} disabled={sending !== undefined}
            value={value} onChange={event => setValue(event.target.value)}
          />
          <button type="button" data-testid={`secret-eye:${id}`} aria-label={shown ? "隐藏" : "显示"} onClick={() => setShown(!shown)}><Icon name={shown ? "eye-off" : "eye"} size={16} /></button>
        </div>
        <Choice testId={`secret-submit:${id}`} label="安全保存" variant="primary" submit busy={sending === "save"} disabled={!settled || sending !== undefined || !value.trim() || !delivery} />
        <Choice testId={`secret-decline:${id}`} label="拒绝" variant="tertiary" busy={sending === "decline"} disabled={!settled || sending !== undefined} onClick={() => send("decline", () => onDecline(id))} />
      </form>
      {error && <CardError testId={`secret-error:${id}`}>{error}</CardError>}
      <div className="ask-options" role="radiogroup" aria-label="交付方式">
        {offered.map(one => (
          <button key={one} type="button" role="radio" aria-checked={one === delivery} className="ask-delivery" data-testid={`secret-delivery:${one}`} disabled={sending !== undefined} onClick={() => setDelivery(one)}>
            <Indicator checked={one === delivery} />{optionText(item, one)}
          </button>
        ))}
      </div>
      <p className="ask-secret__note" data-weak={delivery !== "use" || undefined}><Icon name="shield" size={14} />{deliveryText(item, delivery)}</p>
    </>
  );
}
