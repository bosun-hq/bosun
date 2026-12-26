import React, { useEffect, useState } from "react";
import { Check, CircleAlert, Laptop, Loader2 } from "lucide-react";
import {
  LOCAL_MACHINE_ERROR_FALLBACK,
  localMachineErrorText,
  type BosunDataSource,
  type LocalMachineStep,
} from "@bosun/client-core";
import { ProtocolError } from "@bosun/protocol";
import { handleWindowDragDoubleClick, handleWindowDragMouseDown, isMacDesktopBridge } from "./DesktopChrome.tsx";
import { ActionButton, Bullets, Button, Modal } from "./kit.tsx";

/** Runs one answer at a time and keeps its error, for the first question and for Settings. */
export function useLocalMachineAnswer(connected: boolean, onAnswer: (allow: boolean) => Promise<void>) {
  const [busy, setBusy] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  useEffect(() => {
    if (connected && unreachable) setError(null);
    if (connected) setUnreachable(false);
  }, [connected]);
  /** Resolves to whether the answer was carried out. */
  const answer = async (allow: boolean): Promise<boolean> => {
    if (busy !== null) return false;
    setBusy(allow);
    setError(null);
    try {
      await onAnswer(allow);
      return true;
    } catch (err) {
      setUnreachable(err instanceof ProtocolError && err.code === "account_unreachable");
      const known = localMachineErrorText(err instanceof ProtocolError ? err.code : undefined);
      setError(known ?? (allow ? LOCAL_MACHINE_ERROR_FALLBACK : "没能保存你的选择，请重试。"));
      return false;
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, answer };
}

const STEPS: readonly { id: LocalMachineStep; label: string }[] = [
  { id: "installing", label: "安装后台服务" },
  { id: "starting", label: "启动后台服务" },
  { id: "pairing", label: "加入你的账号" },
  { id: "connecting", label: "等这台电脑上线" },
];

/** Follows the step that the app reports. Before the first report no step counts as running. */
export function LocalMachineSteps({ step }: { step: LocalMachineStep | undefined }) {
  const current = STEPS.findIndex(s => s.id === step);
  return (
    <ol className="bosun-local-steps" data-testid="local-machine-steps" aria-label="接入进度">
      {STEPS.map(({ id, label }, idx) => {
        const state = idx < current ? "done" : idx === current ? "current" : "waiting";
        return (
          <li
            key={id}
            className={`bosun-local-step bosun-local-step--${state}`}
            data-state={state}
            aria-current={state === "current" ? "step" : undefined}
          >
            <span className="bosun-local-step__mark" aria-hidden="true">
              {state === "done" ? (
                <Check size={14} strokeWidth={2} />
              ) : state === "current" ? (
                <Loader2 size={14} strokeWidth={2} className="bosun-spin" />
              ) : (
                <span className="bosun-local-step__dot" />
              )}
            </span>
            {label}
          </li>
        );
      })}
    </ol>
  );
}

export function LocalMachineError({ text }: { text: string }) {
  return (
    <div role="alert" className="bosun-local-error" data-testid="local-machine-error">
      <CircleAlert size={15} strokeWidth={1.8} aria-hidden="true" />
      <span>{text}</span>
    </div>
  );
}

const FAULTS = {
  silent: "后台服务没有反应，如果它还不回应，Bosun 会自动重新启动它。",
  restarting: "后台服务没有反应，正在重新启动。正在进行的回复可能会中断，会话和任务都不会丢。",
  failed: "后台服务没有在运行，这台电脑上的智能体暂时不能工作。",
  misplaced: "Bosun 还没有放进“应用程序”文件夹。请退出 Bosun，把它拖进“应用程序”，再从那里打开。",
} as const;

/** What the update of the background service waits for, as a part of a sentence. */
function waitsForText(source: BosunDataSource): string {
  const { threads = [], terminals = false } = source.localMachine?.()?.waitsFor ?? {};
  const titles = source.threads().filter(thread => threads.includes(thread.id)).map(thread => `“${thread.title}”`);
  const named = titles.slice(0, 2).join("、");
  const turns = !threads.length ? "" : named && titles.length === threads.length && threads.length <= 2
    ? `会话${named}` : `${named ? `会话${named}等 ` : ""}${threads.length} 个会话`;
  return [turns, terminals && "打开的终端"].filter(Boolean).join("和") || "正在运行的会话或终端";
}

const topLine = () => ({
  onMouseDown: handleWindowDragMouseDown,
  onDoubleClick: handleWindowDragDoubleClick,
  ...(isMacDesktopBridge() ? { style: { paddingLeft: 80 } } : {}),
});

function UpdateWaitsNotice({ source, atTop }: { source: BosunDataSource; atTop: boolean }) {
  const [asking, setAsking] = useState(false);
  const { busy, error, answer } = useLocalMachineAnswer(source.connection() === "connected", () => source.updateLocalMachine!());
  const what = waitsForText(source);
  // The app looks every few seconds, so a reply may have started since.
  const running = (source.localMachine?.()?.waitsFor?.threads.length ?? 0) > 0;
  return (
    <>
      <div className="bosun-subtask-notice" role="status" data-testid="local-machine-fault" {...(atTop ? topLine() : {})}>
        <span style={{ flex: 1, minWidth: 0 }}>{error ?? `后台服务有新版本，等${what}结束后会自动更新。更新前，新设备登录时需要这台电脑开着 Bosun。`}</span>
        {source.updateLocalMachine && (
          <ActionButton className="btn btn--secondary btn--sm" data-testid="local-machine-update" busy={busy !== null} onClick={() => setAsking(true)}>
            现在更新
          </ActionButton>
        )}
      </div>
      {asking && (
        <Modal
          id="local-machine-update-dialog"
          title="现在更新后台服务？"
          onClose={() => setAsking(false)}
          footer={request => (
            <>
              <Button testId="local-machine-update-cancel" label="取消" variant="tertiary" onClick={request} />
              <Button testId="local-machine-update-confirm" label="中断并更新" variant="primary" onClick={() => { setAsking(false); void answer(true); }} />
            </>
          )}
        >
          <Bullets
            lines={[
              "更新之前，新设备登录时需要这台电脑开着 Bosun；更新后不用",
              `会中断${what}${running ? "" : "，以及刚开始的回复"}`,
              "正在进行的回复会停在当前位置，会话和已有内容都不会丢，发一条消息就能继续",
              "终端会关闭，里面正在运行的命令会停止",
            ]}
          />
        </Modal>
      )}
    </>
  );
}

/** Says that the background service of this computer has a fault, on every page. */
export function LocalMachineFaultNotice({ source, atTop = false }: {
  source: BosunDataSource;
  /** The first line of the window, where a Mac draws the window's buttons and the person drags it. */
  atTop?: boolean;
}) {
  const fault = source.localMachine?.()?.fault;
  const { busy, error, answer } = useLocalMachineAnswer(source.connection() === "connected", allow => source.answerLocalMachineOffer!(allow));
  if (!fault) return null;
  if (fault === "updateWaits") return <UpdateWaitsNotice source={source} atTop={atTop} />;
  return (
    <div className="bosun-subtask-notice" role="status" data-testid="local-machine-fault" {...(atTop ? topLine() : {})}>
      <span style={{ flex: 1, minWidth: 0 }}>{error && fault === "failed" ? error : FAULTS[fault]}</span>
      {fault === "failed" && source.answerLocalMachineOffer && (
        <ActionButton className="btn btn--secondary btn--sm" busy={busy !== null} onClick={() => answer(true)}>
          重新启动
        </ActionButton>
      )}
    </div>
  );
}

export function LocalMachineModal({
  step,
  otherAccount = false,
  connected = false,
  settled = false,
  onAnswer,
  onOpenChange,
}: {
  step: LocalMachineStep | undefined;
  /** This computer is in another account, and would leave it. */
  otherAccount?: boolean;
  /** The app reaches the server, so an error that says otherwise is over. */
  connected?: boolean;
  /** Nothing is left to ask. The app also joins by itself, once the server is back after a failed answer. */
  settled?: boolean;
  onAnswer: (allow: boolean) => Promise<void>;
  /** `true` from the first answer on, so that progress and errors stay visible; `false` when it is settled. */
  onOpenChange: (open: boolean) => void;
}) {
  const { busy, error, answer } = useLocalMachineAnswer(connected, onAnswer);
  const connecting = busy === true || step !== undefined;
  const over = settled && busy === null && step === undefined;
  useEffect(() => {
    if (over) onOpenChange(false);
  }, [over]);
  const choose = async (allow: boolean) => {
    onOpenChange(true);
    if (await answer(allow)) onOpenChange(false);
  };
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="local-machine-title"
      data-testid="local-machine-modal"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 90,
        background: "rgba(0, 0, 0, 0.45)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <div
        className="surface-card"
        style={{
          width: "100%",
          maxWidth: 400,
          padding: 20,
          display: "flex",
          flexDirection: "column",
          gap: 14,
          boxShadow: "0 18px 48px rgba(0, 0, 0, 0.32)",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
          <span className="bosun-machine-card__icon" aria-hidden="true">
            <Laptop size={18} strokeWidth={1.8} />
          </span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h2 id="local-machine-title" style={{ margin: 0, fontSize: 15, fontWeight: 600, color: "var(--title)" }}>
              {connecting ? "正在接入这台电脑" : otherAccount ? "把这台电脑换到这个账号？" : "在这台电脑上运行任务？"}
            </h2>
            {connecting ? (
              <LocalMachineSteps step={step} />
            ) : otherAccount ? (
              <p style={{ margin: "4px 0 0", fontSize: 12.5, lineHeight: 1.6, color: "var(--description)" }}>
                这台电脑现在在另一个账号里，一台电脑同时只能在一个账号里。换过来后它会退出原来的账号；原来的会话不会带到这个账号，也不会从这台电脑上删除。原来的账号会把这台电脑归到旧设备里，不用了可以在那个账号的“账号与设备”里移除。
              </p>
            ) : (
              <>
                <p style={{ margin: "4px 0 0", fontSize: 12.5, lineHeight: 1.6, color: "var(--description)" }}>
                  Bosun 会安装一个后台服务，并把这台电脑加入你的账号。之后你的其他设备也可以让智能体在这里工作，退出 Bosun 后服务仍会运行。没登录时的会话会留在这台电脑上，不会同步到账号。接入后还会读取本机智能体的用量，显示在用量页。
                </p>
                <p style={{ margin: "6px 0 0", fontSize: 12.5, lineHeight: 1.6, color: "var(--description)" }}>
                  不接入也可以查看和操作其他机器上的任务，以后可在“设置 → 机器与服务”里接入。
                </p>
              </>
            )}
          </div>
        </div>

        {error && <LocalMachineError text={error} />}

        {!connecting && (
          <div style={{ display: "flex", gap: 8 }}>
            <ActionButton
              type="button"
              className="btn btn--primary"
              data-testid="local-machine-allow-btn"
              style={{ flex: 1 }}
              disabled={busy !== null}
              onClick={() => choose(true)}
            >
              {error ? "重试" : otherAccount ? "换到这个账号" : "接入这台电脑"}
            </ActionButton>
            <ActionButton
              type="button"
              className="btn btn--secondary"
              data-testid="local-machine-decline-btn"
              disabled={busy !== null}
              onClick={() => choose(false)}
            >
              {otherAccount ? "先不换" : "暂不接入"}
            </ActionButton>
          </div>
        )}
      </div>
    </div>
  );
}
