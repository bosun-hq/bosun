import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPickedHistoryPath, matchNativeHistoryProject, resolveNativeHistoryGroup } from "./project.ts";

test("keeps missing picked paths private through a surviving parent alias", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-native-project-"));
  try {
    const parent = join(await realpath(home), "projects");
    const alias = join(home, "projects-alias");
    await mkdir(parent);
    await symlink(parent, alias);
    const roots = [join(parent, "picked")];

    expect(isPickedHistoryPath(join(alias, "picked", "nested"), [], roots)).toBe(true);
    expect(isPickedHistoryPath(join(alias, "picked-other", "nested"), [], roots)).toBe(false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("matches the deepest canonical checkout and keeps sessions without a checkout unassigned", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-native-project-"));
  try {
    const env = { HOME: home, BOSUN_HOME: join(home, "state") };
    const outer = join(home, "work", "project");
    const inner = join(outer, "nested");
    const cwd = join(inner, "src");
    const neighbor = join(home, "work", "project-other");
    await Promise.all([cwd, neighbor, env.BOSUN_HOME].map(path => mkdir(path, { recursive: true })));
    const alias = join(home, "nested-alias");
    await symlink(inner, alias);
    const projects = [
      { id: "prj_outer", path: outer, name: "Outer" },
      { id: "prj_inner", path: alias, name: "Nested" },
      { id: "prj_state", path: env.BOSUN_HOME },
    ];
    expect(matchNativeHistoryProject(cwd, projects, env)).toEqual({
      id: "prj_inner", path: await realpath(inner), name: "Nested",
    });
    expect(matchNativeHistoryProject(join(alias, "src"), projects, env)?.id).toBe("prj_inner");
    expect(matchNativeHistoryProject(outer, projects, env)?.id).toBe("prj_outer");
    for (const unassigned of [null, "work/project", neighbor, env.BOSUN_HOME, join(outer, "gone")]) {
      expect(matchNativeHistoryProject(unassigned, projects, env)).toBeNull();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("uses verified worktree mappings ahead of registered ancestors and advertised candidates", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-native-project-"));
  try {
    const env = { HOME: home, BOSUN_HOME: join(home, "state") };
    const outer = join(home, "Worktrees");
    const workspace = join(outer, "linked-checkout");
    const cwd = join(workspace, "src");
    const parent = join(home, "canonical-project");
    await Promise.all([cwd, parent].map(path => mkdir(path, { recursive: true })));
    const parentProject = { id: "prj_parent", path: parent };
    const outerProject = { id: "prj_outer", path: outer };
    const worktrees = [{ path: workspace, project: parentProject.id }];
    const candidates = [
      { path: outer, candidate: "cand_outer" },
      { path: workspace, candidate: "cand_inner" },
    ];
    expect(resolveNativeHistoryGroup(cwd, [outerProject, parentProject], { env, worktrees, candidates }).group)
      .toEqual({ kind: "project", id: parentProject.id });
    expect(resolveNativeHistoryGroup(cwd, [], { env, worktrees, candidates }).group)
      .toEqual({ kind: "candidate", candidate: "cand_inner" });
    expect(resolveNativeHistoryGroup(cwd, [outerProject], { env, worktrees, candidates }).group)
      .toEqual({ kind: "project", id: outerProject.id });
    const owned = join(env.BOSUN_HOME, "worktrees", "owned");
    const ownedCwd = join(owned, "src");
    await mkdir(ownedCwd, { recursive: true });
    expect(resolveNativeHistoryGroup(ownedCwd, [parentProject], { env }).group).toEqual({ kind: "none" });
    expect(resolveNativeHistoryGroup(ownedCwd, [parentProject], { env, worktrees: [{ path: owned, project: parentProject.id }] }))
      .toMatchObject({ checkout: owned, group: { kind: "project", id: parentProject.id } });

    const caseAlias = join(home, "worktrees");
    const onCaseInsensitiveVolume = await realpath(caseAlias).then(() => true, () => false);
    expect(matchNativeHistoryProject(cwd, [{ ...outerProject, path: caseAlias }], env)?.id)
      .toBe(onCaseInsensitiveVolume ? outerProject.id : undefined);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
