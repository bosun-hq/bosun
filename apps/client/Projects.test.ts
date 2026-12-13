// Project picker model (BOS-210): rows, grouping, search, filter, shortcuts and adding by path.
//   nsh test Projects.test.ts
import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { machines } from "./src/data/fixtures";
import { FakeProjectSource, seedProjects } from "./testing/fixtures/projects";
import { createPicker, pickerOptions, pickerRows, projectInitials, REGISTERED_GRACE_MS, threadTarget } from "./src/projects/picker";

const NOW = Date.UTC(2026, 10, 25, 10);
const projects = seedProjects(NOW);
const names = (rows: ReturnType<typeof pickerRows>) => rows.map((r) => r.name);

test("picker restores the last used target and reconciles inventory without replacing an explicit choice", async () => {
  let list = seedProjects(NOW);
  const p = createPicker({ projects: async () => list }, () => machines);
  await p.load();
  expect(p.choice()).toEqual({ kind: "project", project: list[0] });
  list = list.map(project => ({ ...project, runtimes: ["Codex"] }));
  await p.load();
  expect(p.choice()).toEqual({ kind: "project", project: list[0] });
  list = list.slice(1);
  await p.load();
  expect(p.choice()).toBe(null);
  await p.load();
  expect(p.choice()).toBe(null);
  p.choose({ kind: "none" });
  await p.load();
  expect(p.choice()).toEqual({ kind: "none" });
});

test("rows: most recently used first, the same remote on two machines is one group, numbered ⌘1…", () => {
  const rows = pickerRows(projects, machines, { query: "", machineId: null });
  expect(names(rows)).toEqual(["pay-gateway", "acme/app", "pay-core", "platform-web", "bosun", "fish"]);
  expect(rows.map((r) => r.shortcut)).toEqual([1, 2, 3, 4, 5, 6]);
  const berth = rows[1]!;
  expect(berth.kind).toBe("group");
  if (berth.kind !== "group") throw new Error("unreachable");
  expect(berth.entries.map((e) => e.machine?.name)).toEqual(["Mac mini", "dev-vm"]);
  // Offline machines' projects stay in the list, marked offline.
  const web = rows.find((r) => r.name === "platform-web")!;
  expect(web.kind === "single" && web.entry.online).toBe(false);
});

test("rows: the machine filter shows one machine's projects; a group of one is a plain row", () => {
  const rows = pickerRows(projects, machines, { query: "", machineId: "dev-vm" });
  expect(names(rows)).toEqual(["pay-core", "berth", "fish"]);
  expect(rows.every((r) => r.kind === "single")).toBe(true);
  expect(names(pickerRows(projects, machines, { query: "", machineId: "mbp" }))).toEqual(["platform-web"]);
});

test("rows: search matches name, path, remote and machine", () => {
  const q = (query: string) => names(pickerRows(projects, machines, { query, machineId: null }));
  expect(q("PAY")).toEqual(["pay-gateway", "pay-core"]);
  expect(q("~/src")).toEqual(["pay-core", "berth"]);
  expect(q("macbook")).toEqual(["platform-web"]);
  expect(q("acme/app")).toEqual(["acme/app"]);
  expect(q("acme/tool")).toEqual(["bosun"]);
  expect(q("/home/dev")).toEqual(["fish"]);
  expect(q("nothing-like-this")).toEqual([]);
  // A search that matches one machine of a group shows just that machine.
  const vm = pickerRows(projects, machines, { query: "src/berth", machineId: null });
  expect(vm).toHaveLength(1);
  expect(vm[0]!.kind === "single" && vm[0]!.entry.project.machineId).toBe("dev-vm");
});

test("options: 无项目 first without a search; expanded groups list their machines, online first", () => {
  const rows = pickerRows(projects, machines, { query: "", machineId: null });
  const keys = pickerOptions(rows, new Set(["remote:github.com/acme/app"]), "").map((o) => o.key);
  expect(keys.slice(0, 5)).toEqual(["none", "mac-mini/prj_pay-gateway", "remote:github.com/acme/app", "remote:github.com/acme/app@mac-mini/prj_berth", "remote:github.com/acme/app@dev-vm/prj_berth"]);
  expect(pickerOptions(rows, new Set(), "pay")[0]!.kind).toBe("row");
});

test("picker: keyboard, shortcuts, groups and choosing", async () => {
  const p = createPicker(new FakeProjectSource({ now: () => NOW }), () => machines);
  await p.load();
  p.show();
  expect(p.current()?.key).toBe("mac-mini/prj_pay-gateway");
  p.move(-1);
  expect(p.current()?.key).toBe("none");
  p.move(1);
  expect(p.current()?.key).toBe("mac-mini/prj_pay-gateway");
  p.move(-2); // wraps around, to the last discovered directory
  expect(p.current()?.key).toBe("found:mac-mini:~/Desktop/project/honk");
  p.move(-1);
  expect(p.current()?.key).toBe("found:mac-mini:~/Desktop/project/fish");
  p.move(-1);
  expect(p.current()?.key).toBe("dev-vm/prj_fish");
  // ⌘2 is the berth group: it opens on its first machine instead of choosing.
  p.shortcut(2);
  expect(p.open()).toBe(true);
  expect(p.current()?.key).toBe("remote:github.com/acme/app@mac-mini/prj_berth");
  p.move(1);
  p.activate(p.current());
  expect(p.choice()).toMatchObject({ kind: "project", project: { id: "prj_berth", machineId: "dev-vm" } });
  // A thread is created on the machine's project id; the path never goes out (#117).
  const target = threadTarget(p.choice()!);
  expect(target).toEqual({ machine: "dev-vm", project: "prj_berth" });
  expect(JSON.stringify(target)).not.toContain("~/src/berth");
  expect(() => threadTarget({ kind: "project", project: { ...projects[3]!, id: "/srv/agents/berth" } })).toThrow("invalid registered project id");
  expect(p.open()).toBe(false);
  // ⌘4: an offline machine's project can be chosen (the task waits for it).
  p.show();
  p.shortcut(4);
  expect(p.choice()).toMatchObject({ kind: "project", project: { id: "prj_platform-web", machineId: "mbp" } });
  p.show();
  p.activate({ kind: "none", key: "none" });
  expect(p.choice()).toEqual({ kind: "none" });
  expect(threadTarget(p.choice()!)).toEqual({ machine: null, project: null });
});

test("picker: adding a directory by path validates on the machine and selects the new project", async () => {
  const p = createPicker(new FakeProjectSource({ now: () => NOW }), () => machines);
  await p.load();
  p.show();
  p.startAdding();
  expect(p.addMachine()).toBe("mac-mini"); // the first online machine
  const attempt = async (path: string) => {
    p.addPath.set(path);
    await p.submitAdd();
    return p.addError();
  };
  expect(await attempt("")).toBe("empty");
  expect(await attempt("work/notes")).toBe("not_absolute");
  expect(await attempt("~")).toBe("too_broad");
  expect(await attempt("~/work/missing")).toBe("not_found");
  expect(await attempt("~/work/notes/todo.md")).toBe("not_directory");
  expect(await attempt("~/Desktop/project/berth")).toBe("duplicate");
  p.addMachine.set("mbp");
  expect(await attempt("~/anything")).toBe("machine_offline");
  p.addMachine.set("mac-mini");
  expect(p.projects()).toHaveLength(7);
  expect(await attempt("~/work/notes/")).toBeNull();
  expect(p.projects()).toHaveLength(8);
  expect(p.choice()).toMatchObject({ kind: "project", project: { id: "prj_notes", name: "notes", machineId: "mac-mini", path: "~/work/notes" } });
  expect(threadTarget(p.choice()!)).toEqual({ machine: "mac-mini", project: "prj_notes" });
  expect(p.adding()).toBe(false);
  // Newest use first: the new project leads the list.
  expect(p.rows()[0]!.name).toBe("notes");
});

test("picker: canceling a pending registration does not override a later choice", async () => {
  const source = new FakeProjectSource({ now: () => NOW });
  const add = source.addProject.bind(source);
  let finish!: () => void;
  const delay = new Promise<void>((resolve) => { finish = resolve; });
  source.addProject = async (machine, path) => {
    await delay;
    return add(machine, path);
  };
  const p = createPicker(source, () => machines);
  await p.load();
  p.show();
  p.startAdding();
  p.addPath.set("~/work/notes");
  const pending = p.submitAdd();
  expect(p.addBusy()).toBe(true);
  p.hide();
  p.show();
  p.choose({ kind: "none" });
  finish();
  await pending;
  expect(p.choice()).toEqual({ kind: "none" });
  expect(p.projects().some((project) => project.id === "prj_notes")).toBe(true);
  expect(p.addBusy()).toBe(false);
});

test("picker: a discovered project registered here stays chosen until the inventory lists it", async () => {
  // The machine has not republished its inventory yet: projects() stays empty, the candidate stays listed.
  const found = { machineId: "mac-mini", name: "fish", path: "~/Desktop/project/fish" };
  const project = { id: "prj_fish", machineId: "mac-mini", name: "fish", remote: null, branch: null, runtimes: ["Claude Code" as const], lastUsedAt: null };
  let listed = false;
  const p = createPicker({
    projects: async () => (listed ? [project] : []),
    discovered: async () => [found],
    addDiscovered: async () => ({ ok: true as const, project }),
  }, () => machines, false);
  await p.load();
  expect(p.discovered()).toEqual([found]);
  await p.addDiscovered(found);
  expect(p.choice()).toEqual({ kind: "project", project });
  await p.load();
  expect(p.choice()).toEqual({ kind: "project", project });
  expect(p.projects()).toEqual([project]);
  expect(p.discovered()).toEqual([]);
  // Once the inventory lists it, the picker uses that row.
  listed = true;
  await p.load();
  expect(p.projects()).toEqual([project]);
  expect(p.choice()).toEqual({ kind: "project", project });
});

test("picker: a registered candidate is matched by path, so a same-named directory stays offered", async () => {
  const found = [
    { machineId: "mac-mini", name: "fish", path: "~/Desktop/project/fish" },
    { machineId: "mac-mini", name: "fish", path: "~/work/fish" },
  ];
  const project = { id: "prj_fish", machineId: "mac-mini", name: "fish", remote: null, branch: null, runtimes: ["Claude Code" as const], lastUsedAt: null };
  const p = createPicker({
    projects: async () => [],
    discovered: async () => found,
    addDiscovered: async () => ({ ok: true as const, project }),
  }, () => machines, false);
  await p.load();
  await p.addDiscovered(found[0]!);
  expect(p.discovered()).toEqual([found[1]!]);
});

test("picker: a just-registered project is shown as not confirmed after its grace period, and goes when its machine does", async () => {
  const project = (machineId: string) => ({ id: "prj_fish", machineId, name: "fish", remote: null, branch: null, runtimes: ["Claude Code" as const], lastUsedAt: null });
  const found = (machineId: string) => ({ machineId, name: "fish", path: "~/fish" });
  let clock = 1_000;
  let known = machines;
  const make = (machineId: string) => createPicker({
    projects: async () => [],
    discovered: async () => [found(machineId)],
    addDiscovered: async () => ({ ok: true as const, project: project(machineId) }),
  }, () => known, false, () => clock);
  const first = make("mac-mini");
  await first.load();
  await first.addDiscovered(found("mac-mini"));
  expect(first.registration(project("mac-mini"))).toBe("pending");
  clock += REGISTERED_GRACE_MS - 1;
  await first.load();
  expect(first.projects().map(x => x.id)).toEqual(["prj_fish"]);
  expect(first.registration(project("mac-mini"))).toBe("pending");
  // Past the grace period it does not vanish or un-choose itself: it is flagged as not confirmed.
  clock += 2;
  await first.load();
  expect(first.projects().map(x => x.id)).toEqual(["prj_fish"]);
  expect(first.choice()).toEqual({ kind: "project", project: project("mac-mini") });
  expect(first.registration(project("mac-mini"))).toBe("unconfirmed");
  expect(first.discovered()).toEqual([]);
  first.observe()();
  // A machine that left the account takes its pending project with it.
  const second = make("dev-vm");
  await second.load();
  await second.addDiscovered(found("dev-vm"));
  expect(second.projects().length).toBe(1);
  known = machines.filter(m => m.id !== "dev-vm");
  await second.load();
  expect(second.projects()).toEqual([]);
  expect(second.registration(project("dev-vm"))).toBe(null);
  second.observe()();
});

test("picker: loaded only after a successful read of a ready inventory, and a failed read is its own state", async () => {
  let fail = false;
  let ready = false;
  const p = createPicker({
    projects: async () => { if (fail) throw new Error("down"); return []; },
    inventoryReady: () => ready,
  }, () => machines, false);
  expect([p.loaded(), p.loadFailed()]).toEqual([false, false]);
  await p.load();
  expect([p.loaded(), p.loadFailed()]).toEqual([false, false]);
  ready = true;
  await p.load();
  expect([p.loaded(), p.loadFailed()]).toEqual([true, false]);
  fail = true;
  await p.load();
  expect(p.loadFailed()).toBe(true);
  expect(p.loaded()).toBe(false);
  fail = false;
  await p.load();
  expect([p.loaded(), p.loadFailed()]).toEqual([true, false]);
});

test("picker: loaded follows the machines the list covers, not the whole account", async () => {
  const arrived = new Set<string>();
  let known = machines;
  const p = createPicker({ projects: async () => [], inventoryReady: id => arrived.has(id) }, () => known, false);
  // No machine known yet (before the first sync, or after sign-out): nothing is loaded, even though the read worked.
  known = [];
  await p.load();
  expect(p.loaded()).toBe(false);
  known = machines;
  await p.load();
  // Some online machines have delivered, some have not.
  const online = machines.filter(m => m.online).map(m => m.id);
  arrived.add(online[0]!);
  await p.load();
  expect(p.loaded()).toBe(false);
  // The filtered machine decides: a delivered one is loaded, an undelivered one is not.
  p.setMachine(online[0]!);
  expect(p.loaded()).toBe(true);
  p.setMachine(online[1]!);
  expect(p.loaded()).toBe(false);
  p.setMachine(null);
  for (const id of online) arrived.add(id);
  await p.load();
  expect(p.loaded()).toBe(true);
  // An offline machine's missing inventory does not hold the list back; sign-out empties it again.
  expect(machines.some(m => !m.online)).toBe(true);
  known = [];
  await p.load();
  expect(p.loaded()).toBe(false);
});

test("projectInitials: first letters of two words, first and last letter of one, leading separators skipped", () => {
  expect(projectInitials("pay-gateway")).toBe("PG");
  expect(projectInitials("platform-web")).toBe("PW");
  expect(projectInitials("berth")).toBe("BH");
  expect(projectInitials("honk")).toBe("HK");
  expect(projectInitials(".dotfiles")).toBe("DS");
  expect(projectInitials("_-x")).toBe("X");
  expect(projectInitials("a")).toBe("A");
  expect(projectInitials("work/pay-core")).toBe("PC");
});

test("picker: the live source offers 无项目 only for a machine that advertises scratch threads, and chooses that machine", async () => {
  const known = signal(machines);
  const p = createPicker({ projects: async () => [] }, known, "advertised");
  await p.load();
  expect(p.scratchOffered()).toBe(false);
  expect(p.options().some(option => option.kind === "none")).toBe(false);
  // Choosing it without an offer does nothing.
  p.chooseScratch();
  expect(p.choice()).toBe(null);
  known.set(machines.map(m => m.id === "dev-vm" ? { ...m, scratchThreads: true as const } : m));
  expect(p.scratchOffered()).toBe(true);
  expect(p.options()[0]!.kind).toBe("none");
  // The machine filter decides: a machine without the capability hides the row.
  p.setMachine("mac-mini");
  expect(p.scratchOffered()).toBe(false);
  p.setMachine("dev-vm");
  expect(p.scratchOffered()).toBe(true);
  p.setQuery("pay");
  expect(p.options().some(option => option.kind === "none")).toBe(false);
  p.setQuery("");
  p.activate(p.options()[0]!);
  expect(p.choice()).toEqual({ kind: "none", machineId: "dev-vm" });
  expect(threadTarget(p.choice()!)).toEqual({ machine: "dev-vm", project: null });
  // A refreshed inventory keeps the choice.
  await p.load();
  expect(p.choice()).toEqual({ kind: "none", machineId: "dev-vm" });
});

test("picker: 无项目 prefers the machine of the chosen project, and Enter on a fresh palette does not pick it", async () => {
  const both = machines.map(m => m.id === "mac-mini" || m.id === "dev-vm" ? { ...m, scratchThreads: true as const } : m);
  const p = createPicker(new FakeProjectSource({ now: () => NOW }), () => both, "advertised");
  await p.load();
  // The most recent project (pay-gateway on mac-mini) is chosen on load: 无项目 stays on its machine, not the first advertiser.
  p.choose({ kind: "project", project: projects.find(project => project.machineId === "dev-vm")! });
  p.show();
  p.chooseScratch();
  expect(p.choice()).toEqual({ kind: "none", machineId: "dev-vm" });
  // With the scratch choice shown, the highlight is on it; with no choice at all it starts below it.
  p.show();
  expect(p.current()?.kind).toBe("none");
  const fresh = createPicker({ projects: async () => projects.map(project => ({ ...project, lastUsedAt: null })) }, () => both, "advertised");
  await fresh.load();
  expect(fresh.choice()).toBe(null);
  fresh.show();
  expect(fresh.current()?.kind).not.toBe("none");
  p.hide();
  fresh.hide();
});

test("picker: the demo source offers 无项目 without a machine, and a picker with scratch off never does", () => {
  const demo = createPicker({ projects: async () => [] }, () => machines, true);
  expect(demo.scratchOffered()).toBe(true);
  demo.chooseScratch();
  expect(demo.choice()).toEqual({ kind: "none" });
  expect(threadTarget(demo.choice()!)).toEqual({ machine: null, project: null });
  const off = createPicker({ projects: async () => [] }, () => machines.map(m => ({ ...m, scratchThreads: true as const })), false);
  expect(off.scratchOffered()).toBe(false);
});

test("picker: 新建项目 registers a candidate without choosing it and keeps the row until the dialog closes", async () => {
  const found = [{ machineId: "mac-mini", name: "fish", path: "~/Desktop/project/fish" }, { machineId: "mac-mini", name: "honk", path: "~/Desktop/project/honk" }];
  const project = { id: "prj_fish", machineId: "mac-mini", name: "fish", remote: null, branch: null, runtimes: ["Claude Code" as const], lastUsedAt: null };
  let proposed = found;
  const p = createPicker({
    projects: async () => [],
    discovered: async () => proposed,
    addDiscovered: async (_machine, path) => path === found[0]!.path ? { ok: true as const, project } : { ok: false as const, reason: "unsupported" as const },
  }, () => machines, false);
  await p.load();
  p.openNew();
  expect(p.listed()).toEqual(found);
  await p.addNew(found[0]!);
  expect(p.newStatus().get("found:mac-mini:~/Desktop/project/fish")).toBe("added");
  // Registered, but not chosen and not in the palette's own list of discoveries.
  expect(p.choice()).toBeNull();
  expect(p.discovered()).toEqual([found[1]]);
  // The machine stops proposing it: the row stays, marked added.
  proposed = [found[1]!];
  await p.load();
  expect(p.listed()).toEqual(found);
  expect(p.projects()).toEqual([project]);
  // A refusal is the row's status and the row can be retried.
  await p.addNew(found[1]!);
  expect(p.newStatus().get("found:mac-mini:~/Desktop/project/honk")).toBe("unsupported");
  // Closing forgets the rows; the project stays registered here until the inventory lists it.
  p.resetNew();
  expect(p.listed()).toEqual([found[1]]);
  expect(p.newStatus().size).toBe(0);
  expect(p.projects()).toEqual([project]);
});

test("picker: a directory already registered from the palette is shown as added when 新建项目 opens, and only while it is open", async () => {
  const found = { machineId: "mac-mini", name: "fish", path: "~/Desktop/project/fish" };
  const project = { id: "prj_fish", machineId: "mac-mini", name: "fish", remote: null, branch: null, runtimes: ["Claude Code" as const], lastUsedAt: null };
  const p = createPicker({ projects: async () => [], discovered: async () => [found], addDiscovered: async () => ({ ok: true as const, project }) }, () => machines, false);
  await p.load();
  await p.addDiscovered(found);
  // Closed: nothing is kept for the dialog.
  expect(p.newStatus().size).toBe(0);
  p.openNew();
  expect(p.listed()).toEqual([found]);
  expect(p.newStatus().get("found:mac-mini:~/Desktop/project/fish")).toBe("added");
  p.resetNew();
  expect(p.newStatus().size).toBe(0);
  await p.load();
  expect(p.newStatus().size).toBe(0);
});

test("picker: repeated clicks and reopening while registering share one command per machine and path", async () => {
  const fish = { machineId: "mac-mini", name: "fish", path: "~/Desktop/project/fish" };
  const project = { ...projects[0]!, id: "prj_fish", machineId: fish.machineId, name: fish.name };
  let calls = 0;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const p = createPicker({
    projects: async () => [], discovered: async () => [fish],
    addDiscovered: async () => { calls++; await gate; return { ok: true, project }; },
  }, () => machines, false);
  await p.load();
  p.openNew();
  const adding = p.addNew(fish);
  await p.addNew(fish);
  p.resetNew();
  p.openNew();
  const reopened = p.addNew(fish);
  expect(calls).toBe(1);
  finish();
  await Promise.all([adding, reopened]);
  await p.addNew(fish);
  expect(calls).toBe(1);
  expect(p.projects()).toEqual([project]);
  expect(p.newStatus().get("found:mac-mini:~/Desktop/project/fish")).toBe("added");
});

test("picker: a candidate that vanishes mid-add keeps its row and its result; a refused one is dropped on the next read", async () => {
  const fish = { machineId: "mac-mini", name: "fish", path: "~/Desktop/project/fish" };
  const honk = { machineId: "mac-mini", name: "honk", path: "~/Desktop/project/honk" };
  const project = { id: "prj_fish", machineId: "mac-mini", name: "fish", remote: null, branch: null, runtimes: ["Claude Code" as const], lastUsedAt: null };
  let proposed = [fish, honk];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const p = createPicker({
    projects: async () => [],
    discovered: async () => proposed,
    addDiscovered: async (_machine, path) => {
      if (path === fish.path) { await gate; return { ok: true as const, project }; }
      return { ok: false as const, reason: "gone" as const };
    },
  }, () => machines, false);
  await p.load();
  p.openNew();
  const adding = p.addNew(fish);
  expect(p.newStatus().get("found:mac-mini:~/Desktop/project/fish")).toBe("adding");
  // The machine republishes without it while the command is in flight.
  proposed = [honk];
  await p.load();
  expect(p.listed()).toEqual([fish, honk]);
  expect(p.newStatus().get("found:mac-mini:~/Desktop/project/fish")).toBe("adding");
  finish();
  await adding;
  expect(p.newStatus().get("found:mac-mini:~/Desktop/project/fish")).toBe("added");
  expect(p.listed()).toEqual([fish, honk]);
  // The other one is refused as gone: its message shows, and the next read that no longer lists it drops row and message.
  await p.addNew(honk);
  expect(p.newStatus().get("found:mac-mini:~/Desktop/project/honk")).toBe("gone");
  proposed = [];
  await p.load();
  expect(p.listed()).toEqual([fish]);
  expect(p.newStatus().has("found:mac-mini:~/Desktop/project/honk")).toBe(false);
});
