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
