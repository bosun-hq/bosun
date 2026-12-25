import React, { useState } from "react";
import { Laptop } from "lucide-react";

/** Runs one answer at a time and keeps its error, for the first question and for Settings. */
export function useLocalMachineAnswer(onAnswer: (allow: boolean) => Promise<void>) {
  const [busy, setBusy] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const answer = async (allow: boolean) => {
    if (busy !== null) return;
    setBusy(allow);
    setError(null);
    try {
      await onAnswer(allow);
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败，请重试");
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, answer };
}

export function LocalMachineModal({ onAnswer }: { onAnswer: (allow: boolean) => Promise<void> }) {
  const { busy, error, answer } = useLocalMachineAnswer(onAnswer);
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
        <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
          <div
            style={{
              width: 34,
              height: 34,
              borderRadius: 10,
              background: "var(--info-bg)",
              color: "var(--info-fg)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <Laptop size={18} strokeWidth={1.8} />
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h2 id="local-machine-title" style={{ margin: 0, fontSize: 15, fontWeight: 600, color: "var(--title)" }}>
              在这台电脑上运行任务？
            </h2>
            <p style={{ margin: "4px 0 0", fontSize: 12.5, lineHeight: 1.6, color: "var(--description)" }}>
              Bosun 会安装一个后台服务，并把这台电脑加入你的账号。之后你的其他设备也可以让智能体在这里工作，退出 Bosun 后服务仍会运行。
            </p>
            <p style={{ margin: "6px 0 0", fontSize: 12.5, lineHeight: 1.6, color: "var(--description)" }}>
              不接入也可以查看和操作其他机器上的任务，以后可在“设置 → 机器与服务”里接入。
            </p>
          </div>
        </div>

        {error && (
          <div role="alert" style={{ fontSize: 12.5, color: "var(--danger)" }}>
            {error}
          </div>
        )}

        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            className="btn btn--primary"
            data-testid="local-machine-allow-btn"
            style={{ flex: 1 }}
            disabled={busy !== null}
            onClick={() => void answer(true)}
          >
            {busy === true ? "正在接入…" : "接入这台电脑"}
          </button>
          <button
            type="button"
            className="btn btn--secondary"
            data-testid="local-machine-decline-btn"
            disabled={busy !== null}
            onClick={() => void answer(false)}
          >
            暂不接入
          </button>
        </div>
      </div>
    </div>
  );
}
