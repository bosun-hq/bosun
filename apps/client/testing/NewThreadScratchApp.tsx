// Headless: `nsh test NewThreadScratch.test.tsx`. Live-shaped new-thread page whose machines advertise (or not)
// `scratchThreads: true` (§5.2.1). Host params: `machines` = "scratch" (default, one advertising machine), "plain" (one
// machine without the capability) or "two" (a plain machine and an advertising one); `refuse=1` makes the writer answer a
// project-less creation `unsupported_op`; `projects=1` registers one project on the first machine.
import { host, mount } from "nsh";
import type { Project } from "../src/data/projects";
import type { Machine } from "../src/data/types";
import { FirstRun, healthyMachine } from "./firstRun";

const scratch: Machine = { ...healthyMachine, scratchThreads: true, ...(host.params.worktree && { worktreeWorkspace: true }) };
if (host.params.dsh) {
  scratch.runtimes = [...(scratch.runtimes ?? []), {
    id: "dsh", version: "fixture", login: "logged_in", accountCount: 1, limits: [],
    profiles: ["dsh_native_default"], models: [{ id: "dsh-1", label: "DSH 1", default: true }],
  }];
}
if (host.params.agy) {
  scratch.runtimes = [...(scratch.runtimes ?? []), {
    id: "agy", version: "1.5.25", login: "logged_in", healthy: true, accountCount: 1, limits: [],
    profiles: host.params.agy === "unavailable" ? [] : ["agy_native_default"],
    models: [{ id: "gemini-test", label: "Gemini Test", default: true }],
  }];
}
const kind = String(host.params.machines ?? "scratch");
const machines = kind === "plain" ? [healthyMachine] : kind === "two" ? [healthyMachine, { ...scratch, id: "dev", name: "dev-vm" }] : [scratch];
const projects: Project[] = host.params.projects
  ? [{ id: "prj_pay", machineId: "mini", name: "pay-gateway", remote: null, branch: null, lastUsedAt: 1,
      runtimes: ["Claude Code", "Codex", ...(host.params.dsh ? ["DSH" as const] : []), ...(host.params.agy ? ["Antigravity" as const] : [])] }]
  : [];

const change = host.params.change;
mount(() => <FirstRun sharers={!!host.params.sharers} machines={machines} projects={projects} refuse={!!host.params.refuse}
  {...((change === "project" || change === "machine" || change === "runtime" || change === "profile") && { profileChange: change })} />);
