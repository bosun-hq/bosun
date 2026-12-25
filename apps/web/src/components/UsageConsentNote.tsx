import React, { useState } from "react";
import { runtimeMeta, type BosunDataSource, type UsageConsentRequest } from "@bosun/client-core";
import { ActionButton } from "./kit.tsx";

/** Says which agents a machine keeps back, and lets the person allow them. */
export function UsageConsentNote({ source, request }: { source: BosunDataSource; request: UsageConsentRequest }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agents = request.runtimes.map(id => runtimeMeta(id).label).join("、");
  const allow = async () => {
    setBusy(true);
    setError(null);
    try {
      await source.allowUsage!(request.machineId, request.runtimes);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "没有保存成功，请重试。");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="bosun-usage-note bosun-usage-note--consent" data-testid={`usage-consent:${request.machineId}`}>
      <span>
        {request.online
          ? `“${request.machineName}”还没有允许读取 ${agents} 的会话记录和登录信息。`
          : `“${request.machineName}”离线，上线后才能确认是否允许读取 ${agents} 的会话记录和登录信息。`}
        {error && <span role="alert" style={{ color: "var(--danger)" }}>{error}</span>}
      </span>
      <ActionButton type="button" className="btn btn--secondary btn--sm" disabled={busy || !request.online} onClick={() => allow()}>
        允许
      </ActionButton>
    </div>
  );
}
