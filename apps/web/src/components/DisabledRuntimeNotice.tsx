import React, { useState } from "react";
import type { BosunDataSource, Machine, RuntimeId } from "@bosun/client-core";
import { Button } from "./kit.tsx";

/** Stands where the composer would while the machine has the agent of the thread switched off. */
export function DisabledRuntimeNotice({ source, machine, runtimeId, runtime, desktop }: {
  source: BosunDataSource; machine: Machine; runtimeId: RuntimeId; runtime: string; desktop: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const enable = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await source.setRuntimeEnabled!(machine.id, runtimeId, true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={desktop ? "composer-wrap composer-wrap--desktop" : "composer-wrap"}>
      <div className="composer-inner composer-blocked" data-testid="runtime-disabled">
        <p>这台机器已停用 {runtime}，启用后可继续发送消息。</p>
        <Button testId="runtime-enable" label="启用运行时" busy={busy} busyLabel="正在启用…"
          disabled={!machine.online || !source.setRuntimeEnabled || (machine.runtimePreferencesRevision === undefined && source.mode !== "demo")} onClick={() => void enable()} />
        {failed && <p role="alert" data-tone="danger">未能保存，请重试。</p>}
      </div>
    </div>
  );
}
