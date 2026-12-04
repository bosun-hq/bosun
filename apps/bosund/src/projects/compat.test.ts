// The registry file is shared with #109's stand-in (`apps/bosund/src/projects.ts` at 77271c2). These
// tests pin the two-way compatibility until that file becomes a re-export of this module.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bosunPaths } from "../config.ts";
import { addProject, FileProjectRegistry, listProjects, type Project, projectsPath, StaticProjectRegistry } from "./index.ts";

/** #109's reader, verbatim (apps/bosund/src/projects.ts `read`, 77271c2): what #109's daemon and CLI
 * accept. A file this module writes must pass it. */
function read109(file: string): Project[] {
  const ID = /^prj_[a-z0-9_-]{1,60}$/;
  if (!existsSync(file)) return [];
  const value = JSON.parse(readFileSync(file, "utf8")) as { projects?: unknown };
  if (!Array.isArray(value.projects)) throw new Error("projects.json: `projects` must be an array");
  return value.projects.map((p: { id?: unknown; path?: unknown }, i) => {
    if (typeof p?.id !== "string" || !ID.test(p.id)) throw new Error(`projects.json: projects[${i}].id is not a project id`);
    if (typeof p.path !== "string" || !p.path.startsWith("/")) throw new Error(`projects.json: projects[${i}].path must be absolute`);
    return { id: p.id, path: p.path };
  });
}

/** #109's writer: `addProject` writes `{ projects }` with `{ id, path }` entries only. */
function write109(file: string, projects: Project[]): void {
  writeFileSync(file, `${JSON.stringify({ projects }, null, 2)}\n`, { mode: 0o600 });
}

let root: string;
let home: string;
let env: Record<string, string>;
let file: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-compat-")));
  home = join(root, "home");
  for (const d of ["pay-gateway", "berth", "My Project"]) mkdirSync(join(home, "work", d), { recursive: true });
  env = { HOME: home, BOSUN_HOME: join(home, ".bosun"), PATH: process.env.PATH ?? "" };
  mkdirSync(join(home, ".bosun"), { recursive: true, mode: 0o700 });
  file = projectsPath(bosunPaths(join(home, ".bosun")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("a file written by #109 loads here, with the optional fields defaulted", () => {
  write109(file, [
    { id: "prj_pay", path: join(home, "work", "pay-gateway") },
    { id: "prj_berth", path: join(home, "work", "berth") },
  ]);
  const reg = new FileProjectRegistry(file, { env });
  const path = join(home, "work", "pay-gateway");
  expect(reg.resolve("prj_pay")).toEqual({ id: "prj_pay", path });
  expect(reg.resolve(path)).toBeUndefined();
  expect(reg.resolve("prj_nope")).toBeUndefined();
  expect(reg.get("prj_berth")).toEqual({
    id: "prj_berth",
    path: join(home, "work", "berth"),
    name: "berth",
    remote: null,
    branch: null,
    addedAt: null,
    lastUsedAt: null,
    source: "manual",
  });
});

test("a file written here passes #109's reader with the same ids and paths", async () => {
  const reg = new FileProjectRegistry(file, { env, now: () => 1_000 });
  const a = await reg.add(join(home, "work", "pay-gateway"), { name: "Pay" });
  const b = await reg.add(join(home, "work", "berth"), { id: "prj_berth-main" });
  if (!a.ok || !b.ok) throw new Error("add failed");
  await reg.touch(a.project.id, 5_000);
  expect(read109(file)).toEqual([
    { id: "prj_pay-gateway", path: join(home, "work", "pay-gateway") },
    { id: "prj_berth-main", path: join(home, "work", "berth") },
  ]);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  expect(raw.version).toBe(1);
  expect(raw.projects[0]).toMatchObject({ name: "Pay", addedAt: 1_000, lastUsedAt: 5_000, source: "manual" });
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test("id and path are validated exactly as #109 does", () => {
  const bad = [
    [{ id: "prj_UPPER", path: "/x" }, "projects[0].id is not a project id"],
    [{ id: "berth", path: "/x" }, "projects[0].id is not a project id"],
    [{ id: `prj_${"a".repeat(61)}`, path: "/x" }, "projects[0].id is not a project id"],
    [{ id: "prj_ok", path: "relative/x" }, "projects[0].path must be absolute"],
    [{ id: "prj_ok" }, "projects[0].path must be absolute"],
  ] as const;
  for (const [entry, message] of bad) {
    writeFileSync(file, JSON.stringify({ projects: [entry] }));
    expect(() => read109(file)).toThrow(message);
    expect(() => new FileProjectRegistry(file, { env })).toThrow(message);
  }
  writeFileSync(file, JSON.stringify({ nope: [] }));
  expect(() => new FileProjectRegistry(file, { env })).toThrow("`projects` must be an array");
  // Optional fields of the wrong type do not make a file unreadable.
  writeFileSync(file, JSON.stringify({ projects: [{ id: "prj_x", path: "/x", name: 7, remote: false, lastUsedAt: "soon" }] }));
  expect(new FileProjectRegistry(file, { env }).get("prj_x")).toMatchObject({ name: "x", remote: null, lastUsedAt: null });
});

test("resolve re-reads on a miss, so a project added by #109's CLI is found without a restart", () => {
  write109(file, []);
  const reg = new FileProjectRegistry(file, { env });
  expect(reg.resolve("prj_pay")).toBeUndefined();
  write109(file, [{ id: "prj_pay", path: join(home, "work", "pay-gateway") }]);
  expect(reg.resolve("prj_pay")).toEqual({ id: "prj_pay", path: join(home, "work", "pay-gateway") });
});

test("changes re-read first and keep the other writer's entries and this module's fields", async () => {
  const reg = new FileProjectRegistry(file, { env, now: () => 1_000 });
  const pay = await reg.add(join(home, "work", "pay-gateway"));
  if (!pay.ok) throw new Error(pay.detail);
  // #109's CLI appends an entry, rewriting the file in its own format.
  const before = read109(file);
  write109(file, [...before, { id: "prj_berth", path: join(home, "work", "berth") }]);
  await reg.touch("prj_berth", 9_000);
  expect(read109(file).map((p) => p.id)).toEqual(["prj_pay-gateway", "prj_berth"]);
  expect(reg.list().map((p) => p.id)).toEqual(["prj_berth", "prj_pay-gateway"]);
});

test("addProject and listProjects behave as #109's (`bosun project add|list`)", async () => {
  const paths = bosunPaths(join(home, ".bosun"));
  const dir = join(home, "work", "My Project");
  expect(await addProject(paths, dir)).toEqual({ id: "prj_my-project", path: dir });
  expect(await addProject(paths, dir, "prj_other")).toEqual({ id: "prj_other", path: dir });
  expect(listProjects(paths)).toEqual([
    { id: "prj_my-project", path: dir },
    { id: "prj_other", path: dir },
  ]);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  await expect(addProject(paths, join(home, "missing"))).rejects.toThrow("not a directory");
  await expect(addProject(paths, dir, "Other")).rejects.toThrow("project id must look like prj_name");
  // A live project ID cannot be re-pointed to a different folder.
  mkdirSync(join(home, "elsewhere", "My Project"), { recursive: true });
  await expect(addProject(paths, join(home, "elsewhere", "My Project"))).rejects.toThrow("project id prj_my-project is taken; pass --id");
  await expect(addProject(paths, join(home, "elsewhere", "My Project"), "prj_my-project")).rejects.toThrow("project id is unavailable");
  expect(read109(file)[0]).toEqual({ id: "prj_my-project", path: dir });
  // The richer fields survive the #109-style add.
  const reg = new FileProjectRegistry(file, { env });
  await reg.rename("prj_other", "Other copy");
  await addProject(paths, dir, "prj_other");
  expect(new FileProjectRegistry(file, { env }).get("prj_other")?.name).toBe("Other copy");
});

test("ids: defaulted from the directory name; a taken one gets a suffix; a live id stays bound to its root", async () => {
  const reg = new FileProjectRegistry(file, { env });
  mkdirSync(join(home, "other", "berth"), { recursive: true });
  const a = await reg.add(join(home, "work", "berth"));
  const b = await reg.add(join(home, "other", "berth"));
  expect(a.ok && a.project.id).toBe("prj_berth");
  expect(b.ok && b.project.id).toBe("prj_berth-2");
  expect(await reg.add(join(home, "work", "berth"), { id: "Berth" })).toMatchObject({ ok: false, reason: "invalid_id" });
  const moved = await reg.add(join(home, "work", "pay-gateway"), { id: "prj_berth" });
  expect(moved).toMatchObject({ ok: false, reason: "invalid_id" });
  expect(new StaticProjectRegistry([{ id: "prj_test", path: "/x" }]).resolve("prj_test")).toEqual({ id: "prj_test", path: "/x" });
});
