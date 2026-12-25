import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, Loader2, Smartphone, X } from "lucide-react";
import { accountErrorText, isNoSponsorError, type DesktopBridgeDataSource, type PendingAccount } from "@bosun/client-core";

export const SPONSOR_POLL_INTERVAL_MS = 5_000;
const ENTRY_TEXT = "要看其他设备的会话，在已登录的设备上点一次";

export interface AccountApproval {
  account: PendingAccount;
  /** The digits to compare, while a request is open on the other devices. */
  sas: string | null;
  /** Asked for, but no device that is signed in is there. The request goes out once one is. */
  waiting: boolean;
  busy: boolean;
  error: string | null;
  request: () => Promise<void>;
  cancel: () => Promise<void>;
  forget: () => Promise<void>;
}

/** Runs the request beside the local workspace, so that closing its dialog does not end it. */
export function useAccountApproval(bridge: DesktopBridgeDataSource | null): AccountApproval | null {
  const account = bridge?.pendingAccount?.() ?? null;
  const [sas, setSas] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seenToasts = useRef<Set<string>>(new Set());
  const active = Boolean(account?.active);

  const request = useCallback(async () => {
    const target = bridge?.pendingAccount();
    if (!bridge || !target?.active) return;
    setBusy(true);
    setError(null);
    try {
      seenToasts.current = new Set(bridge.toasts().map(t => t.id));
      const started = await bridge.startDesktopPairing(target.serviceUrl, target.accountId, target.email);
      setWaiting(false);
      setSas(started.sas);
    } catch (err) {
      const nobody = isNoSponsorError(err);
      setWaiting(nobody);
      if (!nobody) setError(accountErrorText(err, "没能发出请求，请重试。"));
    } finally {
      setBusy(false);
    }
  }, [bridge]);

  useEffect(() => {
    if (active) return;
    setSas(null);
    setWaiting(false);
    setError(null);
  }, [active]);

  useEffect(() => {
    if (!bridge || !waiting || !active) return;
    let checking = false;
    const id = window.setInterval(() => {
      if (checking) return;
      checking = true;
      bridge
        .checkDesktopSponsors()
        .then(found => {
          if (found.sponsorReachable || found.sponsorOnline) void request();
        })
        // A lost connection comes back; an ended session shows up in the account.
        .catch(() => {})
        .finally(() => {
          checking = false;
        });
    }, SPONSOR_POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [bridge, waiting, active, request]);

  useEffect(() => {
    if (!bridge || !sas) return;
    return bridge.subscribe(() => {
      const failed = bridge.toasts().find(t => t.tone === "error" && !seenToasts.current.has(t.id));
      if (!failed) return;
      seenToasts.current.add(failed.id);
      setSas(null);
      setError(failed.detail ? `${failed.title}。${failed.detail}` : `${failed.title}。`);
    });
  }, [bridge, sas]);

  if (!bridge || !account) return null;
  const stop = async () => {
    setWaiting(false);
    setSas(null);
    setError(null);
    await bridge.cancelDesktopPairing().catch(() => {});
  };
  return {
    account,
    sas,
    waiting,
    busy,
    error,
    request,
    cancel: stop,
    forget: async () => {
      await stop();
      await bridge.forgetPendingAccount().catch(err => setError(accountErrorText(err, "没能取消，请重试。")));
    },
  };
}

export function accountApprovalSummary({ account, sas, waiting }: AccountApproval): string {
  if (!account.active) return "登录没有完成，要看其他设备的会话请重新登录";
  if (sas) return `在已登录的设备上核对 ${sas} 并批准`;
  return waiting ? "正在等一台已登录的设备上线" : ENTRY_TEXT;
}

export function AccountApprovalBanner({
  approval,
  onOpen,
  onDismiss,
}: {
  approval: AccountApproval;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="bosun-account-approval" role="status" data-testid="account-approval-banner">
      <button type="button" className="bosun-account-approval__open" onClick={onOpen}>
        <Smartphone size={14} strokeWidth={1.8} aria-hidden="true" />
        <span>{accountApprovalSummary(approval)}</span>
        <ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="bosun-chrome-icon-btn"
        style={{ width: 22, height: 22 }}
        aria-label="先不显示"
        title="先不显示，之后可在“设置 → 账号与设备”里打开"
        onClick={onDismiss}
      >
        <X size={13} strokeWidth={1.8} />
      </button>
    </div>
  );
}

export function AccountApprovalDialog({
  approval,
  onSignIn,
  onClose,
}: {
  approval: AccountApproval;
  onSignIn: () => void;
  onClose: () => void;
}) {
  const { account, sas, waiting, busy, error } = approval;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  return (
    <div className="bosun-account-dialog__backdrop" onClick={event => event.target === event.currentTarget && onClose()}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-approval-title"
        data-testid="account-approval-dialog"
        className="surface-card bosun-account-dialog"
      >
        <div className="bosun-account-dialog__head">
          <div style={{ minWidth: 0 }}>
            <h2 id="account-approval-title">{account.active ? "查看其他设备的会话" : "登录没有完成"}</h2>
            <p className="bosun-account-dialog__email">{account.email}</p>
          </div>
          <button type="button" className="bosun-chrome-icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={15} strokeWidth={1.8} />
          </button>
        </div>

        {!account.active ? (
          <p>请重新登录，再在已登录的设备上点一次批准。</p>
        ) : sas ? (
          <>
            <p>在已登录的设备上核对这组数字，一致再点批准。</p>
            <div className="bosun-account-dialog__sas mono tabular" data-testid="account-approval-sas" aria-label={`确认码 ${sas}`}>
              {sas}
            </div>
            <p role="status" className="bosun-account-dialog__wait">
              <Loader2 size={14} strokeWidth={2} className="bosun-spin" aria-hidden="true" />
              等待批准，可以先关掉这个窗口继续用。
            </p>
          </>
        ) : waiting ? (
          <p role="status" data-testid="account-approval-waiting">
            没有检测到已登录的设备。请在手机、另一台电脑或登录过的浏览器里打开 Bosun，检测到后会自动发出请求。
          </p>
        ) : (
          <p>其他设备上的会话是加密的，在一台已登录的设备上点一次批准，这台电脑就能看到。</p>
        )}
        <p className="bosun-account-dialog__note">现在在本机的会话只留在这台电脑上，不会同步到账号。</p>

        {error && (
          <div role="alert" className="bosun-account-dialog__error">
            {error}
          </div>
        )}

        <div className="bosun-account-dialog__actions">
          <button type="button" className="btn btn--ghost btn--sm" data-testid="account-approval-forget" onClick={() => void approval.forget()}>
            不登录了
          </button>
          {!account.active ? (
            <button type="button" className="btn btn--primary" data-testid="account-approval-sign-in" onClick={onSignIn}>
              重新登录
            </button>
          ) : sas ? (
            <button type="button" className="btn btn--secondary" data-testid="account-approval-cancel" onClick={() => void approval.cancel()}>
              取消请求
            </button>
          ) : (
            <button
              type="button"
              className="btn btn--primary"
              data-testid="account-approval-request"
              disabled={busy}
              onClick={() => void approval.request()}
            >
              {busy ? "正在联系…" : waiting ? "重新检查" : "发出请求"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
