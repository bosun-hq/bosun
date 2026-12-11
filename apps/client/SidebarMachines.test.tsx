// The sidebar's machine context (Main.png, #302): every project group has the project name on one line and its
// machine under it with a presence dot, and the machine never takes room from the name. Headless:
//   nsh test SidebarMachines.test.tsx
// The pure header model is covered by tests/client-scratch/sidebar-machines.test.ts (root `bun test`); the native
// captures are SidebarScreenshots.test.tsx. The reported regression: a project name beside an offline machine
// named "MacBook Pro (Staging QA)" was cut to "todo-…" because the machine was written after the name.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

type Frame = { x: number; y: number; width: number; height: number };

const SUCCESS = "#00b489ff";
const FILL_STRONG = "#58200020";
const WARNING = "#ff8e1dff";
const NEW_RESULT = "#2a78d6ff"; // series-codex: the blue of a new result

const start = async (scenario: string, extra: Record<string, string> = {}) => {
  const app = await open("./testing/SidebarMachinesApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {}, host: { params: { scenario, probe: "1", ...extra } } });
  await app.waitFor("id:sidebar");
  return app;
};

/** The frame of any view the production code registered with `measured(name)`, as the probe printed it. */
async function frames(app: App) {
  await app.press("id:probe-measure");
  await app.waitFor("text:/sidebar-group:/");
  const out = app.texts().find(t => t.includes("sidebar-group:"))!;
  return (name: string): Frame => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`(?:^| )${escaped}=(-?\\d+),(-?\\d+),(\\d+),(\\d+)`).exec(out);
    if (!m) throw new Error(`${name} was not measured: ${out}`);
    return { x: +m[1]!, y: +m[2]!, width: +m[3]!, height: +m[4]! };
  };
}

/** The group keys the production sidebar is collapsed on, as the probe printed them. */
function collapsedKeys(app: App) {
  const out = app.texts().find(x => x.startsWith("collapsed=["))!;
  const inner = /collapsed=\[([^\]]*)\]/.exec(out)![1]!;
  return inner ? inner.split("|") : [];
}

/** The frames of a group's header, name and machine line, as the production views measured them. */
async function measure(app: App) {
  const frame = await frames(app);
  return (group: string) => {
    const frames = { header: frame(`sidebar-group:${group}`), name: frame(`sidebar-group-name:${group}`), machine: frame(`sidebar-group-machine:${group}`) };
    // A layout that measured nothing would satisfy every equality below.
    expect(frames.header.width).toBeGreaterThan(200);
    expect(frames.name.width).toBeGreaterThan(100);
    return frames;
  };
}

/** The chevron column (20) and the header's gaps and padding (4 + 6 + 6): what the header has besides the text column. */
const GUTTER = 36;

test("the demo's groups each carry a machine line with presence, and the offline one says so", async () => {
  const app = await start("demo");
  const groups: [string, string, string][] = [
    ["pay-gateway@mac-mini", "Mac mini", SUCCESS],
    ["berth@mac-mini", "Mac mini", SUCCESS],
    ["pay-core@dev-vm", "dev-vm", SUCCESS],
    ["platform-web@mbp", "MacBook Pro · 离线", FILL_STRONG],
  ];
  for (const [key, line, dot] of groups) {
    await app.waitFor(`id:group:${key}`);
    expect(app.shows(`id:group-machine:${key} >> text:${line}`)).toBe(true);
    expect(app.viewStyle(`id:group-presence:${key}`)?.backgroundColor).toBe(dot);
    // The name node holds the name alone.
    expect(app.shows(`id:group-name:${key} >> text:${key.split("@")[0]}`)).toBe(true);
    expect(app.shows(`id:group-name:${key} >> text:离线`)).toBe(false);
  }
  expect(app.shows("id:group-machine:pay-core@dev-vm >> text:离线")).toBe(false);
  // The footer's machines entry keeps its count; there is no machine text beside a name anywhere in the tree.
  expect(app.shows("label:机器与设备，2 台在线，共 3 台")).toBe(true);
});

test("the list is Main.png's: 等你处理 rows and thread rows carry a runtime tile with its activity dot, subtasks nest with their machine", async () => {
  const app = await start("demo");
  await app.waitFor("id:group:pay-gateway@mac-mini");
  // 等你处理 · N: the fixture has seven waiting items (five threads' own and two subtasks'), each a tile with the waiting dot.
  expect(app.shows("id:waiting-header")).toBe(true);
  expect(app.texts().filter(t => /^等你处理 · \d+$/.test(t))).toEqual(["等你处理 · 7"]);
  expect(app.viewStyle("id:status:attention:t-pay")?.backgroundColor).toBe(WARNING);
  expect(app.shows("id:attention:t-pay >> text:批准")).toBe(true);
  // A waiting subtask names its machine when it differs from its parent's thread, and says only the action when it does not.
  expect(app.shows("id:attention:pay-st1 >> text:dev-vm · 批准")).toBe(true);
  // Threads: the dot is warning when it waits (also without an approval badge: t-sign waits for answers), success when it
  // runs, blue for a new result, and none otherwise; the hint of a new result.
  expect(app.viewStyle("id:status:thread:t-pay")?.backgroundColor).toBe(WARNING);
  expect(app.viewStyle("id:status:thread:t-sign")?.backgroundColor).toBe(WARNING);
  expect(app.viewStyle("id:status:thread:t-berth")?.backgroundColor).toBe(SUCCESS);
  expect(app.viewStyle("id:status:thread:t-sync")?.backgroundColor).toBe(NEW_RESULT);
  expect(app.shows("id:status:thread:t-web")).toBe(false);
  expect(app.shows("id:thread:t-sync >> text:1 条新结果")).toBe(true);
  // Every dot is in the row's accessibility label too.
  expect(app.shows("label:签名测试补全，等你处理，回答 · 2")).toBe(true);
  expect(app.shows("label:同步代码并查看工单，新结果，1 条新结果")).toBe(true);
  expect(app.shows("label:重构 berth worker 运行时，运行中")).toBe(true);
  expect(app.shows("label:platform-web 依赖升级")).toBe(true);
  // The in-flight subtask nests under its thread with the machine it runs on (a different one than its parent's), and its own dot.
  expect(app.shows("id:subtask-row:pay-st1 >> text:dev-vm")).toBe(true);
  expect(app.viewStyle("id:status:subtask-row:pay-st1")?.backgroundColor).toBe(WARNING);
  // A selected thread has the fill; the others none.
  expect(app.viewStyle("id:thread:t-pay")?.backgroundColor).toBe("#60200010");
  expect(app.viewStyle("id:thread:t-sign")?.backgroundColor).toBeUndefined();
  // Nothing about importing is listed (it lives in Settings).
  expect(app.texts().some(t => /从 T3 导入 ·|导入更多/.test(t))).toBe(false);
});

test("only rows of a machine known to be offline are greyed; unknown presence is not grey", async () => {
  const color = (app: App, id: string, title: string) => app.spanStyle(`id:thread:${id} >> text:${title}`).color;
  const demo = await start("demo");
  await demo.waitFor("id:group:platform-web@mbp");
  const online = color(demo, "t-sign", "签名测试补全");
  const offline = color(demo, "t-web", "platform-web 依赖升级");
  expect(offline).not.toBe(online);
  const unknown = await start("unknown");
  await unknown.waitFor("id:group:relay-bench@peer");
  // t-sign sits on Peer Mac (presence unknown), t-sync on a machine the inventory lacks: both keep the ordinary colour.
  expect(color(unknown, "t-sign", "签名测试补全")).toBe(online);
  expect(color(unknown, "t-sync", "同步代码并查看工单")).toBe(online);
});

test("a group's threads sit under its project name, subtasks one level deeper (8 / 30 / 52pt)", async () => {
  const app = await start("demo");
  await app.waitFor("id:group:pay-gateway@mac-mini");
  const frame = await frames(app);
  const indent = (row: string) => frame(`sidebar-row-tile:${row}`).x - frame(`sidebar-row:${row}`).x;
  // The tile starts at the row's left padding: 8 in 等你处理, 30 for a thread, 52 for its subtask.
  expect(indent("attention:t-pay")).toBe(8);
  expect(indent("thread:t-pay")).toBe(30);
  expect(indent("subtask-row:pay-st1")).toBe(52);
  // A thread's tile sits where the project name starts (chevron column 20 + padding 4 + gap 6 = 30pt from the header's edge).
  expect(frame("sidebar-group-name:pay-gateway@mac-mini").x - frame("sidebar-group:pay-gateway@mac-mini").x).toBe(30);
  expect(frame("sidebar-row-tile:thread:t-pay").x - frame("sidebar-row:thread:t-pay").x)
    .toBe(frame("sidebar-group-name:pay-gateway@mac-mini").x - frame("sidebar-group:pay-gateway@mac-mini").x);
  // The tile is 18pt, and the rows are at least 32pt tall.
  expect(frame("sidebar-row-tile:thread:t-pay").width).toBe(18);
  expect(frame("sidebar-row:thread:t-pay").height).toBeGreaterThanOrEqual(32);
});

test("the machine line is a row of its own: the name keeps the whole column, online or offline", async () => {
  const app = await start("demo");
  await app.waitFor("id:group:platform-web@mbp");
  const at = await measure(app);
  const widths = new Set<number>();
  for (const key of ["pay-gateway@mac-mini", "berth@mac-mini", "pay-core@dev-vm", "platform-web@mbp"]) {
    const { header, name, machine } = at(key);
    expect(name.y + name.height).toBeLessThanOrEqual(machine.y);
    expect(name.x).toBe(machine.x);
    // The name and the machine line stretch over the same column, and that column is the header less its gutter:
    // nothing the machine says narrows the name.
    expect(name.width).toBe(machine.width);
    expect(name.width).toBe(header.width - GUTTER);
    widths.add(name.width);
  }
  expect(widths.size).toBe(1);
});

test("the reported case: long names on an offline machine named MacBook Pro (Staging QA) are not cut for the machine", async () => {
  const app = await start("staging");
  await app.waitFor("id:group:todo-agent-demo@qa");
  for (const key of ["todo-agent-demo@qa", "qa-pr-panel@qa"]) {
    expect(app.shows(`id:group-machine:${key} >> text:MacBook Pro (Staging QA) · 离线`)).toBe(true);
    expect(app.shows(`id:group-name:${key} >> text:${key.split("@")[0]}`)).toBe(true);
    expect(app.viewStyle(`id:group-presence:${key}`)?.backgroundColor).toBe(FILL_STRONG);
  }
  const at = await measure(app);
  const a = at("todo-agent-demo@qa");
  const b = at("qa-pr-panel@qa");
  // Both names have the full column of the 280pt sidebar, like a group on an online machine.
  expect(a.name.width).toBe(a.header.width - GUTTER);
  expect(b.name.width).toBe(b.header.width - GUTTER);
  expect(a.name.width).toBe(b.name.width);
  expect(a.name.y + a.name.height).toBeLessThanOrEqual(a.machine.y);
  // The machine line stays inside the sidebar: its own text is what is cut, never the name's.
  expect(a.machine.x + a.machine.width).toBeLessThanOrEqual(a.header.x + a.header.width);
});

test("a very long project name is cut only by the sidebar width, whatever the machine", async () => {
  const app = await start("long");
  await app.waitFor("id:group:platform-web@lab");
  const at = await measure(app);
  const keys = ["project:payments-gateway-callback-signature-verification-service", "platform-web@lab"];
  for (const key of keys) {
    const { header, name, machine } = at(key);
    expect(name.width).toBe(header.width - GUTTER);
    expect(name.x + name.width).toBeLessThanOrEqual(header.x + header.width);
    expect(machine.x + machine.width).toBeLessThanOrEqual(header.x + header.width);
    expect(name.y + name.height).toBeLessThanOrEqual(machine.y);
  }
  // A machine with a long name keeps its line inside the column.
  expect(app.shows("id:group-machine:platform-web@lab >> text:Build lab workstation in the second floor server room")).toBe(true);
});

test("one project on two machines merges into one project group with both machines on its line and machine per row", async () => {
  const app = await start("twins");
  await app.waitFor("id:group:project:pay-gateway");
  expect(app.shows("id:group:pay-gateway@mac-mini")).toBe(false);
  expect(app.shows("id:group:pay-gateway@dev-vm")).toBe(false);
  expect(app.shows("id:group-machine:project:pay-gateway >> text:/Mac mini.*dev-vm|dev-vm.*Mac mini/")).toBe(true);
  // Their threads stay under the single consolidated group and show their machine on the row.
  expect(app.shows("id:thread:t-pay")).toBe(true);
  expect(app.shows("id:thread:t-sync")).toBe(true);
  expect(app.shows("id:thread:t-sync >> text:dev-vm")).toBe(true);
  const at = await measure(app);
  expect(at("project:pay-gateway").name.width).toBe(at("berth@mac-mini").name.width);
});

test("unknown presence is neither online nor offline; a machine the inventory lacks is 另一台机器, never its id", async () => {
  const app = await start("unknown");
  await app.waitFor("id:group:orphan-project@gone-machine");
  expect(app.shows("id:group-machine:relay-bench@peer >> text:Peer Mac")).toBe(true);
  expect(app.shows("id:group-machine:relay-bench@peer >> text:离线")).toBe(false);
  expect(app.viewStyle("id:group-presence:relay-bench@peer")?.backgroundColor).toBe(FILL_STRONG);
  expect(app.shows("id:group-machine:orphan-project@gone-machine >> text:另一台机器")).toBe(true);
  expect(app.shows("id:group-machine:orphan-project@gone-machine >> text:gone-machine")).toBe(false);
  expect(app.viewStyle("id:group-presence:orphan-project@gone-machine")?.backgroundColor).toBe(FILL_STRONG);
  expect(app.viewStyle("id:group-presence:pay-gateway@mac-mini")?.backgroundColor).toBe(SUCCESS);
  // The count is of machines known to be online, out of the inventory's two.
  expect(app.shows("label:机器与设备，1 台在线，共 2 台")).toBe(true);
});

test("the group header collapses its threads and keeps its machine line", async () => {
  const app = await start("twins");
  await app.waitFor("id:group:berth@mac-mini");
  await app.press("id:group:berth@mac-mini");
  expect(app.shows("id:thread:t-berth")).toBe(false);
  expect(app.shows("id:group-machine:berth@mac-mini >> text:Mac mini")).toBe(true);
  await app.press("id:group:berth@mac-mini");
  expect(app.shows("id:thread:t-berth")).toBe(true);
});

test("a machine that goes offline or comes back online updates its groups' machine line, dot and label live", async () => {
  const app = await start("demo", { flip: "mbp" });
  await app.waitFor("id:group:platform-web@mbp");
  expect(app.shows("label:platform-web，MacBook Pro，离线")).toBe(true);
  expect(app.shows("id:group-machine:platform-web@mbp >> text:MacBook Pro · 离线")).toBe(true);
  expect(app.viewStyle("id:group-presence:platform-web@mbp")?.backgroundColor).toBe(FILL_STRONG);
  // The refreshed inventory says it is online: the same header, no remount.
  await app.keyboard.press("alt+o");
  await app.waitFor("label:platform-web，MacBook Pro，在线");
  expect(app.shows("id:group-machine:platform-web@mbp >> text:MacBook Pro")).toBe(true);
  expect(app.shows("id:group-machine:platform-web@mbp >> text:离线")).toBe(false);
  expect(app.viewStyle("id:group-presence:platform-web@mbp")?.backgroundColor).toBe(SUCCESS);
  expect(app.shows("label:机器与设备，3 台在线，共 3 台")).toBe(true);
  // And offline again.
  await app.keyboard.press("alt+o");
  await app.waitFor("label:platform-web，MacBook Pro，离线");
  expect(app.shows("id:group-machine:platform-web@mbp >> text:MacBook Pro · 离线")).toBe(true);
  expect(app.viewStyle("id:group-presence:platform-web@mbp")?.backgroundColor).toBe(FILL_STRONG);
  expect(app.shows("label:机器与设备，2 台在线，共 3 台")).toBe(true);
});

test("an online machine going offline flips its group the same way", async () => {
  const app = await start("demo", { flip: "dev-vm" });
  await app.waitFor("id:group:pay-core@dev-vm");
  expect(app.viewStyle("id:group-presence:pay-core@dev-vm")?.backgroundColor).toBe(SUCCESS);
  await app.keyboard.press("alt+o");
  await app.waitFor("label:pay-core，dev-vm，离线");
  expect(app.shows("id:group-machine:pay-core@dev-vm >> text:dev-vm · 离线")).toBe(true);
  expect(app.viewStyle("id:group-presence:pay-core@dev-vm")?.backgroundColor).toBe(FILL_STRONG);
  // The untouched groups keep theirs.
  expect(app.viewStyle("id:group-presence:berth@mac-mini")?.backgroundColor).toBe(SUCCESS);
});

test("the header's accessibility label names presence: online, offline and unknown differ", async () => {
  const app = await start("unknown");
  await app.waitFor("id:group:orphan-project@gone-machine");
  expect(app.shows("label:pay-gateway，Mac mini，在线")).toBe(true);
  expect(app.shows("label:relay-bench，Peer Mac，在线状态未知")).toBe(true);
  expect(app.shows("label:orphan-project，另一台机器，在线状态未知")).toBe(true);
});

test("the sidebar has no machine filter and no import section (the palette has the chips)", async () => {
  const app = await start("demo");
  const texts = app.texts();
  expect(texts.some(t => /从 T3 导入|导入更多/.test(t))).toBe(false);
  expect(app.shows("id:sidebar >> id:machine-filter")).toBe(false);
});

test("the reported state: one registered project, no thread, on a machine named Mac mini (Staging v8) is a board group with its chevron", async () => {
  const app = await start("v8");
  const key = "bosun-v8-finder-acceptance@v8";
  await app.waitFor(`id:group:${key}`);
  // Main.png's group: the name, under it the presence dot and the machine's whole name (the parenthesis is part of it).
  expect(app.shows(`id:group-name:${key} >> text:bosun-v8-finder-acceptance`)).toBe(true);
  expect(app.shows(`id:group-machine:${key} >> text:Mac mini (Staging v8)`)).toBe(true);
  expect(app.viewStyle(`id:group-presence:${key}`)?.backgroundColor).toBe(SUCCESS);
  expect(app.shows("label:bosun-v8-finder-acceptance，Mac mini (Staging v8)，在线")).toBe(true);
  // The only section is 项目: nothing waits, nothing is archived, there is no import section.
  expect(app.texts().filter(x => x === "项目")).toEqual(["项目"]);
  expect(app.shows("id:waiting-header")).toBe(false);
  expect(app.shows("id:archived-toggle")).toBe(false);
  expect(app.texts().some(x => /等你处理|从 T3 导入|导入更多/.test(x))).toBe(false);
  // The chevron is drawn in the 20pt column before the name, exactly as on a group that has threads.
  const frame = await frames(app);
  const header = frame(`sidebar-group:${key}`);
  const chevron = frame(`sidebar-group-chevron:${key}`);
  const name = frame(`sidebar-group-name:${key}`);
  expect(chevron.width).toBe(14);
  expect(chevron.height).toBe(14);
  expect(chevron.x - header.x).toBe(4 + 3);
  expect(name.x - header.x).toBe(30);
  expect(header.height).toBeGreaterThanOrEqual(40);
  // It collapses and expands like any group (there are no rows to hide, and none appear).
  expect(collapsedKeys(app)).toEqual([]);
  await app.press(`id:group:${key}`);
  expect(collapsedKeys(app)).toEqual([key]);
  await app.press(`id:group:${key}`);
  expect(collapsedKeys(app)).toEqual([]);
  expect(app.shows(`id:group-machine:${key} >> text:Mac mini (Staging v8)`)).toBe(true);
});

test("a project without a thread has the same header as one with threads, online or on an offline machine", async () => {
  const app = await start("empties");
  await app.waitFor("id:group:platform-web@mbp");
  const frame = await frames(app);
  const keys = ["pay-gateway@mac-mini", "new-service@mac-mini", "platform-web@mbp"];
  const rel = (key: string) => {
    const header = frame(`sidebar-group:${key}`);
    const chevron = frame(`sidebar-group-chevron:${key}`);
    const name = frame(`sidebar-group-name:${key}`);
    return { chevronX: chevron.x - header.x, chevronW: chevron.width, nameX: name.x - header.x, height: header.height };
  };
  for (const key of keys) expect(rel(key)).toEqual(rel(keys[0]!));
  expect(app.shows("id:group-machine:new-service@mac-mini >> text:Mac mini")).toBe(true);
  expect(app.viewStyle("id:group-presence:new-service@mac-mini")?.backgroundColor).toBe(SUCCESS);
  expect(app.shows("id:group-machine:platform-web@mbp >> text:MacBook Pro · 离线")).toBe(true);
  expect(app.viewStyle("id:group-presence:platform-web@mbp")?.backgroundColor).toBe(FILL_STRONG);
  // Nothing is invented under an empty group: the next header follows it, and the thread of the first group stays.
  expect(app.shows("id:thread:t-pay")).toBe(true);
  expect(app.texts().filter(x => x === "项目")).toEqual(["项目"]);
  expect(app.shows("id:waiting-header")).toBe(false);
  // Collapsing the group with a thread hides its row; an empty group's own toggle changes only its own state.
  await app.press("id:group:new-service@mac-mini");
  expect(app.shows("id:thread:t-pay")).toBe(true);
  expect(collapsedKeys(app)).toEqual(["new-service@mac-mini"]);
  await app.press("id:group:pay-gateway@mac-mini");
  expect(app.shows("id:thread:t-pay")).toBe(false);
});

test("sidebar hover card keeps long branch, project, machine and model inside its 288pt frame", async () => {
  for (const id of ["t-pay", "t-sign"]) {
    const app = await start("hoverOverflow");
    await app.waitFor(`id:thread:${id}`);
    await app.hover(`id:thread:${id}`);
    await app.wait(500);
    const frame = await frames(app);
    const card = frame("hover-card");
    expect(card.width).toBeLessThanOrEqual(289);
    const innerRight = card.x + card.width - 13;
    for (const field of ["title", "project", "machine", "branch", "model", "counts"]) {
      const rect = frame(`hover-card:${field}`);
      expect(rect.x).toBeGreaterThanOrEqual(card.x + 13);
      expect(rect.x + rect.width).toBeLessThanOrEqual(innerRight);
    }
  }
});
