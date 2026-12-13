import type { Project, ProjectFolderPort, ProjectSource } from "../../src/data/projects";

export function withFolders(source: ProjectSource) {
  const registered: Project[] = [];
  const folders: ProjectFolderPort = {
    async list(machine, navigation) {
      const root = { folder: machine, names: ["Desktop", "Documents", "Downloads"], more: false, canAdd: false };
      if (!navigation) return root;
      if (!("child" in navigation)) throw new Error("unexpected navigation");
      if (navigation.folder === machine && navigation.child === 2) throw { code: "not_readable" };
      if (navigation.folder === machine) return { ...root, folder: machine + "-sub", names: ["bosun", "测试项目"], canAdd: true };
      if (navigation.folder !== machine + "-sub") throw new Error("wrong machine");
      return { ...root, folder: machine + "-project", names: [], canAdd: true };
    },
    async add(machineId, folder, name) {
      if (!folder.startsWith(machineId + "-")) throw new Error("wrong machine");
      const project: Project = { machineId, name, id: "prj_browsed", runtimes: machineId === "mac-mini" ? ["Claude Code", "DSH"] : ["Codex"], remote: null, branch: null, lastUsedAt: null };
      registered.push(project);
      return project;
    },
  };
  const projects = source.projects.bind(source);
  source.projects = async () => [...await projects(), ...registered];
  source.folders = folders;
}
