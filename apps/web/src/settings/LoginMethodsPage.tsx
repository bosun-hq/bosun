import React, { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  back, classifyLoginMethodsError, confirmBlocked, confirmed, confirmFailed, confirming, editAddress, editCode, emailChangeDirty,
  emailChangeStart, isDefinite, isEmailAddress, loginMethodsErrorText, maskEmail, methodMeta, passkeyName, removableMethods, removalDecision,
  resendSeconds, resent, sendBlocked, sendFailed, sending, sent, SOCIAL_NAMES,
  type EmailChange, type LoginMethod, type LoginMethodsList, type LoginMethodsPort, type SocialProvider,
} from "@bosun/client-core";
import { ActionButton, Bullets, Button, CodeBoxes, ErrorLine, Field, Modal, MoreMenu, Spinner } from "../components/kit.tsx";
import { Icon } from "../components/Icon.tsx";
import { Section } from "./parts.tsx";
import "../styles/settings.css";

// The page lists what the account service says and changes the list only after the service confirmed a change.

type Dialog =
  | { kind: "email" }
  /** `then`: what the person asked for, which goes on once they proved who they are. */
  | { kind: "verify"; then?: (() => void) | undefined }
  | { kind: "delete"; id: string; name: string }
  | { kind: "unlink"; method: Social }
  | { kind: "blocked"; what: "passkey" | SocialProvider; name: string };

type Phase = "loading" | "ready" | "failed" | "unsupported" | "forbidden" | "verify";
type Social = Extract<LoginMethod, { kind: SocialProvider }>;

const PROVIDERS = ["github", "google"] as const;
/** How long a link that was opened in the browser is looked for in the list. */
const LINK_WAIT_MS = 5 * 60_000;

export function LoginMethodsPage({ port, heading = true }: { port: LoginMethodsPort; /** The phone draws the title in its bar. */ heading?: boolean }) {
  const [list, setList] = useState<LoginMethodsList | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [stale, setStale] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState<SocialProvider | null>(null);
  const [waiting, setWaiting] = useState<SocialProvider | null>(null);
  /** The page of a link that the browser did not let open without a click. */
  const [blocked, setBlocked] = useState<{ provider: SocialProvider; url: string } | null>(null);
  const [notice, setNotice] = useState<{ provider: SocialProvider; text: string } | null>(null);
  const alive = useRef(new AbortController());
  const latest = useRef<LoginMethodsList | null>(null);
  const generation = useRef(0);
  latest.current = list;

  /** The service wants a fresh verification before it says or changes anything. */
  const reverify = useCallback((then?: () => void) => {
    generation.current++;
    if (!latest.current) setPhase("verify");
    setDialog({ kind: "verify", then });
  }, []);

  /** Resolves to the list, or to nothing when it could not be read. What was read before stays on the page. */
  const refresh = useCallback(async (): Promise<LoginMethodsList | undefined> => {
    const mine = ++generation.current;
    const signal = alive.current.signal;
    try {
      const next = await port.list(signal);
      if (signal.aborted || mine !== generation.current) return undefined;
      setList(next);
      setPhase("ready");
      setStale(false);
      setNotice(null);
      return next;
    } catch (failure) {
      if (signal.aborted || mine !== generation.current) return undefined;
      const kind = classifyLoginMethodsError(failure);
      if (kind === "unsupported") { setList(null); setPhase("unsupported"); }
      else if (kind === "reauth_required") { setList(null); setPhase("verify"); setDialog({ kind: "verify" }); }
      else if (latest.current) setStale(true);
      else setPhase(kind === "forbidden" ? "forbidden" : "failed");
      return undefined;
    }
  }, [port]);

  useEffect(() => {
    // Leaving the page cancels what is in flight and ends the short session of these requests.
    alive.current = new AbortController();
    void refresh();
    return () => { alive.current.abort(); port.close?.(); };
  }, [port, refresh]);

  // A link is finished in the browser: look again when the person comes back, and now and then meanwhile.
  const linked = !!waiting && !!list?.methods.some(method => method.kind === waiting);
  useEffect(() => { if (linked) setWaiting(null); }, [linked]);
  useEffect(() => {
    if (!waiting) return;
    const look = () => { if (document.visibilityState !== "hidden") void refresh(); };
    const every = setInterval(look, 4_000);
    const stop = setTimeout(() => setWaiting(null), LINK_WAIT_MS);
    window.addEventListener("focus", look);
    return () => { clearInterval(every); clearTimeout(stop); window.removeEventListener("focus", look); };
  }, [waiting, refresh]);

  const retry = () => { if (!list) setPhase("loading"); return refresh(); };
  const methods = list?.methods ?? [];
  const only = (id: string) => removalDecision(methods, id) === "last";
  const emails = methods.filter(method => method.kind === "email");
  const passkeys = methods.filter(method => method.kind === "passkey");

  /** Opens the page of a link in a tab of its own. A browser lets that happen only soon after a click. */
  const openLink = (provider: SocialProvider, url: string) => {
    const tab = window.open("", "_blank");
    if (tab) { tab.opener = null; tab.location.href = url; }
    setBlocked(tab ? null : { provider, url });
    setWaiting(tab ? provider : null);
  };

  const link = async (provider: SocialProvider) => {
    if (busy) return;
    setNotice(null);
    setBlocked(null);
    setBusy(provider);
    const { signal } = alive.current;
    try {
      // No tab opens before the address is known: the service may ask for a verification first, or refuse.
      const url = await port.link(provider, signal);
      if (signal.aborted) return;
      if (port.opensLinks) setWaiting(provider);
      else if (url) openLink(provider, url);
      else return setNotice({ provider, text: loginMethodsErrorText("unknown", "link") });
      void refresh();
    } catch (failure) {
      if (signal.aborted) return;
      const kind = classifyLoginMethodsError(failure);
      if (kind === "reauth_required") reverify(() => void link(provider));
      else if (kind !== "cancelled") setNotice({ provider, text: loginMethodsErrorText(kind, "link") });
    } finally {
      setBusy(null);
    }
  };

  const blockedBy = (method: Social): Dialog => ({ kind: "blocked", what: method.kind, name: SOCIAL_NAMES[method.kind] });
  const askToUnlink = (method: Social) => {
    if (busy) return;
    setNotice(null);
    setDialog(only(method.id) ? blockedBy(method) : { kind: "unlink", method });
  };

  const unlink = async (method: Social) => {
    if (busy) return;
    setDialog(null);
    setBusy(method.kind);
    try {
      await port.unlink(method.kind, method.id, alive.current.signal);
      await refresh();
    } catch (failure) {
      const kind = classifyLoginMethodsError(failure);
      if (kind === "reauth_required") reverify();
      else if (kind === "last_method") { await refresh(); setDialog(blockedBy(method)); }
      else {
        // A lost reply may have been applied: the list decides.
        const read = isDefinite(kind) ? undefined : await refresh();
        if (!read || read.methods.some(other => other.id === method.id && other.kind === method.kind)) {
          setNotice({ provider: method.kind, text: loginMethodsErrorText(kind, "unlink") });
        }
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="set-page" data-testid="login-methods-page">
      <header className="set-lead">
        {heading && <h1>登录方式</h1>}
        <p>在新设备上登录 Bosun 时使用。用下面任意一种方式登录后，你的机器和对话会自动出现。</p>
      </header>

      {phase === "loading" && <p className="set-loading" data-testid="login-methods-loading"><Spinner size={14} />正在读取登录方式…</p>}
      {phase === "verify" && (
        <Notice testId="login-methods-verify-note" text="需要先验证身份，才能查看和更改登录方式。">
          <Button testId="login-methods-verify" label="验证身份" compact variant="primary" onClick={() => setDialog({ kind: "verify" })} />
        </Notice>
      )}
      {phase === "unsupported" && (
        <Notice testId="login-methods-unsupported" title="服务器版本不支持" text="这个服务器还没有管理登录方式所需的接口。请让服务器管理员更新到新版本，然后重新检查。">
          <Button testId="login-methods-recheck" label="重新检查" compact onClick={retry} />
        </Notice>
      )}
      {phase === "forbidden" && (
        <Notice testId="login-methods-forbidden" title="服务器拒绝了这个请求" text="服务器不接受这个应用发来的来源地址。请检查服务器配置的访问地址是否与应用连接的地址一致，然后重新检查。">
          <Button testId="login-methods-recheck" label="重新检查" compact onClick={retry} />
        </Notice>
      )}
      {phase === "failed" && (
        <div className="set-notice">
          <ErrorLine testId="login-methods-error">无法读取登录方式，请重试。</ErrorLine>
          <Button testId="login-methods-retry" label="重试" compact onClick={retry} />
        </div>
      )}

      {phase === "ready" && list && <>
        {stale && (
          <div className="set-stale">
            <ErrorLine testId="login-methods-stale">未能读取最新的登录方式，显示的可能不是最新状态。</ErrorLine>
            <Button testId="login-methods-retry" label="重试" compact variant="tertiary" onClick={retry} />
          </div>
        )}
        <Section title="邮箱">
          {emails.map(method => (
            <MethodRow key={method.id} id="login-email" icon="mail" name={maskEmail(method.address)} pill="主邮箱" meta={methodMeta(method, Date.now())}>
              {method.canChange !== false && <Button testId="login-email-change" label="更改邮箱" compact onClick={() => setDialog({ kind: "email" })} />}
            </MethodRow>
          ))}
        </Section>
        {passkeys.length > 0 && (
          <Section title="通行密钥">
            {passkeys.map(method => {
              const name = passkeyName(method);
              const last = only(method.id);
              return (
                <MethodRow key={method.id} id={`login-passkey:${method.id}`} icon="key-thin" name={name} meta={methodMeta(method, Date.now())}>
                  <MoreMenu testId={`login-passkey-menu:${method.id}`} label={`${name} 的更多操作`} items={[{
                    // The only method left looks disabled and still says why it cannot go.
                    id: `login-passkey-delete:${method.id}`, label: "删除", danger: true, dim: last,
                    onSelect: () => setDialog(last ? { kind: "blocked", what: "passkey", name } : { kind: "delete", id: method.id, name }),
                  }]} />
                </MethodRow>
              );
            })}
            <p className="set-hint">通行密钥保存在你的密码管理器里，Bosun 只保存公钥。</p>
          </Section>
        )}
        <Section title="第三方账号">
          {PROVIDERS.map(provider => {
            const rows = methods.filter((method): method is Social => method.kind === provider);
            const name = SOCIAL_NAMES[provider];
            const failure = notice?.provider === provider && <ErrorLine testId="login-methods-notice">{notice.text}</ErrorLine>;
            if (rows.length > 0) {
              return rows.map(method => (
                <MethodRow key={`${provider}:${method.id}`} id={`login-${provider}`} icon={provider} name={method.login ?? name} meta={methodMeta(method, Date.now())} below={failure}>
                  <Button testId={`login-${provider}-unlink`} label="取消关联" busyLabel="正在取消关联…" compact variant="tertiary"
                    busy={busy === provider} disabled={busy !== null} dim={only(method.id)} onClick={() => askToUnlink(method)} />
                </MethodRow>
              ));
            }
            const offered = list.linkable?.includes(provider);
            const pending = waiting === provider;
            const page = blocked?.provider === provider ? blocked.url : undefined;
            return (
              <MethodRow key={provider} id={`login-${provider}`} icon={provider} name={name} below={failure}
                meta={pending ? "请在浏览器里完成关联，完成后这里会自动更新。" : page ? `浏览器没有自动打开 ${name}，请点右边的按钮继续。` : offered ? `没有关联。关联后可以用 ${name} 账号登录`
                  : list.linkable ? "这个服务器没有开启这种登录方式" : "没有关联。这个服务器的版本较旧，更新后才能在这里关联"}>
                {pending
                  ? <Button testId={`login-${provider}-stop`} label="不再等待" compact variant="tertiary" onClick={() => setWaiting(null)} />
                  : page ? <Button testId={`login-${provider}-open`} label={`打开 ${name}`} compact variant="primary" onClick={() => openLink(provider, page)} />
                  : offered && <Button testId={`login-${provider}-link`} label="关联" busyLabel="正在打开…" compact
                      busy={busy === provider} disabled={busy !== null} onClick={() => link(provider)} />}
              </MethodRow>
            );
          })}
        </Section>
        {removableMethods(methods).length > 0 && (
          <p className="set-info">至少要保留一种登录方式。只剩一种时，它的删除按钮会变灰，先添加另一种再删。</p>
        )}
      </>}

      {dialog?.kind === "verify" && (
        <CodeDialog
          id="login-verify" title="验证身份" port={port} known={port.email}
          send={port.sendCode} confirm={port.verifyCode} confirmLabels={["验证", "正在验证…"]} action="verify"
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null);
            // What goes on reads the list itself.
            if (latest.current && dialog.then) return dialog.then();
            if (!latest.current) setPhase("loading");
            void refresh();
          }}
        />
      )}
      {dialog?.kind === "email" && (
        <CodeDialog
          id="login-email" title="更改登录邮箱" port={port} current={emails[0]?.address}
          send={port.startChangeEmail} confirm={port.confirmChangeEmail} confirmLabels={["确认更改", "正在确认…"]} action="confirm"
          onClose={() => setDialog(null)} onReauth={() => reverify()}
          applied={async address => {
            const read = await refresh();
            return !!read?.methods.some(method => method.kind === "email" && method.address.trim().toLowerCase() === address.trim().toLowerCase());
          }}
          onDone={() => { void refresh(); setDialog(null); }}
        />
      )}
      {dialog?.kind === "delete" && (
        <DeleteDialog
          name={dialog.name} remove={signal => port.removePasskey(dialog.id, signal)} onClose={() => setDialog(null)} onReauth={() => reverify()}
          onLast={() => { void refresh(); setDialog({ kind: "blocked", what: "passkey", name: dialog.name }); }}
          gone={async () => {
            const read = await refresh();
            return !!read && !read.methods.some(method => method.id === dialog.id);
          }}
        />
      )}
      {dialog?.kind === "unlink" && (
        <Modal id="login-unlink-dialog" title={`取消关联 ${SOCIAL_NAMES[dialog.method.kind]}？`} onClose={() => setDialog(null)}
          footer={request => <>
            <Button testId="login-unlink-cancel" label="取消" variant="tertiary" onClick={request} />
            <Button testId="login-unlink-confirm" label="取消关联" variant="danger-soft" onClick={() => void unlink(dialog.method)} />
          </>}>
          <Bullets lines={[`之后不能再用${dialog.method.login ? `「${dialog.method.login}」` : `这个 ${SOCIAL_NAMES[dialog.method.kind]} 账号`}登录 Bosun`, "已经登录的设备不受影响", "以后可以重新关联"]} />
        </Modal>
      )}
      {dialog?.kind === "blocked" && (
        <Modal id="login-blocked-dialog" title={dialog.what === "passkey" ? "无法删除" : "无法取消关联"} onClose={() => setDialog(null)}
          footer={request => <Button testId="login-blocked-ok" label="知道了" variant="primary" onClick={request} />}>
          <p data-testid="login-blocked-body">
            「{dialog.name}」是你唯一的登录方式。请先关联另一种登录方式，再{dialog.what === "passkey" ? "删除" : "取消关联"}它。
          </p>
        </Modal>
      )}
    </div>
  );
}

function Notice({ testId, title, text, children }: { testId: string; title?: string; text: string; children: ReactNode }) {
  return <div className="set-notice" data-testid={testId}>{title && <strong>{title}</strong>}<p>{text}</p>{children}</div>;
}

function MethodRow({ id, icon, name, pill, meta, below, children }: {
  id: string; icon: string; name: string; pill?: string; meta?: string; below?: ReactNode; children?: ReactNode;
}) {
  return (
    <div className="set-method" data-testid={id}>
      <Icon name={icon} size={20} />
      <div className="set-row__text">
        <b>{name}{pill && <em>{pill}</em>}</b>
        {meta && <span>{meta}</span>}
        {below}
      </div>
      {children}
    </div>
  );
}

/** Sends a code to an address and asks for it: 验证身份, for the address in use, and 更改邮箱, for a new one. */
function CodeDialog({ id, title, port, known, current, send, confirm, confirmLabels, action, onClose, onDone, onReauth, applied }: {
  id: "login-verify" | "login-email";
  title: string;
  port: LoginMethodsPort;
  /** The address the code goes to. Without it the person types one. */
  known?: string | undefined;
  /** The address in use, which cannot be the new one. */
  current?: string | undefined;
  send: LoginMethodsPort["sendCode"];
  confirm: LoginMethodsPort["verifyCode"];
  confirmLabels: [label: string, busy: string];
  action: "verify" | "confirm";
  onClose: () => void;
  onDone: () => void;
  onReauth?: () => void;
  /** After a lost reply: whether the service did apply it. */
  applied?: (address: string) => Promise<boolean>;
}) {
  const verify = action === "verify";
  const [state, setState] = useState<EmailChange>(() => known ? { step: "address", address: known, busy: false } : emailChangeStart());
  const [now, setNow] = useState(() => Date.now());
  const controller = useRef(new AbortController());
  useEffect(() => {
    controller.current = new AbortController();
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => { clearInterval(timer); controller.current.abort(); };
  }, []);
  const busy = state.step !== "done" && state.busy;

  /** Sends the code, first from the address step and again from the code step. */
  const sendCode = async () => {
    const again = state.step === "code";
    if (state.step === "done" || state.busy) return;
    if (again) {
      if (resendSeconds(state, Date.now()) > 0) return;
      setState(confirming(state));
    } else {
      const blocked = sendBlocked(state, current);
      if (blocked === "same") return setState(sendFailed(state, loginMethodsErrorText("same_email", "send")));
      if (blocked) return;
      setState(sending(state));
    }
    try {
      await send.call(port, state.address.trim(), controller.current.signal);
      setNow(Date.now());
      setState(before => again ? resent(before, Date.now()) : sent(before, Date.now()));
    } catch (failure) {
      if (controller.current.signal.aborted) return;
      const kind = classifyLoginMethodsError(failure);
      if (kind === "reauth_required" && onReauth) return onReauth();
      const text = loginMethodsErrorText(kind, "send");
      setState(before => again ? confirmFailed(before, text) : sendFailed(before, text));
    }
  };
  const submit = async () => {
    if (confirmBlocked(state) || state.step !== "code") return;
    setState(confirming(state));
    try {
      await confirm.call(port, state.address, state.code, controller.current.signal);
      setState(confirmed);
      onDone();
    } catch (failure) {
      if (controller.current.signal.aborted) return;
      const kind = classifyLoginMethodsError(failure);
      if (kind === "reauth_required" && onReauth) return onReauth();
      if (!isDefinite(kind) && await applied?.(state.address)) return onClose();
      setState(before => confirmFailed(before, loginMethodsErrorText(kind, action)));
    }
  };

  const seconds = resendSeconds(state, now);
  const error = state.step !== "done" && state.error;
  return (
    <Modal id={`${id}-dialog`} title={state.step === "code" ? "输入验证码" : title} onClose={onClose} busy={busy}
      dirty={!verify && emailChangeDirty(state)} discardTitle="放弃更改邮箱?"
      footer={request => state.step === "code" ? <>
        <Button testId={`${id}-back`} label="上一步" variant="tertiary" disabled={busy} onClick={() => setState(back(state))} />
        <Button testId={`${id}-confirm`} label={confirmLabels[0]} busyLabel={confirmLabels[1]} variant="primary" busy={busy && state.code.length === 6}
          disabled={confirmBlocked(state)} onClick={() => submit()} />
      </> : <>
        <Button testId={`${id}-cancel`} label="取消" variant="tertiary" disabled={busy} onClick={request} />
        <Button testId={`${id}-send`} label="发送验证码" busyLabel="正在发送…" variant="primary" busy={busy}
          disabled={state.step !== "address" || !isEmailAddress(state.address)} onClick={() => sendCode()} />
      </>}>
      {state.step === "address" && <>
        <p>{!verify ? "验证码会发到新邮箱。验证通过前，旧邮箱仍然可以登录。" : known ? `验证码会发到 ${maskEmail(known)}。` : "验证码会发到你当前的登录邮箱。"}</p>
        {!known && (
          <Field id={verify ? "login-verify-email" : "login-email-input"} label={verify ? "登录邮箱" : "新邮箱"} type="email" placeholder="you@example.com" autoFocus
            value={state.address} disabled={busy} onChange={value => setState(editAddress(state, value))} onSubmit={() => void sendCode()} />
        )}
      </>}
      {state.step === "code" && <>
        <p>已发送到 {verify ? maskEmail(state.address) : state.address}。</p>
        <CodeBoxes id={`${id}-otp`} value={state.code} disabled={busy} onChange={value => setState(editCode(state, value))} onSubmit={() => void submit()} />
        <p className="set-resend">
          没收到？{seconds > 0
            ? <span data-testid={`${id}-wait`}>{seconds} 秒后可以重新发送。</span>
            : <ActionButton type="button" data-testid={`${id}-resend`} disabled={busy} onClick={() => sendCode()}>重新发送</ActionButton>}
        </p>
      </>}
      {error && <ErrorLine testId={`${id}-error`}>{error}</ErrorLine>}
    </Modal>
  );
}

function DeleteDialog({ name, remove, gone, onClose, onLast, onReauth }: {
  name: string; remove: (signal: AbortSignal) => Promise<void>; /** Reads the list again and says whether the passkey left it. */ gone: () => Promise<boolean>;
  onClose: () => void; onLast: () => void; onReauth: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const controller = useRef(new AbortController());
  useEffect(() => { controller.current = new AbortController(); return () => controller.current.abort(); }, []);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await remove(controller.current.signal);
      await gone();
      onClose();
    } catch (failure) {
      const kind = classifyLoginMethodsError(failure);
      if (kind === "reauth_required") return onReauth();
      if (kind === "last_method") return onLast();
      // Another device removed it, or a lost reply was applied.
      if ((kind === "gone" || !isDefinite(kind)) && await gone()) return onClose();
      setError(loginMethodsErrorText(kind, "remove"));
      setBusy(false);
    }
  };
  return (
    <Modal id="login-delete-dialog" title={`删除通行密钥「${name}」?`} onClose={onClose} busy={busy}
      footer={request => <>
        <Button testId="login-delete-cancel" label="取消" variant="tertiary" disabled={busy} onClick={request} />
        <Button testId="login-delete-confirm" label="删除" busyLabel="正在删除…" variant="danger-soft" busy={busy} onClick={() => confirm()} />
      </>}>
      <Bullets lines={["之后不能再用它登录 Bosun", "密码管理器里的那条记录需要你自己删除", "已经登录的设备不受影响"]} />
      {error && <ErrorLine testId="login-delete-error">{error}</ErrorLine>}
    </Modal>
  );
}
