// The daemon, CLI and local tools share a single project registry and cross-process writer.
export { addProject, defaultProjectId, FileProjectRegistry, listProjects, projectsPath, StaticProjectRegistry,
  type Project, type ProjectRegistry } from "./projects/registry.ts";
