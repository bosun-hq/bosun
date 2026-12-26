import React, { useReducer, useState } from "react";
import type { BosunDataSource } from "@bosun/client-core";
import { Bullets, Button, ErrorLine, Field, Modal } from "../components/kit.tsx";
import { runRemoval, type RemovalState } from "./removal.ts";

/** Removal states outlive the page, so that leaving it and coming back keeps a warning. */
const removals = new WeakMap<BosunDataSource, Map<string, RemovalState>>();

export function useRemovals(source: BosunDataSource) {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  let states = removals.get(source);
  if (!states) removals.set(source, (states = new Map()));
  const known = states;
  return {
    removalOf: (device: string) => known.get(device),
    remove: (device: string) => runRemoval({
      remove: () => source.removeDevice!(device),
      current: () => known.get(device),
      set: state => { known.set(device, state); redraw(); },
    }),
  };
}

/** Closes and starts the removal once the person confirms. */
export function RemoveDialog({ name, machine, note, onConfirm, onClose }: { name: string; machine: boolean; note?: string | undefined; onConfirm: () => void; onClose: () => void }) {
  return (
    <Modal id="settings-remove-dialog" title={`移除 ${name}？`} onClose={onClose}
      footer={request => <>
        <Button testId="settings-remove-cancel" label="取消" variant="tertiary" onClick={request} />
        <Button testId="settings-remove-confirm" label={`移除 ${name}`} variant="danger-soft" onClick={() => { onClose(); onConfirm(); }} />
      </>}>
      <Bullets lines={[
        `${name} 将立即断开，之后的新内容它无法解密`,
        "它已经下载的旧内容不会被重新加密",
        machine ? "它写入的线程将变为只读" : undefined,
        "相关会话密钥会自动轮换",
        note,
      ]} />
    </Modal>
  );
}

export function UninstallDialog({ uninstall, onClose }: { uninstall: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const confirm = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      await uninstall();
    } catch (reason) {
      setBusy(false);
      setFailed(`后台服务没有移除：${reason instanceof Error ? reason.message : "请重试。"}`);
    }
  };
  return (
    <Modal id="settings-uninstall-dialog" title="卸载 Bosun？" onClose={onClose} busy={busy}
      footer={request => <>
        <Button testId="settings-uninstall-cancel" label="取消" variant="tertiary" disabled={busy} onClick={request} />
        <Button testId="settings-uninstall-confirm" label={failed ? "重试" : "移除服务并退出"} busyLabel="正在移除…" busy={busy} variant="danger-soft" onClick={confirm} />
      </>}>
      <Bullets lines={[
        "后台服务会停止，正在进行的回复会中断，其他设备不能再给这台电脑派任务",
        "Bosun 会退出，并在访达里显示应用，把它拖到废纸篓就完成了",
        "会话和设置留在“个人”文件夹的 .bosun 里，你的项目文件不受影响",
      ]} />
      {failed && <ErrorLine testId="settings-uninstall-error">{failed}</ErrorLine>}
    </Modal>
  );
}

export function RenameDialog({ name, rename, onClose }: { name: string; rename: (name: string) => Promise<void>; onClose: () => void }) {
  const [value, setValue] = useState(name);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const next = value.trim();
  const ready = !busy && next !== "" && next !== name;
  const save = async () => {
    if (!ready) return;
    setBusy(true);
    setFailed(undefined);
    try {
      await rename(next);
      onClose();
    } catch (error) {
      setFailed(error instanceof Error && error.message ? error.message : "名称未能保存，请重试。");
      setBusy(false);
    }
  };
  return (
    <Modal id="settings-rename-dialog" title="重命名" onClose={onClose} busy={busy} dirty={next !== name} discardTitle="放弃修改?"
      footer={request => <>
        <Button testId="settings-rename-cancel" label="取消" variant="tertiary" disabled={busy} onClick={request} />
        <Button testId="settings-rename-save" label="保存" busyLabel="正在保存…" variant="primary" busy={busy} disabled={!ready} onClick={() => save()} />
      </>}>
      <Field id="settings-rename-input" label="名称" autoFocus value={value} onChange={setValue} onSubmit={() => void save()} disabled={busy} />
      {failed && <ErrorLine>{failed}</ErrorLine>}
    </Modal>
  );
}
