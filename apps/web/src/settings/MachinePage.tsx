import React, { useState } from "react";
import { removalNote, type BosunDataSource, type InactiveMachine, type Machine, type WorkspaceCleanupAfter } from "@bosun/client-core";
import type { ChoiceOption } from "../components/FormControls.tsx";
import { Button, ErrorLine } from "../components/kit.tsx";
import { Icon } from "../components/Icon.tsx";
import { MachinePermissions } from "../components/MachinePermissions.tsx";
import { RemoveDialog, RenameDialog, UninstallDialog, useRemovals } from "./device-dialogs.tsx";
import { RestartService } from "./ThisComputer.tsx";
import { Row, Section, StateDot } from "./parts.tsx";
import { ReplacementQuestion } from "../components/ReplacementQuestion.tsx";
import { answerQuestion } from "../state/machine-replacements.ts";
import { replacementsOf, useMachineRoster } from "../state/machine-roster.ts";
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
export function MachinePage({ source, machine, onOpenProjects }: {
  source: BosunDataSource;
  machine: Machine;
  onOpenProjects?: () => void;
}) {
  const [dialog, setDialog] = useState<"rename" | "remove" | "uninstall">();
  const { removalOf, remove } = useRemovals(source);
  const removal = removalOf(machine.id);
  const { inactiveOf, hide, restore } = useMachineRoster(source);
  const old = inactiveOf(machine.id);
  const reachable = machine.online && !machine.presenceUnknown;
  const canHide = !machine.online && !machine.presenceUnknown && !old;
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
    {old && <OldMachine source={source} old={old} onRestore={() => restore(machine.id)} />}
    <ReplacementQuestion source={source} about={machine.id} />
    {machine.isLocal && !machine.online && !machine.presenceUnknown && <RestartService source={source} />}
    {onOpenProjects && (
      <Section title="工作区">
        <Row last label="工作区清理" detail="自动清理的时间和立即清理都在“项目与工作区”里。">
          <Button testId="settings-machine-cleanup-link" label="去设置" compact onClick={onOpenProjects} />
        </Row>
      </Section>
    )}
    <MachinePermissions source={source} machine={machine} />
    {(canHide || source.removeDevice) && <div className="set-divided">
      {canHide && (
        <Row last={!source.removeDevice} label="停用此离线设备" detail="从在线统计与额度视图中隐藏此旧设备，保留历史对话与用量，随时可恢复。">
          <Button testId="settings-machine-retire" label="停用并隐藏" compact onClick={() => hide(machine.id)} />
        </Row>
      )}
      {source.removeDevice && (
        <Row last label="移除这台机器" detail="签发撤销记录并轮换所有线程密钥。已发出的旧内容不会重新加密。"
          note={removal?.state === "failed" && <ErrorLine testId="settings-machine-remove-error">{removal.text}</ErrorLine>}>
          <Button testId="settings-machine-remove" label={removal?.state === "failed" && removal.retry ? "重试" : "移除…"} busyLabel="正在移除…"
            busy={removal?.state === "pending"} compact onClick={() => setDialog("remove")} />
        </Row>
      )}
    </div>}
    {machine.isLocal && source.uninstall && (
      <div className="set-divided">
        <Row last label="卸载 Bosun" detail="停止并移除这台电脑的后台服务，再由你把应用拖到废纸篓。会话和项目文件都会保留。">
          <Button testId="settings-uninstall" label="卸载…" compact onClick={() => setDialog("uninstall")} />
        </Row>
      </div>
    )}
    {dialog === "uninstall" && <UninstallDialog uninstall={source.uninstall!} onClose={close} />}
    {dialog === "rename" && <RenameDialog name={machine.rawName ?? machine.name} onClose={close} rename={name => source.renameMachine!(machine.id, name)} />}
    {dialog === "remove" && <RemoveDialog machine note={removalNote(source.subtasks(), machine.id)} name={machine.name} onClose={close} onConfirm={() => void remove(machine.id)} />}
  </>;
}

/** Why a machine is left out of the lists, and the way back when the user hid it. */
function OldMachine({ source, old, onRestore }: { source: BosunDataSource; old: InactiveMachine; onRestore: () => void }) {
  const joined = old.reason === "superseded" ? old.by.name : undefined;
  const unknown = old.machine.presenceUnknown;
  if (old.reason === "left") {
    return (
      <div className="set-old" data-testid="settings-machine-left-banner">
        <div>
          <b>这台电脑已经退出这个账号</b>
          <p>它的历史会话和用量都还在。它重新加入这个账号后会恢复显示，以后不用了可以移除。</p>
        </div>
      </div>
    );
  }
  return (
    <div className="set-old" data-testid={joined ? "settings-machine-superseded-banner" : "settings-machine-retired-banner"}>
      <div>
        <b>{joined ? `已归并至 ${joined}` : `此离线设备已停用并隐藏${unknown ? "（在线状态未知）" : ""}`}</b>
        <p>{joined
          ? `${replacementsOf(source).get(old.machine.id)?.sure ? `你确认过这是 ${joined} 重装前的注册。` : `该离线记录与 ${joined} 共享已校验的物理日志来源。`}它已从在线数量与实时额度中归并；历史对话与用量已保留，账号权限也没有撤销。`
          : unknown
            ? "当前无法确认该设备是否在线；它已从在线数量与实时额度中隐藏，历史对话与用量仍完整保留。"
            : "该设备不再计入在线数量或实时额度离线提示，历史对话与用量仍完整保留。"}</p>
      </div>
      {old.reason === "superseded" && <SplitMachine source={source} old={old} />}
      {!joined && <Button testId="settings-machine-restore" label="恢复显示" compact onClick={onRestore} />}
    </div>
  );
}

/** Takes back that two enrollments are one machine. */
export function SplitMachine({ source, old }: { source: BosunDataSource; old: Extract<InactiveMachine, { reason: "superseded" }> }) {
  const [state, setState] = useState<"busy" | "failed">();
  if (!source.canReplaceMachines?.()) return null;
  return <>
    <Button testId="settings-machine-split" label="不是同一台，恢复显示" busyLabel="正在保存…" compact busy={state === "busy"} onClick={() => {
      setState("busy");
      answerQuestion(source, old.machine.id, old.by.id, false).then(() => setState(undefined), () => setState("failed"));
    }} />
    {state === "failed" && <ErrorLine>没有保存成功，请重试。</ErrorLine>}
  </>;
}
