import React, { useState } from "react";
import {
  runtimeMeta,
  runtimeSetup,
  visibleMachineRuntimes,
  type BosunDataSource,
  type ModelChoice,
  type ThreadSummary,
} from "@bosun/client-core";
import { ActionButton, Bullets, Button, Modal, Spinner } from "./kit.tsx";
import { useStoredState } from "./useStoredState.ts";

const isKeys = (value: unknown): value is string[] => Array.isArray(value) && value.every(key => typeof key === "string");

/** Goes on with another agent in a thread that a usage limit stopped. */
export function useRuntimeSwitch(source: BosunDataSource, thread: ThreadSummary | undefined, queued: number) {
  const [listed, setListed] = useState(false);
  const [asked, setAsked] = useState<ModelChoice>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  /** The thread that has nothing left to run after its switch. */
  const [idle, setIdle] = useState<string>();
  const [sending, setSending] = useState(false);
  /** What the person has read about, by machine and runtime. It is told once. */
  const [told, setTold] = useStoredState<string[]>("bosun.runtime-facts-read", [], isKeys);
  const machines = source.machines();
  const here = thread && machines.find(({ id }) => id === thread.location.machineId);

  const close = () => { setAsked(undefined); setError(undefined); };
  const confirm = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await source.setThreadModel(thread!.id, asked!, thread!.usagePause?.pauseId);
      if (facts && !told.includes(factsKey)) setTold([...told, factsKey]);
      if (queued === 0) setIdle(thread!.id);
      close();
    } catch {
      setError("没有换运行时：线程可能已经变化");
    } finally {
      setBusy(false);
    }
  };
  const carryOn = async () => {
    setSending(true);
    try {
      await source.sendMessage(thread!.id, "接着做");
      setIdle(undefined);
    } finally {
      setSending(false);
    }
  };

  const factsKey = `${here?.id}:${asked?.runtimeId}`;
  const known = told.includes(factsKey) || source.threads().some(({ location }) => location.machineId === here?.id && location.runtimeId === asked?.runtimeId);
  const facts = asked && here && !known ? runtimeSetup(asked.runtimeId).profile?.(here.name, here.runtimes.find(({ id }) => id === asked.runtimeId)?.relaysQuestions) : undefined;
  const dialogs = thread && here && (
    <>
      {listed && (
        <Modal id="paused-switch-list" title="换个运行时" onClose={() => setListed(false)}
          footer={request => <Button testId="paused-switch-close" label="取消" variant="tertiary" onClick={request} />}>
          <div className="move-rows">
            {machines.flatMap(machine => visibleMachineRuntimes(machine).map(({ id }) => {
              const runtime = runtimeMeta(id).label;
              const why = machine.id !== here.id ? `线程在 ${here.name} 上，只能换这台的运行时` : id === thread.location.runtimeId ? "当前运行时" : undefined;
              return (
                <button key={`${machine.id}:${id}`} type="button" className="move-row" data-testid={`switch-row:${machine.id}:${id}`} disabled={why !== undefined}
                  onClick={() => { setListed(false); setAsked({ runtime, runtimeId: id }); }}>
                  <span>{machine.name} · {runtime}</span>
                  {why && <small>{why}</small>}
                </button>
              );
            }))}
          </div>
        </Modal>
      )}
      {asked && (
        <Modal id="paused-switch-dialog" title={facts ? `使用 ${asked.runtime}（实验性）` : `换成 ${asked.runtime}？`} onClose={close} busy={busy}
          footer={request => <>
            <Button testId="paused-switch-cancel" label="取消" variant="tertiary" disabled={busy} onClick={request} />
            <Button testId="paused-switch-confirm" label={facts ? `使用 ${asked.runtime}` : "切换"} busyLabel="正在切换…" variant="primary" busy={busy} onClick={() => confirm()} />
          </>}>
          <p>{thread.usagePause ? "这一轮不会再续跑；排队的消息会在新运行时上按顺序处理。" : `之后的消息由 ${asked.runtime} 处理。`}</p>
          {facts && (
            <>
              <p>把线程“{thread.title}”从 {thread.location.runtime} 换成 {asked.runtime}（在 {here.name} 上）。</p>
              <Bullets lines={facts} />
            </>
          )}
          {error && <p className="kit-error" role="alert">{error}</p>}
        </Modal>
      )}
    </>
  );

  return {
    open: () => setListed(true),
    ask: setAsked,
    dialogs,
    carryOn: thread && idle === thread.id && !thread.running && queued === 0 && (
      <div className="limit-queue">
        <ActionButton type="button" className="limit-chip limit-chip--button" data-testid="carry-on" disabled={sending} onClick={() => carryOn()}>
          {sending && <Spinner size={12} />}接着做
        </ActionButton>
      </div>
    ),
  };
}
