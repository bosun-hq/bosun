import React, { useState } from "react";
import type { BosunDataSource, Machine, RuntimeId } from "@bosun/client-core";
import { Button } from "./kit.tsx";

/** Stands where the composer would while the machine has the agent of the thread switched off. */
export function DisabledRuntimeNotice({ source, machine, runtimeId, runtime, desktop, running, onStop }: {
  source: BosunDataSource; machine: Machine; runtimeId: RuntimeId; runtime: string; desktop: boolean;
  /** A reply that began before the switch goes on until it ends or is stopped. */
  running: boolean; onStop: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  const stop = async () => {
    setStopping(true);
    setStopFailed(false);
    try {
      await onStop();
    } catch {
      setStopFailed(true);
    } finally {
      setStopping(false);
    }
  };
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
        <p>这台机器已停用 {runtime}，启用后可继续发送消息。{running && "正在进行的回复不受影响。"}</p>
        {running && <Button testId="runtime-disabled-stop" label="中断" variant="secondary" busy={stopping} busyLabel="正在中断…" onClick={() => stop()} />}
        <Button testId="runtime-enable" label="启用运行时" busy={busy} busyLabel="正在启用…"
          disabled={!machine.online || !source.setRuntimeEnabled || (machine.runtimePreferencesRevision === undefined && source.mode !== "demo")} onClick={() => enable()} />
        {failed && <p role="alert" data-tone="danger">未能保存，请重试。</p>}
        {stopFailed && <p role="alert" data-tone="danger">没能中断，请重试。</p>}
      </div>
    </div>
  );
}
