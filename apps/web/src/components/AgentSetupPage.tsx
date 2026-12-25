import React, { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import {
  localMachineErrorText,
  VISIBLE_RUNTIMES,
  visibleMachineRuntimes,
  type BosunDataSource,
  type RuntimeId,
} from "@bosun/client-core";
import { handleWindowDragDoubleClick, handleWindowDragMouseDown } from "./DesktopChrome.tsx";
import { MissingRuntimeRow, RuntimeRow, useCopiedCommand } from "./DesktopSettingsPage.tsx";

/** Coming back from a terminal looks again, but not on every click into the window. */
const FOCUS_REFRESH_MS = 5_000;

/** Shown once on a computer: which agents are there, and what is missing to use them. */
export function AgentSetupPage({ source, onDone }: { source: BosunDataSource; onDone: () => void }) {
  const machine = source.machines().find(m => m.isLocal);
  const { copiedKey, copy } = useCopiedCommand();
  const [checking, setChecking] = useState(false);
  const [switching, setSwitching] = useState<RuntimeId | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checkedAt = useRef(Date.now());
  const machineId = machine?.online ? machine.id : undefined;

  const check = useCallback(async () => {
    if (!machineId || !source.refreshRuntimes) return;
    checkedAt.current = Date.now();
    setChecking(true);
    setError(null);
    try {
      await source.refreshRuntimes(machineId);
    } catch {
      setError("没能重新检测，请再试一次。");
    } finally {
      setChecking(false);
    }
  }, [source, machineId]);

  useEffect(() => {
    const onFocus = () => {
      if (Date.now() - checkedAt.current >= FOCUS_REFRESH_MS) void check();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [check]);

  const setEnabled = async (runtime: RuntimeId, enabled: boolean) => {
    if (!machineId || !source.setRuntimeEnabled) return;
    setSwitching(runtime);
    setError(null);
    try {
      await source.setRuntimeEnabled(machineId, runtime, enabled);
    } catch {
      setError("没能保存开关，请再试一次。");
    } finally {
      setSwitching(null);
    }
  };

  const finish = async () => {
    setFinishing(true);
    setError(null);
    try {
      await source.finishAgentSetup?.();
      onDone();
    } catch (err) {
      setError(localMachineErrorText((err as { code?: string }).code) ?? "没能保存，请再试一次。");
      setFinishing(false);
    }
  };

  const ready = visibleMachineRuntimes(machine).length > 0;
  return (
    <main className="bosun-agent-setup" data-testid="agent-setup-page">
      <div
        className="bosun-agent-setup__drag"
        onMouseDown={handleWindowDragMouseDown}
        onDoubleClick={handleWindowDragDoubleClick}
      />
      <div className="bosun-agent-setup__col">
        <div>
          <h1 className="bosun-agent-setup__title">这台电脑上的智能体</h1>
          <p className="bosun-agent-setup__text">有一个可用就能开始。其他的以后可以在“设置 → 运行时”里打开。</p>
        </div>
        {machine ? (
          <div className="bosun-agent-setup__list">
            {VISIBLE_RUNTIMES.map((meta, idx) => {
              const rt = machine.runtimes.find(r => r.id === meta.id);
              const row = { last: idx === VISIBLE_RUNTIMES.length - 1, copiedKey, onCopy: copy };
              return rt ? (
                <RuntimeRow
                  key={meta.id}
                  machine={machine}
                  rt={rt}
                  {...row}
                  {...(source.setRuntimeEnabled
                    ? { onToggle: (enabled: boolean) => void setEnabled(rt.id, enabled), toggleDisabled: switching !== null || !machine.online }
                    : {})}
                />
              ) : (
                <MissingRuntimeRow key={meta.id} id={meta.id} {...row} />
              );
            })}
          </div>
        ) : (
          <p role="status" className="bosun-agent-setup__wait" data-testid="agent-setup-waiting">
            <Loader2 size={15} strokeWidth={2} className="bosun-spin" aria-hidden="true" />
            正在查找这台电脑上的智能体…
          </p>
        )}
        {error && (
          <div role="alert" className="bosun-agent-setup__error">
            {error}
          </div>
        )}
        <div className="bosun-agent-setup__actions">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            data-testid="agent-setup-refresh"
            disabled={checking || !machineId}
            onClick={() => void check()}
          >
            <RefreshCw size={13} strokeWidth={1.8} className={checking ? "bosun-spin" : undefined} aria-hidden="true" />
            <span>{checking ? "检测中…" : "重新检测"}</span>
          </button>
          <button
            type="button"
            className={ready ? "btn btn--primary" : "btn btn--secondary"}
            data-testid="agent-setup-start"
            disabled={finishing}
            onClick={() => void finish()}
          >
            {ready ? "开始使用" : "跳过"}
          </button>
        </div>
      </div>
    </main>
  );
}
