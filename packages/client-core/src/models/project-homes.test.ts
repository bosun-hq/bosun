import { describe, expect, it } from "bun:test";
import {
  buildProjectHomes,
  DemoDataSource,
  projectSource,
  type Machine,
  type ProjectInfo,
  type ThreadSummary,
} from "../index.ts";

const REMOTE = "github.com/acme/app";

function machine(id: string, projects: Partial<ProjectInfo>[] = [{ remote: REMOTE }]): Machine {
  return {
    id,
    name: id,
    os: "Linux",
    online: true,
    lastSeen: "",
    runtimes: [],
    projects: projects.map((p, i) => ({ id: `prj_${id}_${i}`, name: "app", path: "", ...p })),
  };
}

function thread(id: string, extra: Partial<ThreadSummary> = {}, machineId = "a", projectId: string | null = `prj_${machineId}_0`): ThreadSummary {
  return {
    id,
    title: id,
    location: {
      machineId,
      machineName: machineId,
      runtimeId: "claude",
      runtime: "Claude Code",
      project: "app",
      ...(projectId ? { projectId } : {}),
      path: "",
      branch: "main",
      workspaceMode: projectId ? "main" : "scratch",
      model: "",
      permissionMode: "auto_edit",
    },
    updatedAt: 100,
    badge: null,
    unread: 0,
    messageCount: 1,
    waiting: [],
    running: false,
    ...extra,
  } as ThreadSummary;
}

const chat = (id: string, extra: Partial<ThreadSummary> = {}, machineId?: string, projectId?: string | null) =>
  thread(id, { role: "project", ...extra }, machineId, projectId);

describe("buildProjectHomes", () => {
  it("uses the main chat created first, on any machine and in any order", () => {
    const machines = [machine("a"), machine("b")];
    const early = chat("z", { createdAt: 1 }, "b");
    const late = chat("a", { createdAt: 2 });
    const unknown = chat("0");
    for (const threads of [[early, late, unknown], [unknown, late, early]]) {
      const { list } = buildProjectHomes(machines, threads);
      expect(list).toHaveLength(1);
      expect(list[0]!.chat?.id).toBe("z");
      expect(list[0]!.members).toHaveLength(2);
    }
    const tie = buildProjectHomes(machines, [chat("t2", { createdAt: 1 }), chat("t1", { createdAt: 1 })]);
    expect(tie.list[0]!.chat?.id).toBe("t1");
  });

  it("shows the main chat that lost as a normal session of the project", () => {
    const homes = buildProjectHomes([machine("a")], [chat("first", { createdAt: 1 }), chat("second", { createdAt: 2 })]);
    expect(homes.ofChat("second")).toBeUndefined();
    expect(homes.ofThread("second")?.chat?.id).toBe("first");
  });

  it("starts over once the main chat is archived", () => {
    const old = chat("old", { createdAt: 1, archived: true });
    expect(buildProjectHomes([machine("a")], [old]).list[0]!.chat).toBeUndefined();
    expect(buildProjectHomes([machine("a")], [old, chat("new", { createdAt: 2 })]).list[0]!.chat?.id).toBe("new");
  });

  it("keeps a project that has no directory", () => {
    const homes = buildProjectHomes([machine("a", [])], [chat("idea", { title: "想法" }, "a", null)]);
    expect(homes.list.map(h => [h.name, h.members.length])).toEqual([["想法", 0]]);
  });

  it("gives work to the project whose main chat started it", () => {
    const machines = [machine("a", [{ remote: REMOTE }, { remote: "github.com/acme/other" }])];
    const homes = buildProjectHomes(machines, [
      chat("main"),
      thread("child", { parentThreadId: "main" }, "a", "prj_a_1"),
      thread("other", {}, "a", "prj_a_1"),
      thread("loose", {}, "a", null),
      thread("loop1", { parentThreadId: "loop2" }, "a", null),
      thread("loop2", { parentThreadId: "loop1" }, "a", null),
    ]);
    expect(homes.ofThread("child")?.chat?.id).toBe("main");
    expect(homes.ofThread("other")?.key).not.toBe(homes.ofThread("main")?.key);
    expect(homes.ofThread("loose")).toBeUndefined();
    expect(homes.ofThread("loop1")).toBeUndefined();
  });

  it("lists pinned projects first, then the most recently active", () => {
    const machines = [machine("a", [{ name: "one" }, { name: "two" }, { name: "three" }])];
    const homes = buildProjectHomes(machines, [
      chat("c1", { title: "one", pinned: true, updatedAt: 1 }, "a", "prj_a_0"),
      thread("t2", { updatedAt: 5 }, "a", "prj_a_1"),
      thread("t3", { updatedAt: 9 }, "a", "prj_a_2"),
    ]);
    expect(homes.list.map(h => h.name)).toEqual(["one", "three", "two"]);
  });
});

describe("projectSource", () => {
  it("shows every record in exactly one scope and still sends commands to the real source", async () => {
    const source = new DemoDataSource();
    const homes = buildProjectHomes(source.machines(), source.threads());
    const scopes = [...homes.byKey.keys(), null].map(key => projectSource(source, homes, key));
    const ids = (pick: (s: DemoDataSource) => readonly { id: string }[]) =>
      scopes.flatMap(s => pick(s as DemoDataSource).map(x => x.id)).sort();
    const all = (list: readonly { id: string }[]) => list.map(x => x.id).sort();
    expect(ids(s => s.threads())).toEqual(all(source.threads()));
    expect(ids(s => s.planLifecycles())).toEqual(all(source.planLifecycles()));
    expect(ids(s => s.wakeJobs())).toEqual(all(source.wakeJobs()));

    const home = homes.ofChat("thr_bosun_main")!;
    await projectSource(source, homes, home.key).setThreadPinned!("thr_bosun_main", !home.pinned);
    expect(source.threads().find(t => t.id === "thr_bosun_main")?.pinned).toBe(!home.pinned);
    source.close();
  });
});

describe("projects of a computer that was set up again", () => {
  const notes = (id: string, path = "/Users/k/notes") => machine(id, [{ id: "prj_notes_1", name: "notes", path }]);
  const at = (id: string, machineId: string) => thread(id, { location: { ...thread(id).location, machineId, project: "notes", projectId: "prj_notes_1" } });
  const replaced = new Map([["old1", "now"], ["old2", "now"]]);

  it("lists a folder without a remote once, with the threads of every enrollment", () => {
    const threads = [at("t1", "old1"), at("t2", "old2"), at("t3", "now")];
    const homes = buildProjectHomes([notes("old1"), notes("old2"), notes("now")], threads, replaced);
    expect(homes.list).toHaveLength(1);
    expect(homes.list[0]!.members.map(m => m.machineId)).toEqual(["now", "old1", "old2"]);
    for (const { id } of threads) expect(homes.ofThread(id)).toBe(homes.list[0]!);
    // Also when the old enrollment no longer lists its folders.
    expect(buildProjectHomes([machine("old1", []), notes("now")], threads, replaced).ofThread("t1")?.members[0]?.machineId).toBe("now");
  });

  it("keeps another computer of the same name and path apart", () => {
    const machines = [notes("old1"), notes("now"), notes("other")];
    const homes = buildProjectHomes(machines, [at("t1", "old1"), at("t2", "other")], replaced);
    expect(homes.list).toHaveLength(2);
    expect(homes.ofThread("t1")!.members.map(m => m.machineId)).toEqual(["now", "old1"]);
    expect(homes.ofThread("t2")!.members.map(m => m.machineId)).toEqual(["other"]);
    // Nobody said that they are one computer.
    expect(buildProjectHomes(machines, []).list).toHaveLength(3);
  });

  it("knows a folder that was removed and added again, unless two could be meant", () => {
    const folder = (id: string, ...ids: string[]) => machine(id, ids.map(p => ({ id: p, name: "notes", path: "" })));
    const [base, second] = ["prj_notes_0a1b2c3d", "prj_notes_0a1b2c3d-2"];
    const list = (...machines: Machine[]) => buildProjectHomes(machines, [
      thread("t1", { location: { ...thread("t1").location, machineId: "old1", project: "notes", projectId: second } }),
    ], replaced);
    const homes = list(folder("old1", second), folder("now", base));
    expect(homes.list).toHaveLength(1);
    expect(homes.ofThread("t1")?.members.map(m => m.machineId)).toEqual(["now", "old1"]);
    // Also when the old enrollment lists nothing any more.
    expect(list(folder("old1"), folder("now", base)).ofThread("t1")?.members[0]?.machineId).toBe("now");
    // The exact one counts first, and one of two others is not guessed.
    expect(list(folder("old1", second), folder("now", base, second)).ofThread("t1")?.members[0]).toEqual({ machineId: "now", projectId: second });
    expect(list(folder("old1", second), folder("now", base, `${base}-3`)).list).toHaveLength(3);
    // Another computer is never taken for it.
    expect(list(folder("old1", second), folder("now"), folder("other", base)).list).toHaveLength(2);
  });

  it("keeps folders of other paths apart", () => {
    const homes = buildProjectHomes([notes("old1", "/tmp/notes"), notes("now")], [at("t1", "old1")], replaced);
    expect(homes.list).toHaveLength(2);
  });

  it("lists a folder that only the old enrollments had once, while it has threads", () => {
    const machines = [notes("old1"), notes("old2"), machine("now", [])];
    expect(buildProjectHomes(machines, [at("t1", "old1"), at("t2", "old2")], replaced).list).toHaveLength(1);
    expect(buildProjectHomes(machines, [], replaced).list).toHaveLength(0);
    // A repository can still be cloned to the current machine.
    expect(buildProjectHomes([machine("old1"), machine("now", [])], [], replaced).list).toHaveLength(1);
  });
});
