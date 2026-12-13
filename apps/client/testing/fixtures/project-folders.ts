import type { Project, ProjectFolderPort, ProjectSource } from "../../src/data/projects";

export function withFolders(source: ProjectSource, candidateMachine = "mac-mini") {
  const registered: Project[] = [];
  const folders: ProjectFolderPort = {
    async list(machine, navigation) {
      const root = { folder: machine, names: ["Desktop", "Documents", "Downloads"], more: false, canAdd: false };
      if (!navigation) return root;
      if (!("child" in navigation)) throw new Error("unexpected navigation");
      if (navigation.folder === machine && navigation.child === 2) throw { code: "not_readable" };
      if (navigation.folder === machine) return { ...root, folder: machine + "-sub", names: ["bosun", "测试项目", "restricted"], canAdd: true };
      if (navigation.folder !== machine + "-sub") throw new Error("wrong machine");
      return { ...root, folder: machine + "-project", names: [], canAdd: navigation.child !== 2 };
    },
    async add(machineId, folder, name) {
      if (folder !== machineId + (name === "Desktop" || name === "Documents" ? "-sub" : "-project")) throw new Error("wrong folder");
      if (registered.some(p => p.machineId === machineId && p.name === name)) throw new Error("duplicate add");
      const project: Project = { machineId, name, id: "prj_browsed", runtimes: machineId === "mac-mini" ? ["Claude Code", "DSH"] : ["Codex"], remote: null, branch: null, lastUsedAt: null };
      registered.push(project);
      return project;
    },
  };
  const projects = source.projects.bind(source);
  source.projects = async () => [...await projects(), ...registered];
  const discovered = source.discovered?.bind(source);
  const candidates = ["bosun", "restricted"].map(name => ({ machineId: candidateMachine, path: "~/Desktop/" + name, name }));
  source.discovered = async () => [...(await discovered?.() ?? []),
    ...candidates.filter(item => !registered.some(p => p.machineId === item.machineId && p.name === item.name))];
  source.addDiscovered ??= async (machine, path) => {
    const candidate = candidates.find(item => item.machineId === machine && item.path === path);
    if (!candidate) return { ok: false, reason: "gone" };
    return { ok: true, project: await folders.add(machine, machine + "-project", candidate.name) };
  };
  source.folders = folders;
}
