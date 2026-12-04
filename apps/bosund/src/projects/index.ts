// Project registry (BOS-210): register, validate and suggest the directories agents on this
// machine work in. An API for the daemon and the CLI to wire up; nothing here runs on its own.
// It implements #109's `ProjectRegistry` and exports the same names as #109's
// `apps/bosund/src/projects.ts` (`FileProjectRegistry`, `StaticProjectRegistry`, `addProject`,
// `listProjects`, `projectsPath`, `defaultProjectId`), so that file can become a re-export.
export {
  type DiscoverOptions,
  defaultIgnoreRoots,
  discoverProjects,
  type ProjectCandidate,
  recentSessionDirs,
  type SessionDir,
  type SessionRuntime,
} from "./discover.ts";
export { type GitInfo, normalizeRemote, readGit } from "./git.ts";
export {
  type AddResult,
  addProject,
  defaultProjectId,
  FileProjectRegistry,
  listProjects,
  PROJECT_ID,
  type Project,
  type ProjectRecord,
  type ProjectRegistry,
  projectsFile,
  projectsPath,
  readProjectsFile,
  type RegistryOptions,
  StaticProjectRegistry,
} from "./registry.ts";
export { expandHome, type PathCheck, type PathProblem, validateProjectPath, type ValidateOptions } from "./validate.ts";
