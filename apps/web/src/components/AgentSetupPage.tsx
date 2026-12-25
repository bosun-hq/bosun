import React, { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import {
  localMachineErrorText,
  visibleMachineRuntimes,
  type BosunDataSource,
} from "@bosun/client-core";
import { handleWindowDragDoubleClick, handleWindowDragMouseDown } from "./DesktopChrome.tsx";
import { RuntimeRows } from "../settings/RuntimesPage.tsx";
import { ActionButton } from "./kit.tsx";

/** Coming back from a terminal looks again, but not on every click into the window. */
const FOCUS_REFRESH_MS = 5_000;

/** Shown once on a computer: which agents are there, and what is missing to use them. */
export function AgentSetupPage({ source, onDone }: { source: BosunDataSource; onDone: () => void }) {
  const machine = source.machines().find(m => m.isLocal);
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checkedAt = useRef(Date.now());
  const machineId = machine?.online ? machine.id : undefined;

  const check = useCallback(async () => {
    if (!machineId || !source.refreshRuntimes) return;
    checkedAt.current = Date.now();
    // The list has its own button and error for a check that the person asks for.
    await source.refreshRuntimes(machineId).catch(() => {});
  }, [source, machineId]);

  useEffect(() => {
    const onFocus = () => {
      if (Date.now() - checkedAt.current >= FOCUS_REFRESH_MS) void check();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [check]);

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
            <RuntimeRows source={source} machine={machine} missingOpen />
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
          <ActionButton
            type="button"
            className={ready ? "btn btn--primary" : "btn btn--secondary"}
            data-testid="agent-setup-start"
            disabled={finishing}
            onClick={() => finish()}
          >
            {ready ? "开始使用" : "跳过"}
          </ActionButton>
        </div>
      </div>
    </main>
  );
}
