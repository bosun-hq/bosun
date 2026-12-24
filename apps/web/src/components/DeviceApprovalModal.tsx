import React, { useState } from "react";
import { Check, Laptop, Smartphone, X } from "lucide-react";
import type { PendingDeviceJoin } from "@bosun/client-core";

export function DeviceApprovalModal({
  joins,
  onRespond,
}: {
  joins: readonly PendingDeviceJoin[];
  onRespond: (id: string, approve: boolean) => Promise<void>;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const current = joins[0];
  if (!current) return null;

  const isBusy = busyId === current.id;
  const platformLabel =
    current.platform === "macos"
      ? "macOS"
      : current.platform === "web"
        ? "Web"
        : current.platform || "Bosun";

  const handleDecision = async (approve: boolean) => {
    if (isBusy) return;
    setBusyId(current.id);
    setErrorMsg(null);
    try {
      await onRespond(current.id, approve);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "操作失败，请重试");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="device-approval-title"
      data-testid="device-approval-modal"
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
          maxWidth: 380,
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
            {current.platform === "macos" ? <Laptop size={18} strokeWidth={1.8} /> : <Smartphone size={18} strokeWidth={1.8} />}
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h2
              id="device-approval-title"
              style={{ margin: 0, fontSize: 15, fontWeight: 600, color: "var(--title)" }}
            >
              新设备请求登录
            </h2>
            <p style={{ margin: "4px 0 0", fontSize: 12.5, lineHeight: 1.5, color: "var(--description)" }}>
              <strong style={{ color: "var(--title)", fontWeight: 500 }}>{current.name}</strong>（{platformLabel}）请求加入你的账号。请确认新设备显示相同的 6 位确认码后再批准。
            </p>
          </div>
        </div>

        <div
          style={{
            padding: "14px 12px",
            borderRadius: 12,
            background: "var(--info-bg)",
            border: "1px solid var(--info-border)",
            textAlign: "center",
          }}
        >
          <div style={{ fontSize: 12, color: "var(--info-fg)" }}>6 位确认码</div>
          <div
            data-testid="device-join-sas"
            className="mono tabular"
            style={{
              fontSize: 28,
              fontWeight: 600,
              letterSpacing: "0.18em",
              color: "var(--title)",
              marginTop: 4,
            }}
          >
            {current.sas}
          </div>
        </div>

        {errorMsg && (
          <div role="alert" style={{ fontSize: 12.5, color: "var(--danger)" }}>
            {errorMsg}
          </div>
        )}

        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            className="btn btn--primary"
            data-testid="device-join-approve-btn"
            style={{ flex: 1 }}
            disabled={isBusy}
            onClick={() => void handleDecision(true)}
          >
            <Check size={15} strokeWidth={2} />
            <span>{isBusy ? "处理中…" : "确认并批准"}</span>
          </button>
          <button
            type="button"
            className="btn btn--secondary"
            data-testid="device-join-decline-btn"
            disabled={isBusy}
            onClick={() => void handleDecision(false)}
          >
            <X size={15} strokeWidth={1.8} />
            <span>拒绝</span>
          </button>
        </div>
      </div>
    </div>
  );
}
