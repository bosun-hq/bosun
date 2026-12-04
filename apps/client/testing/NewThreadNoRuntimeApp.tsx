// Headless: `nsh test NewThreadFirstRun.test.tsx`. Two machines, neither with a runtime a thread could
// start with: "Bare" reports no runtime at all (a signed-out CLI still counts, #788), "Failing" has Codex failing its probe. Each has a
// registered project the way live inventory reports it (every runtime the machine lists as signed in).
import { mount } from "nsh";
import { FirstRun } from "./firstRun";
import type { Project } from "../src/data/projects";
import type { Machine } from "../src/data/types";

const machines: Machine[] = [
  { id: "out", name: "Bare", online: true, lastSeen: "", runtimes: [] },
  { id: "bad", name: "Failing", online: true, lastSeen: "", runtimes: [
    { id: "codex", version: "0.172.0", login: "logged_in", accountCount: 1, healthy: false, limits: [] },
  ] },
];
const projects: Project[] = [
  { id: "prj_quiet", machineId: "out", name: "quiet", remote: null, branch: null, runtimes: [], lastUsedAt: null },
  { id: "prj_broken", machineId: "bad", name: "broken", remote: null, branch: null, runtimes: ["Codex"], lastUsedAt: null },
];

mount(() => <FirstRun machines={machines} projects={projects} />);
