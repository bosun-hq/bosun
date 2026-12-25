import React, { useState } from "react";
import { Plus } from "lucide-react";
import {
  formatRelativeTime,
  isMachineOffline,
  projectPlaces,
  projectRemote,
  type BosunDataSource,
  type MachineId,
  type ProjectHome,
} from "@bosun/client-core";
import { AddRepositoryDialog, canAddRepository, canCloneOn } from "./AddRepositoryDialog.tsx";
import { useMachineRoster } from "../state/machine-roster.ts";

/** The project's repository on every machine, with a way to get it where it is missing. */
export function ProjectMachines({ source, home }: { source: BosunDataSource; home: ProjectHome }) {
  const [adding, setAdding] = useState<{ machineId?: MachineId; repository?: string } | null>(null);
  const connected = source.connection() === "connected";
  const machines = source.machines();
  const { active } = useMachineRoster(source);
  const remote = projectRemote(home.members, machines);
  const places = projectPlaces(home.members, active).filter(p => remote || p.projectId);
  const bound = places.some(p => p.projectId);

  return (
    <section className="bosun-project-machines" data-testid="project-machines" aria-labelledby="project-machines-title">
      <h2 id="project-machines-title" className="bosun-form-field__label">
        仓库
      </h2>
      {bound ? (
        <>
          <p className="bosun-project-context__note">{remote ?? "没有远程地址，只在这台机器上。"}</p>
          <ul>
            {places.map(({ machine, projectId }) => {
              const offline = isMachineOffline(machine, connected);
              const state = [
                projectId ? "已有仓库" : "没有这个仓库",
                offline ? `离线${machine.lastSeenAt ? `，最后同步 ${formatRelativeTime(machine.lastSeenAt)}` : ""}` : null,
              ];
              return (
                <li key={machine.id} data-testid={`project-machine:${machine.id}`}>
                  <span className={`status-dot${machine.online ? " status-dot--success" : ""}`} aria-hidden="true" />
                  <span className="bosun-folders__two">
                    <span className="truncate">{machine.name}</span>
                    <small>{state.filter(Boolean).join(" · ")}</small>
                  </span>
                  {!projectId && remote && connected && machine.online && canCloneOn(source, machine) && (
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      data-testid={`project-clone:${machine.id}`}
                      onClick={() => setAdding({ machineId: machine.id, repository: remote })}
                    >
                      克隆
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <>
          <p className="bosun-project-context__note">这个项目没有绑定目录。添加仓库后，新线程可以选择它。</p>
          {canAddRepository(source) && (
            <button type="button" className="btn btn--secondary" data-testid="project-add-repository" onClick={() => setAdding({})}>
              <Plus size={16} strokeWidth={1.8} aria-hidden="true" />
              添加仓库
            </button>
          )}
        </>
      )}
      {adding && <AddRepositoryDialog source={source} {...adding} onClose={() => setAdding(null)} onAdded={() => setAdding(null)} />}
    </section>
  );
}
