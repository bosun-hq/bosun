import React, { useState } from "react";
import {
  diskSize, projectRemovalFailure, projectRows, removeEntries, removeProjectLines,
  type BosunDataSource, type Machine, type ProjectRow, type RemovalFailure, type RemoveEntry, type ThreadId, type WorkspaceCleanupAfter,
} from "@bosun/client-core";
import { AddRepositoryDialog, canAddRepository } from "../components/AddRepositoryDialog.tsx";
import { ChoiceSelect } from "../components/FormControls.tsx";
import { Icon } from "../components/Icon.tsx";
import { Bullets, Button, ErrorLine, Modal, MoreMenu } from "../components/kit.tsx";
import { CLEANUP_CHOICES } from "./MachinePage.tsx";
import { ScratchSection } from "./ScratchSection.tsx";
import { MachineTabs, reachable, Row, Section } from "./parts.tsx";
import { WorkspaceList } from "./WorkspaceList.tsx";
import { machinesInUse } from "../state/machine-roster.ts";
import "../styles/settings.css";

/** 项目与工作区: the repositories the machines know, and the working trees and folders that threads left there. */
export function ProjectsPage({ source, machineId, onSelectMachine, onOpenThread }: {
  source: BosunDataSource; machineId: string | undefined; onSelectMachine: (id: string) => void; onOpenThread?: ((id: ThreadId) => void) | undefined;
}) {
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<{ name: string; entry: RemoveEntry }>();
  const machines = machinesInUse(source);
  const rows = projectRows(machines);
  const hosts = machines.filter(machine => machine.workspaceCleanup);
  const withScratch = source.machineTools ? machines.filter(machine => machine.supportsScratchDirectories) : [];
  const scratchOf = withScratch.find(machine => machine.id === machineId) ?? withScratch[0];
  const addable = canAddRepository(source);
  return (
    <div data-testid="settings-projects-page" className="bosun-settings-body">
      <Section title="项目" action={addable && (
        <Button testId="settings-add-project" label="添加项目" variant="primary" leading={<Icon name="plus" size={14} />} onClick={() => setAdding(true)} />
      )}>
        {rows.length === 0 && <p className="set-note" data-testid="settings-projects-empty">还没有项目</p>}
        {rows.map((row, index) => (
          <Row key={row.key} label={row.name} detail={row.machines.join(" · ")} last={index === rows.length - 1}>
            <Branches row={row} />
            {source.machineTools && removeEntries(row).length > 0 && (
              <MoreMenu testId={`project-menu:${row.key}`} label={`${row.name} 的更多操作`}
                items={removeEntries(row).map(entry => ({
                  id: `project-remove:${row.key}:${entry.id}`, label: entry.label, danger: true, onSelect: () => setRemoving({ name: row.name, entry }),
                }))} />
            )}
          </Row>
        ))}
      </Section>
      {hosts.length > 0 && (
        <Section title="工作区清理">
          {hosts.map(machine => (
            <React.Fragment key={machine.id}>
              <CleanupRow source={source} machine={machine} />
              <WorkspaceList source={source} machine={machine} onOpenThread={onOpenThread} />
            </React.Fragment>
          ))}
        </Section>
      )}
      {scratchOf && (
        <div className="set-section">
          <MachineTabs id="scratch-machine" machines={withScratch} value={scratchOf.id} onChange={onSelectMachine} />
          <ScratchSection key={scratchOf.id} source={source} machine={scratchOf} />
        </div>
      )}
      {adding && (
        <AddRepositoryDialog source={source} onClose={() => setAdding(false)} onAdded={() => setAdding(false)} />
      )}
      {removing && <RemoveProjectDialog source={source} name={removing.name} entry={removing.entry} onClose={() => setRemoving(undefined)} />}
    </div>
  );
}

/** The branch each machine is on. */
function Branches({ row }: { row: ProjectRow }) {
  const branches = [...new Set(row.registrations.flatMap(({ branch }) => branch ?? []))];
  return <>{branches.map(branch => <span key={branch} className="badge badge--neutral mono">{branch}</span>)}</>;
}

function CleanupRow({ source, machine }: { source: BosunDataSource; machine: Machine }) {
  const [chosen, setChosen] = useState<WorkspaceCleanupAfter>();
  const [cleaning, setCleaning] = useState<"sending" | "asked">();
  const [error, setError] = useState<string>();
  const change = async (after: WorkspaceCleanupAfter) => {
    setChosen(after);
    setError(undefined);
    try { await source.setWorkspaceCleanup(machine.id, after); }
    catch {
      setChosen(undefined);
      setError("清理设置未能保存，请重试。");
    }
  };
  const clean = async () => {
    setCleaning("sending");
    setError(undefined);
    try {
      await source.machineTools!.workspaceAction(machine.id, { action: "clean_completed" });
      setCleaning("asked");
    } catch {
      setCleaning(undefined);
      setError("清理未能发出，请重试。");
    }
  };
  const size = machine.workspaceBytes !== undefined && `占用 ${diskSize(machine.workspaceBytes)}`;
  const state = cleaning === "sending" ? "正在请求清理…" : cleaning === "asked" ? "已请求清理" : !reachable(machine) && "离线";
  return (
    <Row label={machine.name} detail={[size, state].filter(Boolean).join(" · ")} note={error && <ErrorLine testId="settings-workspace-error">{error}</ErrorLine>}>
      <ChoiceSelect<WorkspaceCleanupAfter> ariaLabel={`${machine.name} 的工作区清理`} testId={`settings-project-cleanup:${machine.id}`}
        disabled={!reachable(machine)} value={chosen ?? machine.workspaceCleanup!} options={CLEANUP_CHOICES.map(({ value, label }) => ({ value, label: value === "off" ? label : `${label}清理` }))} onChange={after => void change(after)} />
      {source.machineTools && (
        <MoreMenu testId={`workspace-clean:${machine.id}-menu`} label={`${machine.name} 的操作`} items={[{
          id: `workspace-clean:${machine.id}-completed`, label: "清理已完成的工作区", dim: !reachable(machine) || cleaning === "sending",
          onSelect: () => { if (reachable(machine) && cleaning !== "sending") void clean(); },
        }]} />
      )}
    </Row>
  );
}

function RemoveProjectDialog({ source, name, entry, onClose }: { source: BosunDataSource; name: string; entry: RemoveEntry; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<RemovalFailure>();
  const { machineId, project } = entry.registration;
  const machine = source.machines().find(candidate => candidate.id === machineId);
  const online = machine !== undefined && reachable(machine);
  const remove = async () => {
    setBusy(true);
    setFailure(undefined);
    try {
      await source.machineTools!.removeProject(machineId, project);
      onClose();
    } catch (error) {
      setFailure(projectRemovalFailure(error));
      setBusy(false);
    }
  };
  return (
    <Modal id="project-remove-dialog" title={`移除项目“${name}”？`} onClose={onClose} busy={busy}
      footer={request => <>
        <Button testId="project-remove-cancel" label={failure && !failure.retry ? "关闭" : "取消"} variant="tertiary" disabled={busy} onClick={request} />
        {(!failure || failure.retry) && (
          <Button testId="project-remove-confirm" label={!online ? "机器离线" : failure ? "重试移除" : "移除项目"} busyLabel="正在移除…" variant="danger-soft"
            busy={busy} disabled={!online} onClick={() => remove()} />
        )}
      </>}>
      <Bullets lines={removeProjectLines(entry.where)} />
      {failure && <ErrorLine testId="project-remove-error">{failure.text}</ErrorLine>}
    </Modal>
  );
}
