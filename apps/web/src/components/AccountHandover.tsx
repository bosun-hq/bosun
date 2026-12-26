import React, { useEffect, useMemo, useState } from "react";
import { Loader2, X } from "lucide-react";
import { accountErrorText, localMachineErrorText, type DesktopBridgeDataSource, type PendingAccount } from "@bosun/client-core";
import { useKeyHandover, type HandoverState } from "../state/key-handover.ts";
import { EarlierSignInDialog } from "./EarlierSignIn.tsx";
import { ActionButton } from "./kit.tsx";

export interface AccountHandover {
  account: PendingAccount;
  state: HandoverState;
  /** There while an earlier version of the app on another device asks its person to compare it. */
  code?: string | null;
  forget: () => Promise<void>;
  /** There when an earlier build of the app left a sign-in that the person can release. */
  unlock?: () => Promise<void>;
}

/** Finishes a sign-in beside the local workspace: the keys come from another device of the account. */
export function useAccountHandover(bridge: DesktopBridgeDataSource | null): AccountHandover | null {
  const account = bridge?.pendingAccount?.() ?? null;
  const active = bridge && account?.active ? account : null;
  const handover = useMemo(
    () => ({
      online: async () => {
        const found = await bridge!.checkDesktopSponsors();
        return found.sponsorOnline || found.sponsorReachable;
      },
      join: async (_signal: AbortSignal, onCode: (code: string) => void) => {
        const target = bridge!.pendingAccount();
        if (target?.active) await bridge!.joinDesktopAccount(target, onCode);
      },
    }),
    [bridge],
  );
  const { state, code } = useKeyHandover(active?.accountId ?? null, handover);
  if (!bridge || !account) return null;
  return {
    account,
    state: active ? state : "expired",
    code,
    forget: () => bridge.forgetPendingAccount(),
    ...(active && bridge.earlierSignInLocked?.() ? { unlock: () => bridge.unlockEarlierSignIn() } : {}),
  };
}

/** For a device with an earlier version, which still asks. Current ones let this one in by themselves. */
export function HandoverCode({ code }: { code: string }) {
  return <span data-testid="handover-code">
    那台设备上是旧版 Bosun，会弹出确认。看到 <b style={{ fontVariantNumeric: "tabular-nums" }}>{code}</b> 后点允许，这里会自动继续。更新那台设备后就不会再问。
  </span>;
}

export function accountHandoverSummary(state: HandoverState): string {
  switch (state) {
    case "expired":
      return "登录没有完成，请重新登录";
    case "waiting":
      return "正在等你的其他设备上线";
    case "limited":
      return "登录次数太多，过几分钟会自动再试";
    case "retrying":
      return "还没连上你的账号，会自动再试";
    default:
      return "正在完成登录…";
  }
}

export function AccountHandoverDialog({
  handover,
  onSignIn,
  onClose,
}: {
  handover: AccountHandover;
  onSignIn: () => void;
  onClose: () => void;
}) {
  const { account, state, code } = handover;
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const [confirmUnlock, setConfirmUnlock] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const unlock = async () => {
    setUnlocking(true);
    setError(null);
    try {
      await handover.unlock?.();
    } catch (err) {
      setError(localMachineErrorText((err as { code?: string }).code) ?? accountErrorText(err, "没能登录，请重试。"));
    } finally {
      setUnlocking(false);
    }
  };

  const forget = async () => {
    setLeaving(true);
    setError(null);
    try {
      await handover.forget();
    } catch (err) {
      setError(accountErrorText(err, "没能取消，请重试。"));
    } finally {
      setLeaving(false);
    }
  };

  return (
    <div className="bosun-account-dialog__backdrop" onClick={event => event.target === event.currentTarget && onClose()}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-handover-title"
        data-testid="account-handover-dialog"
        className="surface-card bosun-account-dialog"
      >
        <div className="bosun-account-dialog__head">
          <div style={{ minWidth: 0 }}>
            <h2 id="account-handover-title">{state === "expired" ? "登录没有完成" : "正在完成登录"}</h2>
            <p className="bosun-account-dialog__email">{account.email}</p>
          </div>
          <button type="button" className="bosun-chrome-icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={15} strokeWidth={1.8} />
          </button>
        </div>

        {state === "expired" ? (
          <p data-testid="account-handover-expired">
            {account.notSaved
              ? "这台电脑没能保存登录信息。请确认磁盘还有空间，并在系统询问时允许 Bosun 使用钥匙串，然后重新登录。"
              : "请重新登录。"}
          </p>
        ) : (
          <p role="status" className="bosun-account-dialog__wait" data-testid="account-handover-state">
            <Loader2 size={14} strokeWidth={2} className="bosun-spin" aria-hidden="true" />
            <span>{code ? "在你的另一台设备上点允许" : accountHandoverSummary(state)}</span>
          </p>
        )}
        {code && <p><HandoverCode code={code} /></p>}
        {!code && state === "waiting" && (
          <p>打开一台登录过这个账号的电脑、手机或网页，这里就会自动完成。现在可以先继续用这台电脑。</p>
        )}
        {!code && state === "retrying" && <p>刚才的连接断了。不需要你做什么，接上后会自动完成。现在可以先继续用这台电脑。</p>}
        <p className="bosun-account-dialog__note">完成之前，这里的会话只在这台电脑上。</p>

        {error && (
          <div role="alert" className="bosun-account-dialog__error">
            {error}
          </div>
        )}

        <div className="bosun-account-dialog__actions">
          <ActionButton
            type="button"
            className="btn btn--ghost btn--sm"
            data-testid="account-handover-forget"
            disabled={leaving || unlocking}
            busy={leaving}
            onClick={() => forget()}
          >
            不登录了
          </ActionButton>
          {handover.unlock && state !== "expired" && (
            <ActionButton
              type="button"
              className="btn btn--primary"
              data-testid="account-handover-unlock"
              busy={unlocking}
              disabled={leaving || unlocking}
              onClick={() => setConfirmUnlock(true)}
            >
              {unlocking ? "请在系统提示里选择始终允许…" : "用这台电脑上原来的登录"}
            </ActionButton>
          )}
          {state === "expired" && (
            <button type="button" className="btn btn--primary" data-testid="account-handover-sign-in" onClick={onSignIn}>
              重新登录
            </button>
          )}
        </div>
      </div>
      {confirmUnlock && <EarlierSignInDialog onConfirm={unlock} onClose={() => setConfirmUnlock(false)} />}
    </div>
  );
}
