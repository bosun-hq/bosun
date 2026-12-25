import React, { useState } from "react";
import { removalNote, type BosunDataSource, type Machine, type WorkspaceCleanupAfter } from "@bosun/client-core";
import { ChoiceSelect, type ChoiceOption } from "../components/FormControls.tsx";
import { Button, ErrorLine } from "../components/kit.tsx";
import { Icon } from "../components/Icon.tsx";
import { MachinePermissions } from "../components/MachinePermissions.tsx";
import { RemoveDialog, RenameDialog, useRemovals } from "./device-dialogs.tsx";
import { RestartService } from "./ThisComputer.tsx";
import { Row, Section, StateDot } from "./parts.tsx";
import "../styles/settings.css";

export const CLEANUP_CHOICES: readonly ChoiceOption<WorkspaceCleanupAfter>[] = [
  { value: "off", label: "不自动清理" },
  { value: "1h", label: "1 小时后" },
  { value: "2h", label: "2 小时后" },
  { value: "6h", label: "6 小时后" },
  { value: "24h", label: "24 小时后" },
];

const machineGlyph = (machine: Machine) => machine.os === "Linux" ? "server-thin" : /mini/i.test(machine.name) ? "mini" : "notebook";

/** One machine: its name and state, what other machines may do there, and removing it from the account. */
export function MachinePage({ source, machine }: { source: BosunDataSource; machine: Machine }) {
  const [dialog, setDialog] = useState<"rename" | "remove">();
  const { removalOf, remove } = useRemovals(source);
  const removal = removalOf(machine.id);
  const reachable = machine.online && !machine.presenceUnknown;
  const close = () => setDialog(undefined);
  return <>
    <header className="set-machine">
      <span><Icon name={machineGlyph(machine)} size={24} /></span>
      <div>
        <h2 data-testid="settings-machine-name">{machine.name}</h2>
        <p data-testid="settings-machine-status">
          <StateDot on={reachable} />
          {[machine.isLocal && "本机", !machine.presenceUnknown && (machine.online ? "在线" : "离线"),
            machine.lastSeen && `最后通信${machine.lastSeen}`, machine.os].filter(Boolean).join(" · ")}
        </p>
      </div>
      {source.renameMachine && (
        <Button testId="settings-machine-rename" label="重命名" variant="tertiary" compact disabled={!reachable} onClick={() => setDialog("rename")} />
      )}
    </header>
    {machine.isLocal && !machine.online && !machine.presenceUnknown && <RestartService source={source} />}
    <WorkspaceCleanup key={machine.id} source={source} machine={machine} />
    <MachinePermissions source={source} machine={machine} />
    {source.removeDevice && (
      <div className="set-divided">
        <Row last label="移除这台机器" detail="签发撤销记录并轮换所有线程密钥。已发出的旧内容不会重新加密。"
          note={removal?.state === "failed" && <ErrorLine testId="settings-machine-remove-error">{removal.text}</ErrorLine>}>
          <Button testId="settings-machine-remove" label={removal?.state === "failed" && removal.retry ? "重试" : "移除…"} busyLabel="正在移除…"
            busy={removal?.state === "pending"} compact onClick={() => setDialog("remove")} />
        </Row>
      </div>
    )}
    {dialog === "rename" && <RenameDialog name={machine.name} onClose={close} rename={name => source.renameMachine!(machine.id, name)} />}
    {dialog === "remove" && <RemoveDialog machine note={removalNote(source.subtasks(), machine.id)} name={machine.name} onClose={close} onConfirm={() => void remove(machine.id)} />}
  </>;
}

function WorkspaceCleanup({ source, machine }: { source: BosunDataSource; machine: Machine }) {
  const [saving, setSaving] = useState<WorkspaceCleanupAfter>();
  const [failed, setFailed] = useState(false);
  const change = async (after: WorkspaceCleanupAfter) => {
    setSaving(after);
    setFailed(false);
    try { await source.setWorkspaceCleanup(machine.id, after); }
    catch { setFailed(true); }
    finally { setSaving(undefined); }
  };
  return (
    <Section title="工作区">
      <Row last label="自动清理隔离工作区" detail="自动清理已完成线程留下的隔离工作树。">
        <ChoiceSelect<WorkspaceCleanupAfter> ariaLabel="自动清理隔离工作区" testId="settings-workspace-cleanup"
          disabled={!machine.online || saving !== undefined} value={saving ?? machine.workspaceCleanup ?? "24h"} options={CLEANUP_CHOICES}
          onChange={after => void change(after)} />
      </Row>
      {failed && <ErrorLine>未能保存，请重试。</ErrorLine>}
    </Section>
  );
}
