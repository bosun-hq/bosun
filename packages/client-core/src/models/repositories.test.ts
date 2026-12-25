import { describe, expect, it } from "bun:test";
import type { Machine, ThreadSummary } from "../types.ts";
import { cloneUrls, defaultMachine, isMachineOffline, lastMachineOf, parseCloneAddress, projectPlaces, projectRemote } from "./repositories.ts";

describe("parseCloneAddress", () => {
  it("reads https and ssh addresses", () => {
    expect(parseCloneAddress(" https://github.com/Acme/App.git ")).toEqual({
      url: "https://github.com/Acme/App.git",
      repository: "github.com/acme/app",
      name: "App",
    });
    expect(parseCloneAddress("git@github.com:acme/app.git")).toMatchObject({
      url: "ssh://git@github.com/acme/app.git",
      repository: "github.com/acme/app",
    });
    for (const url of Object.values(cloneUrls("github.com/acme/app"))) {
      expect(parseCloneAddress(url)?.repository).toBe("github.com/acme/app");
    }
  });

  it("keeps an address with an alias of the SSH configuration as it was typed", () => {
    expect(parseCloneAddress("git@github-work:acme/app.git")).toMatchObject({ url: "git@github-work:acme/app.git", name: "app" });
    expect(parseCloneAddress("My_Work:acme/app.git")).toMatchObject({ url: "My_Work:acme/app.git", name: "app" });
    expect(parseCloneAddress("ssh://git@my_work/acme/app")).toMatchObject({ url: "ssh://git@my_work/acme/app", name: "app" });
    expect(parseCloneAddress("git@github.com-work:acme/app.git")?.name).toBe("app");
    for (const address of ["-work:acme/app", "git@-work:acme/app", "C:\\code\\app", "localhost:3000", "ext::sh/x"]) {
      expect(parseCloneAddress(address)).toBeNull();
    }
  });

  it("refuses credentials, other protocols and paths", () => {
    for (const address of [
      "https://user:secret@github.com/a/b",
      "https://token@github.com/a/b",
      "https://github.com/a/b?token=x",
      "http://github.com/a/b",
      "file:///etc",
      "/srv/repo",
      "https://github.com",
      "ext::sh -c id",
      "",
    ]) {
      expect(parseCloneAddress(address)).toBeNull();
    }
  });
});

describe("machines of a project", () => {
  const machine = (id: string, over: Partial<Machine> = {}, repo = true): Machine => ({
    id,
    name: id,
    os: "macOS",
    online: true,
    lastSeen: "",
    runtimes: [{ id: "claude", login: "logged_in", healthy: true, version: "1", limits: [] }] as unknown as Machine["runtimes"],
    projects: repo ? [{ id: `prj_${id}`, name: "app", path: "", remote: "github.com/acme/app" }] : [],
    ...over,
  });
  const membersOf = (machines: Machine[]) => machines.flatMap(m => m.projects.map(p => ({ machineId: m.id, projectId: p.id })));
  const pick = (machines: Machine[], lastUsed?: string) => defaultMachine(membersOf(machines), machines, lastUsed)?.id;

  it("starts on a machine that can run the work, then on the last used one, then on the local one", () => {
    const all = [machine("a"), machine("b"), machine("local", { isLocal: true })];
    expect(pick(all)).toBe("local");
    expect(pick(all, "b")).toBe("b");
    expect(pick([machine("a"), machine("b", { online: false })], "b")).toBe("a");
    expect(pick([machine("a"), machine("b", {}, false)], "b")).toBe("a");
    expect(pick([machine("a"), machine("b", { runtimes: [] })], "b")).toBe("a");
    // An online machine can get the repository. An offline one can do nothing now.
    expect(pick([machine("a", { online: false }), machine("b", {}, false)])).toBe("b");
    expect(pick([])).toBeUndefined();
  });

  it("knows where the repository is missing", () => {
    const all = [machine("a"), machine("b", {}, false)];
    expect(projectRemote(membersOf(all), all)).toBe("github.com/acme/app");
    expect(projectPlaces(membersOf(all), all).map(p => p.projectId)).toEqual(["prj_a", undefined]);
  });

  it("takes the newest session's machine, without subtasks", () => {
    const thread = (id: string, createdAt: number, over = {}) =>
      ({ id, createdAt, updatedAt: 0, location: { machineId: `m_${id}` }, ...over }) as ThreadSummary;
    const threads = [thread("a", 1), thread("b", 3), thread("c", 5, { parentThreadId: "b" }), thread("other", 9)];
    expect(lastMachineOf(threads, id => id !== "other")).toBe("m_b");
  });

  it("calls a machine offline only while this device is connected", () => {
    expect(isMachineOffline(machine("a", { online: false }), true)).toBe(true);
    expect(isMachineOffline(machine("a", { online: false }), false)).toBe(false);
    expect(isMachineOffline(machine("a", { online: false, presenceUnknown: true }), true)).toBe(false);
  });
});
