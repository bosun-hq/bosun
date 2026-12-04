// The sidebar's 新建项目 on a live-shaped source. `host.params`: `two` (a second machine with its own candidate),
// `offline` (the machines report themselves offline), `unknown` (their presence is not known yet), `fail` (the machine refuses `project_add` with that reason).
// 选择文件夹 (#738) exists only with a fake desktop picker: `folder` = the machine whose verified challenge it answers
// (`none`: no endpoint), `pick` = `ok` | `cancel` | `duplicate` | `throws` | the daemon's refusal reason, `existing` (a
// project `picked` is already registered on mini). `folder-picked` lists the machines a pick was started for.
// Keys as in firstRun.tsx (alt+e: no candidates, alt+f: the read fails, alt+r: back to normal).
import { host, mount, signal, Text } from "nsh";
import type { AddProjectError, Project } from "../src/data/projects";
import type { Machine } from "../src/data/types";
import { FirstRun, healthyMachine } from "./firstRun";

mount(() => {
  const down = !!host.params.offline || !!host.params.unknown;
  const unknown = host.params.unknown ? { presenceUnknown: true } : {};
  const mini: Machine = { ...healthyMachine, online: !down, ...unknown };
  const dock: Machine = { ...healthyMachine, id: "dock", name: "Dock", online: !down, ...unknown };
  const picked = signal<string[]>([]);
  const existing: Project = { id: "prj_picked", machineId: "mini", name: "picked", remote: null, branch: null, runtimes: [], lastUsedAt: null };
  const folder = host.params.folder as string | undefined;
  return <>
    <FirstRun machines={host.params.two ? [mini, dock] : [mini]}
      projects={host.params.existing ? [existing] : undefined}
      moreFound={host.params.two ? [{ machineId: "dock", name: "pay-core", path: "~/code/pay-core" }] : undefined}
      addFails={host.params.fail as AddProjectError | undefined}
      localFolder={folder ? {
        local: folder === "none" ? undefined : folder,
        pick: (host.params.pick ?? "ok") as "ok",
        onPick: machine => picked.update(list => [...list, machine]),
      } : undefined} />
    <Text testID="folder-picked">{`picked-on:${picked().join(",")}`}</Text>
  </>;
});
