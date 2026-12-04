import type { MachineId } from "../../src/data/types";
import type { AddProjectResult, DiscoveredProject, Project, ProjectSource } from "../../src/data/projects";

/** bosund's `defaultProjectId` (apps/bosund/src/projects/registry.ts). */
export function defaultProjectId(path: string): string {
  const slug = (path.split("/").pop() ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return `prj_${slug || "project"}`;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Seed projects: the Main.dc.html picker and the plan §7.6 example. Made up. */
export function seedProjects(now: number): Project[] {
  return [
    { id: "prj_pay-gateway", machineId: "mac-mini", name: "pay-gateway", path: "~/work/pay-gateway", remote: "github.com/acme/pay-gateway", branch: "main", runtimes: ["Claude Code", "DSH"], lastUsedAt: now - 4 * MIN },
    { id: "prj_pay-core", machineId: "dev-vm", name: "pay-core", path: "~/src/pay-core", remote: "github.com/acme/pay-core", branch: "main", runtimes: ["Codex"], lastUsedAt: now - 55 * MIN },
    { id: "prj_berth", machineId: "mac-mini", name: "berth", path: "~/Desktop/project/berth", remote: "github.com/acme/app", branch: "worker-split", runtimes: ["Claude Code", "DSH"], lastUsedAt: now - 20 * MIN },
    { id: "prj_berth", machineId: "dev-vm", name: "berth", path: "~/src/berth", remote: "github.com/acme/app", branch: "main", runtimes: ["Codex"], lastUsedAt: now - 2 * DAY },
    { id: "prj_platform-web", machineId: "mbp", name: "platform-web", path: "~/work/acme/platform-web", remote: "github.com/acme/platform-web", branch: "deps", runtimes: ["Claude Code", "Codex"], lastUsedAt: now - 3 * DAY },
    { id: "prj_bosun", machineId: "mac-mini", name: "bosun", path: "~/Desktop/project/bosun", remote: "github.com/acme/tool", branch: "main", runtimes: ["Claude Code", "DSH"], lastUsedAt: now - 6 * DAY },
    { id: "prj_fish", machineId: "dev-vm", name: "fish", path: "/home/dev/39/fish", remote: null, branch: null, runtimes: ["Codex"], lastUsedAt: null },
  ];
}

/** Directories that exist on each fake machine (what bosund's validation would find). */
const FAKE_DIRS: Record<MachineId, string[]> = {
  "mac-mini": ["~/work/notes", "~/Desktop/project/relay-bench", "~/Desktop/project/berth", "~/Desktop/project/fish", "~/Desktop/project/honk"],
  "dev-vm": ["/srv/agents/pay-ops", "~/src/berth"],
  mbp: [],
};

const FAKE_FILES = new Set(["~/work/notes/todo.md"]);
const BROAD = new Set(["/", "~", "~/", "/Users", "/home"]);

export type FakeProjectOptions = { now?: () => number; offline?: MachineId[] };

export class FakeProjectSource implements ProjectSource {
  private list: Project[];
  private readonly now: () => number;
  private readonly offline: Set<MachineId>;

  constructor(options: FakeProjectOptions = {}) {
    this.now = options.now ?? Date.now;
    this.list = seedProjects(this.now());
    this.offline = new Set(options.offline ?? ["mbp"]);
  }

  async projects(): Promise<Project[]> {
    return this.list.map((p) => ({ ...p, runtimes: [...p.runtimes] }));
  }

  async discovered(): Promise<DiscoveredProject[]> {
    return [
      { machineId: "mac-mini", name: "fish", path: "~/Desktop/project/fish" },
      { machineId: "mac-mini", name: "honk", path: "~/Desktop/project/honk" },
    ].filter(found => !this.list.some(p => p.machineId === found.machineId && p.path === found.path));
  }

  async addProject(machineId: MachineId, input: string): Promise<AddProjectResult> {
    const path = input.trim().replace(/\/+$/, "") || (input.trim() ? "/" : "");
    if (!path) return { ok: false, reason: "empty" };
    if (this.offline.has(machineId)) return { ok: false, reason: "machine_offline" };
    if (!path.startsWith("/") && !path.startsWith("~")) return { ok: false, reason: "not_absolute" };
    if (BROAD.has(path)) return { ok: false, reason: "too_broad" };
    if (FAKE_FILES.has(path)) return { ok: false, reason: "not_directory" };
    if (this.list.some((p) => p.machineId === machineId && p.path === path)) return { ok: false, reason: "duplicate" };
    if (!(FAKE_DIRS[machineId] ?? []).includes(path)) return { ok: false, reason: "not_found" };
    const name = path.split("/").pop() ?? path;
    const taken = new Set(this.list.filter((p) => p.machineId === machineId).map((p) => p.id));
    let id = defaultProjectId(path);
    for (let n = 2; taken.has(id); n++) id = `${defaultProjectId(path)}-${n}`;
    const sameRepo = this.list.find((p) => p.name === name && p.remote);
    const project: Project = {
      id,
      machineId,
      name,
      path,
      remote: sameRepo?.remote ?? null,
      branch: sameRepo ? "main" : null,
      runtimes: machineId === "dev-vm" ? ["Codex"] : ["Claude Code"],
      lastUsedAt: this.now(),
    };
    this.list = [...this.list, project];
    return { ok: true, project: { ...project } };
  }
}
