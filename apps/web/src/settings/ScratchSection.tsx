import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  scratchAction, scratchAtLimit, scratchRemovalFailure, scratchSizeText, SCRATCH_STATE_TEXT,
  type BosunDataSource, type Machine, type RemovalFailure, type ScratchDirectory, type ThreadId,
} from "@bosun/client-core";
import { Bullets, Button, ErrorLine, Modal, MoreMenu, Waiting } from "../components/kit.tsx";
import { reachable, Section } from "./parts.tsx";

/** A removal can take a while. The machine is asked again after 4 seconds, then ever later, and not for ever. */
const FIRST_WAIT_MS = 4000;
const LAST_WAIT_MS = 60_000;
const MAX_CHECKS = 12;

/** 临时目录: the folders of threads without a project, and deleting one for good. */
export function ScratchSection({ source, machine }: { source: BosunDataSource; machine: Machine }) {
  const tools = source.machineTools!;
  const [rows, setRows] = useState<readonly ScratchDirectory[]>();
  const [failed, setFailed] = useState(false);
  const [checks, setChecks] = useState(0);
  const [target, setTarget] = useState<ScratchDirectory>();
  const [removing, setRemoving] = useState<ThreadId>();
  const [failure, setFailure] = useState<RemovalFailure>();
  const online = reachable(machine);
  const asked = useRef(0);
  const read = useCallback(async () => {
    const mine = ++asked.current;
    try {
      const next = await tools.scratchDirectories(machine.id);
      if (mine !== asked.current) return;
      setRows(next);
      setFailed(false);
    } catch {
      if (mine === asked.current) setFailed(true);
    }
  }, [tools, machine.id]);
  useEffect(() => {
    if (online) void read();
    return () => { asked.current++; };
  }, [online, read]);
  const unfinished = online && rows?.some(row => row.state === "removing") === true;
  const stalled = unfinished && checks >= MAX_CHECKS;
  useEffect(() => {
    if (!unfinished) { setChecks(0); return; }
    if (checks >= MAX_CHECKS) return;
    const timer = setTimeout(() => void read().then(() => setChecks(checks + 1)), Math.min(LAST_WAIT_MS, FIRST_WAIT_MS * 2 ** checks));
    return () => clearTimeout(timer);
  }, [unfinished, checks, read]);

  const name = (thread: ThreadId) => source.threads().find(entry => entry.id === thread)?.title ?? "未同步的线程";
  const remove = async (row: ScratchDirectory) => {
    setRemoving(row.thread);
    setFailure(undefined);
    try {
      await tools.removeScratchDirectory(machine.id, row.thread);
      setRows(prev => prev?.filter(entry => entry.thread !== row.thread));
      setTarget(undefined);
    } catch (error) { setFailure(scratchRemovalFailure(error)); }
    setRemoving(undefined);
    void read();
  };
  const retry = <Button testId="scratch-retry" label="重试" variant="tertiary" compact onClick={() => read()} />;
  return (
    <Section title="临时目录" action={stalled && <Button testId="scratch-refresh" label="刷新" variant="tertiary" compact onClick={() => { setChecks(0); return read(); }} />}>
      {!online ? <p className="set-note" data-testid="scratch-offline">机器离线，暂时无法读取。</p>
        : !rows ? failed
          ? <div className="set-failed"><ErrorLine testId="scratch-error">无法读取临时目录。</ErrorLine>{retry}</div>
          : <p className="set-note" data-testid="scratch-loading"><Waiting>正在读取…</Waiting></p>
        : <>
          {rows.length === 0 && <p className="set-note" data-testid="scratch-empty">没有临时目录</p>}
          {rows.map(row => {
            const action = scratchAction(row.state, removing === row.thread);
            const size = scratchSizeText(row.bytes);
            return (
              <div key={row.thread} className="set-scratch" data-testid={`scratch-row:${row.thread}`}>
                <b>{name(row.thread)}</b>
                <span aria-label={scratchAtLimit(row.bytes) ? `至少 ${size.slice(2)}` : size}>{size}</span>
                <span data-state>{SCRATCH_STATE_TEXT[row.state]}</span>
                <MoreMenu testId={`scratch-menu:${row.thread}`} label={`${name(row.thread)} 的更多操作`} items={[{
                  id: `scratch-remove:${row.thread}`, label: action.label, danger: action.enabled, dim: !action.enabled,
                  onSelect: () => { if (action.enabled) { setFailure(undefined); setTarget(row); } },
                }]} />
              </div>
            );
          })}
          {failed && <div className="set-failed"><ErrorLine testId="scratch-error">无法刷新临时目录。</ErrorLine>{retry}</div>}
        </>}
      {target && (
        <Modal id="scratch-remove-dialog" title={`永久移除“${name(target.thread)}”的临时目录？`} busy={removing !== undefined} onClose={() => setTarget(undefined)}
          footer={request => <>
            <Button testId="scratch-remove-cancel" label={failure && !failure.retry ? "关闭" : "取消"} variant="tertiary" disabled={removing !== undefined} onClick={request} />
            {(!failure || failure.retry) && (
              <Button testId="scratch-remove-confirm" label={!online ? "机器离线" : failure ? "重试移除" : "移除文件"} busyLabel="正在移除…" variant="danger-soft"
                busy={removing !== undefined} disabled={!online} onClick={() => remove(target)} />
            )}
          </>}>
          <Bullets lines={[`这会永久删除 ${machine.name} 上该线程临时目录里的所有文件，无法恢复`, "线程和聊天记录会保留，但不能再向它派新任务"]} />
          {failure && <ErrorLine testId="scratch-remove-error">{failure.text}</ErrorLine>}
        </Modal>
      )}
    </Section>
  );
}
