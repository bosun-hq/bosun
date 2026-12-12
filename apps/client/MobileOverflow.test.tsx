// Nothing on the iPhone's thread header or settings rows is wider than what holds it: frames measured at 320, 375, 390 and 430pt with
// long names. Headless on the macOS platform at the phone's width (the layout is the same engine; the iOS target needs a device
// runtime): `nsh test MobileOverflow.test.tsx`. The scenes are in testing/MobileOverflowApp.tsx.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

type Rect = { x: number; y: number; w: number; h: number };
type Frames = Record<string, Rect>;

const WIDTHS = [320, 375, 390, 430] as const;
const GAP = 8;
const LONG_MACHINE = "MacBook Pro (Staging QA) 的一台很长很长的机器名称";
const LONG_PROJECT = "bosun-v11-folder-picker.b2ELil.extra-long-project-name";

async function scene(width: number, params: Record<string, string>): Promise<Frames> {
  const app: App = await open("./testing/MobileOverflowApp.tsx", { platform: params.scene === "threads" ? "ios" : "macos", width, height: 700, host: { params } });
  if (params.scene === "threads") await app.waitFor("id:thread:t-pay");
  await app.press("id:probe-frames");
  await app.waitFor("text:/^frames:/");
  const line = app.texts().find((text) => text.startsWith("frames:"))!;
  const out: Frames = {};
  for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) out[name] = { x: x!, y: y!, w: w!, h: h! };
  return out;
}
const right = (r: Rect) => r.x + r.w;
const bottom = (r: Rect) => r.y + r.h;
const EPS = 0.6;
const inside = (inner: Rect, outer: Rect) => inner.x >= outer.x - EPS && right(inner) <= right(outer) + EPS;

const cases: [string, { title?: string; machine?: string; project?: string }][] = [
  ["a long machine name", { machine: LONG_MACHINE }],
  ["a long project name", { project: LONG_PROJECT }],
  ["both long", { machine: LONG_MACHINE, project: LONG_PROJECT }],
  ["no project", { project: "" }],
  ["the reported pair", { machine: "MacBook Pro (Staging QA)", project: "bosun-v11-folder-picker.b2ELil" }],
  ["a long title too", { title: "一个很长很长的线程标题，长到一行放不下，也不能压到按钮上去的那种", machine: LONG_MACHINE, project: LONG_PROJECT }],
];

for (const width of WIDTHS) for (const buttons of [0, 1, 2, 3]) for (const [name, params] of cases) {
  test(`header at ${width}pt, ${buttons} buttons, ${name}: the title block and its presence row stay clear of the buttons`, async () => {
    const f = await scene(width, { scene: "header", buttons: String(buttons), ...params });
    const back = f["touch:mobile-back"]!;
    const block = f["touch:thread-title"]!;
    const presence = f["header:presence"]!;
    const title = f["header:title"]!;
    expect(block).toBeDefined();
    // The block sits 8pt from the back button and from the first right-hand button, or from the header's edge.
    expect(block.x).toBeGreaterThanOrEqual(right(back) + GAP - EPS);
    const firstRight = ["touch:thread-subtasks", "touch:thread-prs", "touch:thread-files"].map((id) => f[id]).filter((r): r is Rect => !!r).sort((a, b) => a.x - b.x)[0];
    expect(!!firstRight).toBe(buttons > 0);
    expect(right(block)).toBeLessThanOrEqual((firstRight ? firstRight.x : width - GAP) - GAP + EPS);
    // Nothing in it is wider than it is.
    expect(inside(presence, block)).toBe(true);
    expect(inside(title, block)).toBe(true);
    // The presence dot keeps its 6pt, and both lines stay one line high.
    expect(f["header:dot"]!.w).toBeGreaterThanOrEqual(6 - EPS);
    expect(presence.h).toBeLessThanOrEqual(16 + EPS);
    expect(title.h).toBeLessThanOrEqual(22 + EPS);
    expect(bottom(presence)).toBeLessThanOrEqual(bottom(block) + EPS);
    // The project is cut before the machine: machine and project are one text cut at its end, so while the machine alone fits
    // (`header:machine-natural` is its width, uncut) the text is wider than it and only the project loses room. The cut itself
    // (where the ellipsis falls) is drawn by the runtime and cannot be read from frames; this is the width it is drawn in.
    const text = f["header:presence-text"]!;
    const machine = f["header:machine-natural"]!;
    expect(inside(text, presence)).toBe(true);
    if (params.machine === undefined && params.project) expect(text.w).toBeGreaterThan(machine.w);
    // A machine is cut itself only when it does not fit alone: then the text has taken all the room the row has.
    if (text.w < machine.w - EPS) expect(right(text)).toBeGreaterThanOrEqual(right(presence) - EPS);
  });
}

const LONG_VALUE = "staging-release.example.test";
const RELAY_CASES: [string, Record<string, string>][] = [
  ["the reported relay row", { scene: "privacy", relay: LONG_VALUE }],
  ["a very long relay address", { scene: "privacy", relay: `relay-production-eu-central-1.${LONG_VALUE}` }],
  ["a long machine name", { scene: "privacy", relay: "relay.example.test", machine: "MacBook Pro (Staging QA) 的一台很长很长的机器名称" }],
];

for (const width of WIDTHS) for (const [name, params] of RELAY_CASES) {
  test(`privacy at ${width}pt, ${name}: the label keeps its line, the status stays, the value gives way inside the row`, async () => {
    const f = await scene(width, params);
    const row = f["row:privacy-relay"]!;
    const label = f["row:privacy-relay:label"]!;
    const value = f["row:privacy-relay:value"]!;
    const status = f["row:privacy-relay:status"]!;
    expect(inside(label, row) && inside(value, row)).toBe(true);
    // 中继 is one line, not one character per line.
    expect(label.h).toBeLessThanOrEqual(22 + EPS);
    expect(label.w).toBeGreaterThanOrEqual(2 * 8);
    // The status is whole and visible; it never leaves the row.
    expect(status.w).toBeGreaterThanOrEqual(20);
    expect(inside(status, row)).toBe(true);
    // Side by side with the label, or under it: never over it.
    const beside = value.x >= right(label) + GAP - EPS;
    const under = value.y >= bottom(label) - EPS;
    expect(beside || under).toBe(true);
    // Under the label it starts where the label starts (left-aligned), with a small gap between the lines.
    if (under && !beside) {
      expect(Math.abs(value.x - label.x)).toBeLessThanOrEqual(1);
      expect(value.y - bottom(label)).toBeGreaterThanOrEqual(1);
    }
    if (params.machine) {
      const dsh = f["row:privacy-dsh:m1"]!;
      const dshLabel = f["row:privacy-dsh:m1:label"]!;
      expect(inside(dshLabel, dsh)).toBe(true);
      expect(inside(f["row:privacy-dsh:m1:value"]!, dsh)).toBe(true);
    }
  });
}

for (const width of WIDTHS) {
  test(`thread list at ${width}pt, machines named at length: every machine name stays inside its row`, async () => {
    const f = await scene(width, { scene: "threads" });
    const lines = Object.keys(f).filter((name) => name.startsWith("row:thread-machine-line:"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const name = f[line.replace("-line", "")]!;
      expect(name).toBeDefined();
      expect(inside(name, f[line]!)).toBe(true);
      expect(right(f[line]!)).toBeLessThanOrEqual(width + EPS);
    }
  });

  test(`thread list filters at ${width}pt: long machine and project filter pills stay inside the viewport without overlapping`, async () => {
    const app: App = await open("./testing/MobileOverflowApp.tsx", { platform: "ios", width, height: 700, host: { params: { scene: "threads" } } });
    await app.waitFor("id:filter-machine");
    await app.press("id:filter-machine");
    await app.waitFor("id:choice:mac-mini");
    await app.press("id:choice:mac-mini");
    await app.press("id:filter-project");
    await app.waitFor("id:choice:bosun-v11-folder-picker.b2ELil.extra-long-project-name");
    await app.press("id:choice:bosun-v11-folder-picker.b2ELil.extra-long-project-name");
    await app.press("id:probe-frames");
    await app.waitFor("text:/^frames:/");
    const line = app.texts().find((text) => text.startsWith("frames:"))!;
    const f: Frames = {};
    for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) f[name] = { x: x!, y: y!, w: w!, h: h! };
    const machine = f["touch:filter-machine"]!;
    const project = f["touch:filter-project"]!;
    expect(machine).toBeDefined();
    expect(project).toBeDefined();
    expect(machine.x).toBeGreaterThanOrEqual(0 - EPS);
    expect(right(machine)).toBeLessThanOrEqual(width + EPS);
    expect(project.x).toBeGreaterThanOrEqual(right(machine) + GAP - EPS);
    expect(right(project)).toBeLessThanOrEqual(width + EPS);
    expect(machine.h).toBeGreaterThanOrEqual(44 - EPS);
    expect(project.h).toBeGreaterThanOrEqual(44 - EPS);
    expect(machine.w).toBeGreaterThanOrEqual(44 - EPS);
    expect(project.w).toBeGreaterThanOrEqual(44 - EPS);
  });

  test(`new thread screen at ${width}pt: long project headline, machine line, mode and composer controls stay inside the viewport`, async () => {
    const app: App = await open("./testing/MobileOverflowApp.tsx", { platform: "ios", width, height: 700, host: { params: { scene: "threads" } } });
    await app.waitFor("id:new-thread");
    await app.press("id:new-thread");
    await app.waitFor("id:new-thread-project");
    await app.press("id:probe-frames");
    await app.waitFor("text:/^frames:/");
    const line = app.texts().find((text) => text.startsWith("frames:"))!;
    const f: Frames = {};
    for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) f[name] = { x: x!, y: y!, w: w!, h: h! };
    for (const key of ["touch:new-thread-project", "touch:new-thread-machine", "touch:runtime-chip", "touch:send"]) {
      const r = f[key]!;
      expect(r).toBeDefined();
      expect(r.x).toBeGreaterThanOrEqual(0 - EPS);
      expect(right(r)).toBeLessThanOrEqual(width + EPS);
      expect(r.h).toBeGreaterThanOrEqual(44 - EPS);
    }
    const mode = f["touch:new-thread-mode"] ?? f["row:new-thread-mode"]!;
    const path = f["row:new-thread-path"]!;
    const branch = f["row:new-thread-branch"]!;
    expect(mode).toBeDefined();
    expect(path).toBeDefined();
    expect(branch).toBeDefined();
    expect(right(mode)).toBeLessThanOrEqual(width + EPS);
    expect(path.x).toBeGreaterThanOrEqual(0 - EPS);
    expect(right(path)).toBeLessThanOrEqual(mode.x + EPS);
    expect(branch.x).toBeGreaterThanOrEqual(0 - EPS);
    expect(right(branch)).toBeLessThanOrEqual(mode.x + EPS);
    // Long path wraps across lines instead of truncating decision-critical directory context.
    if (width <= 390) expect(path.h).toBeGreaterThan(22);
    expect(right(f["touch:send"]!)).toBeLessThanOrEqual(width + EPS);
  });

  test(`project sheet at ${width}pt: search bar meets 44pt and long machine/project rows stay inside the viewport`, async () => {
    const app: App = await open("./testing/MobileOverflowApp.tsx", { platform: "ios", width, height: 700, host: { params: { scene: "threads" } } });
    await app.waitFor("id:new-thread");
    await app.press("id:new-thread");
    await app.waitFor("id:new-thread-project");
    await app.press("id:new-thread-project");
    await app.waitFor("id:project-sheet");
    await app.press("id:project:remote:github.com/acme/app");
    await app.press("id:probe-frames");
    await app.waitFor("text:/^frames:/");
    const line = app.texts().find((text) => text.startsWith("frames:"))!;
    const f: Frames = {};
    for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) f[name] = { x: x!, y: y!, w: w!, h: h! };
    for (const key of ["touch:project-sheet-close", "touch:project:mac-mini/prj_pay-gateway", "touch:member:mac-mini/prj_berth"]) {
      const r = f[key]!;
      expect(r).toBeDefined();
      expect(r.x).toBeGreaterThanOrEqual(0 - EPS);
      expect(right(r)).toBeLessThanOrEqual(width + EPS);
      expect(r.h).toBeGreaterThanOrEqual(44 - EPS);
    }
    // Expanded same-repo member row must keep its path visible instead of crushing it to 0pt beside a long machine name.
    expect(app.texts()).toContain("~/Desktop/project/berth");
    const search = f["touch:project-query"]!;
    expect(search).toBeDefined();
    expect(search.h).toBeGreaterThanOrEqual(44 - EPS);
    expect(right(search)).toBeLessThanOrEqual(width + EPS);
  });
}

test("mode sheet in landscape (640x320): header and close button stay inside the viewport", async () => {
  const app: App = await open("./testing/MobileOverflowApp.tsx", { platform: "ios", width: 640, height: 320, host: { params: { scene: "threads" } } });
  await app.waitFor("id:thread:t-pay");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:thread-title");
  await app.press("id:thread-title");
  await app.waitFor("id:mode-sheet");
  await app.press("id:probe-frames");
  await app.waitFor("text:/^frames:/");
  const line = app.texts().find((text) => text.startsWith("frames:"))!;
  const f: Frames = {};
  for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) f[name] = { x: x!, y: y!, w: w!, h: h! };
  const close = f["touch:mode-close"]!;
  expect(close).toBeDefined();
  expect(close.y).toBeGreaterThanOrEqual(0 - EPS);
  expect(right(close)).toBeLessThanOrEqual(640 + EPS);
});

for (const width of WIDTHS) {
  test(`account page at ${width}pt: device rows stay compact and remove confirmation stays inside the viewport`, async () => {
    const app: App = await open("./testing/MobileOverflowApp.tsx", { platform: "ios", width, height: 700, host: { params: { scene: "account" } } });
    await app.waitFor("id:device:demo-linux");
    await app.press("id:probe-frames");
    await app.waitFor("text:/^frames:/");
    const read = () => {
      const line = app.texts().find((text) => text.startsWith("frames:"))!;
      const out: Frames = {};
      for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) out[name] = { x: x!, y: y!, w: w!, h: h! };
      return out;
    };
    const before = read();
    const demoLinux = before["touch:device:demo-linux"]!;
    expect(demoLinux).toBeDefined();
    expect(right(demoLinux)).toBeLessThanOrEqual(width + EPS);
    // Detail must not be crushed into a 4-line narrow vertical column beside status.
    expect(demoLinux.h).toBeLessThanOrEqual(84 + EPS);
    await app.press("id:device:mini");
    await app.waitFor("id:device-action:remove");
    await app.press("id:device-action:remove");
    await app.waitFor("id:remove-sheet:confirm");
    await app.press("id:probe-frames");
    await app.waitUntil(() => {
      const line = app.texts().find((text) => text.startsWith("frames:")) ?? "";
      return line.includes("remove-sheet:confirm");
    });
    const after = read();
    const confirm = after["touch:remove-sheet:confirm"]!;
    const cancel = after["touch:remove-sheet:cancel"]!;
    expect(confirm).toBeDefined();
    expect(cancel).toBeDefined();
    expect(confirm.x).toBeGreaterThanOrEqual(0 - EPS);
    expect(right(confirm)).toBeLessThanOrEqual(width + EPS);
    expect(right(cancel)).toBeLessThanOrEqual(width + EPS);
    // Confirm pill must take full width on mobile so long device names wrap inside the pill instead of overflowing fixed 44pt bounds.
    expect(confirm.w).toBeGreaterThanOrEqual(width - 48 - EPS);
    expect(confirm.h).toBeGreaterThanOrEqual(44 - EPS);
    expect(bottom(confirm)).toBeLessThanOrEqual(cancel.y + EPS);
    expect(bottom(cancel)).toBeLessThanOrEqual(700 + EPS);
  });

  test(`login methods page at ${width}pt: email row, action buttons, and 6-digit OTP stay inside the viewport`, async () => {
    const app: App = await open("./testing/MobileOverflowApp.tsx", { platform: "ios", width, height: 700, host: { params: { scene: "login" } } });
    await app.waitFor("id:login-email-change");
    const read = async (mustContain: string) => {
      await app.press("id:probe-frames");
      await app.waitUntil(() => (app.texts().find((text) => text.startsWith("frames:")) ?? "").includes(mustContain));
      const line = app.texts().find((text) => text.startsWith("frames:"))!;
      const out: Frames = {};
      for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) out[name] = { x: x!, y: y!, w: w!, h: h! };
      return out;
    };
    const list = await read("login-email-change");
    for (const key of ["touch:login-email-change", "touch:login-github-unlink", "touch:login-recovery-open"]) {
      const r = list[key]!;
      expect(r).toBeDefined();
      expect(r.x).toBeGreaterThanOrEqual(0 - EPS);
      expect(right(r)).toBeLessThanOrEqual(width + EPS);
      expect(r.h).toBeGreaterThanOrEqual(44 - EPS);
    }
    const pill = list["row:login-email:email:pill"]!;
    const btn = list["touch:login-email-change"]!;
    expect(pill).toBeDefined();
    expect(right(pill)).toBeLessThanOrEqual(width + EPS);
    // Pill and action button must never overlap horizontally or vertically.
    const clearH = right(pill) <= btn.x + EPS || right(btn) <= pill.x + EPS;
    const clearV = bottom(pill) <= btn.y + EPS || bottom(btn) <= pill.y + EPS;
    expect(clearH || clearV).toBe(true);
    await app.press("id:login-email-change");
    await app.waitFor("id:login-email-input");
    await app.type("id:login-email-input", "new.long.address@example.test");
    await app.press("id:login-email-send");
    await app.waitFor("id:login-email-otp");
    const otpFrames = await read("row:login-email-otp");
    expect(right(otpFrames["touch:login-email-confirm"]!)).toBeLessThanOrEqual(width + EPS);
    expect(right(otpFrames["touch:login-email-back"]!)).toBeLessThanOrEqual(width + EPS);
    const otp = otpFrames["row:login-email-otp"]!;
    expect(otp).toBeDefined();
    expect(right(otp)).toBeLessThanOrEqual(width - 16 + EPS);
  });

  test(`machine detail at ${width}pt: long runtime version never overlaps login status`, async () => {
    const f = await scene(width, { scene: "machine" });
    const version = f["row:runtime:claude:version"]!;
    const login = f["row:runtime:claude:login"]!;
    expect(version).toBeDefined();
    expect(login).toBeDefined();
    expect(right(login)).toBeLessThanOrEqual(width + EPS);
    expect(right(version)).toBeLessThanOrEqual(width + EPS);
    expect(version.y + version.h).toBeLessThanOrEqual(login.y + EPS);
  });

  test(`github PR summary at ${width}pt: failed-checks note aligns with tabs and segmented track stays compact inside 44pt targets`, async () => {
    const app: App = await open("./testing/MobileOverflowApp.tsx", { platform: "ios", width, height: 700, host: { params: { scene: "github" } } });
    await app.waitFor("id:github-failed-note");
    await app.press("id:probe-frames");
    await app.waitUntil(() => (app.texts().find((text) => text.startsWith("frames:")) ?? "").includes("row:github-failed-note"));
    const line = app.texts().find((text) => text.startsWith("frames:"))!;
    const f: Frames = {};
    for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) f[name] = { x: x!, y: y!, w: w!, h: h! };
    const note = f["row:github-failed-note"]!;
    const track = f["row:github-tabs-track"]!;
    const tab = f["touch:github-tab:summary"]!;
    expect(note).toBeDefined();
    expect(track).toBeDefined();
    expect(tab).toBeDefined();
    // Failed-checks note must align flush with the PR tabs (no double mx-5 inside px-5).
    expect(Math.abs(note.x - track.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(note.w - track.w)).toBeLessThanOrEqual(1);
    // Segmented control visual track stays sleek (<= 36pt) while its hit targets remain >= 44pt.
    expect(track.h).toBeLessThanOrEqual(36 + EPS);
    expect(tab.h).toBeGreaterThanOrEqual(44 - EPS);
  });

  test(`usage cost chart (7d) at ${width}pt: X-axis labels never overlap and ticks stay inside chart bounds`, async () => {
    const app: App = await open("./testing/MobileOverflowApp.tsx", { platform: "ios", width, height: 700, host: { params: { scene: "usage", usageMode: "cost" } } });
    await app.waitFor("id:usage-tab:0");
    await app.press("id:usage-tab:0");
    await app.waitFor("id:usage-chart");
    await app.press("id:probe-frames");
    await app.waitUntil(() => (app.texts().find((text) => text.startsWith("frames:")) ?? "").includes("row:usage-chart"));
    const line = app.texts().find((text) => text.startsWith("frames:"))!;
    const f: Frames = {};
    for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) f[name] = { x: x!, y: y!, w: w!, h: h! };
    const chart = f["row:usage-chart"]!;
    expect(chart).toBeDefined();
    // Every Y-axis tick stays inside the chart vertically (top tick must not poke above chart.y) and within the left gutter.
    const yticks = Object.entries(f).filter(([k]) => k.startsWith("row:usage-ytick:")).map(([, r]) => r);
    expect(yticks.length).toBeGreaterThan(0);
    for (const tick of yticks) {
      expect(tick.y).toBeGreaterThanOrEqual(chart.y - EPS);
      expect(tick.x).toBeGreaterThanOrEqual(chart.x - EPS);
      expect(tick.h).toBeLessThanOrEqual(18 + EPS);
    }
    const maxYTickRight = Math.max(...yticks.map((t) => right(t)));
    // Visible X-axis labels stay within the plot area (right of Y-axis ticks, inside chart right edge) and never overlap each other.
    const xlabels = Object.entries(f)
      .filter(([k]) => k.startsWith("row:usage-xlabel:"))
      .sort(([a], [b]) => Number(a.split(":").pop()) - Number(b.split(":").pop()))
      .map(([, r]) => r);
    expect(xlabels.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < xlabels.length; i++) {
      const cur = xlabels[i]!;
      expect(cur.x).toBeGreaterThanOrEqual(maxYTickRight + 2 - EPS);
      expect(right(cur)).toBeLessThanOrEqual(right(chart) + EPS);
      if (i > 0) expect(cur.x).toBeGreaterThanOrEqual(right(xlabels[i - 1]!) + 2 - EPS);
    }
  });

  test(`usage limits at ${width}pt: offline machine SilentRow does not crush name and 100% pace tick stays in bar`, async () => {
    const app: App = await open("./testing/MobileOverflowApp.tsx", { platform: "ios", width, height: 700, host: { params: { scene: "usage", usageMode: "limits" } } });
    await app.waitFor("id:usage-limits-machines");
    await app.press("id:probe-frames");
    await app.waitUntil(() => (app.texts().find((text) => text.startsWith("frames:")) ?? "").includes("row:silent:limit-machine:mbp"));
    const line = app.texts().find((text) => text.startsWith("frames:"))!;
    const f: Frames = {};
    for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) f[name] = { x: x!, y: y!, w: w!, h: h! };
    const row = f["row:silent:limit-machine:mbp"]!;
    const name = f["row:silent:limit-machine:mbp:name"]!;
    const notice = f["row:silent:limit-machine:mbp:text"]!;
    expect(inside(name, row)).toBe(true);
    expect(inside(notice, row)).toBe(true);
    // Long machine name must not be crushed to a narrow sliver beside the long offline notice.
    expect(name.w).toBeGreaterThanOrEqual(row.w - 40);
    expect(notice.y >= bottom(name) - EPS || notice.x >= right(name) + 4 - EPS).toBe(true);
    const bar = f["row:bar:limit:Claude Code:five_hour:bar"]!;
    const pace = f["row:bar:limit:Claude Code:five_hour:bar:pace"]!;
    expect(bar).toBeDefined();
    expect(pace).toBeDefined();
    expect(pace.x).toBeGreaterThanOrEqual(bar.x - EPS);
    expect(right(pace)).toBeLessThanOrEqual(right(bar) + EPS);
  });

  test(`mobile composer at ${width}pt: long model chip and queued message stay inside composer bounds`, async () => {
    const app: App = await open("./testing/MobileOverflowApp.tsx", { platform: "ios", width, height: 700, host: { params: { scene: "composer" } } });
    await app.waitFor("id:composer");
    await app.type("id:composer", "继续");
    await app.waitFor("id:mode");
    await app.press("id:probe-frames");
    await app.waitUntil(() => (app.texts().find((text) => text.startsWith("frames:")) ?? "").includes("row:composer-bar"));
    const line = app.texts().find((text) => text.startsWith("frames:"))!;
    const f: Frames = {};
    for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) f[name] = { x: x!, y: y!, w: w!, h: h! };
    const bar = f["row:composer-bar"]!;
    const attach = f["touch:attach"]!;
    const model = f["touch:model"]!;
    const modelText = f["row:model-text"]!;
    const mode = f["touch:mode"]!;
    const send = f["touch:send"]!;
    const qRow = f["row:queued-row:0"]!;
    const qText = f["row:queued-text:0"]!;
    const qRemove = f["touch:queued-remove:0"]!;
    expect(inside(attach, bar)).toBe(true);
    expect(inside(model, bar)).toBe(true);
    expect(inside(modelText, model)).toBe(true);
    expect(inside(mode, bar)).toBe(true);
    expect(inside(send, bar)).toBe(true);
    expect(right(attach)).toBeLessThanOrEqual(model.x + EPS);
    expect(right(model)).toBeLessThanOrEqual(mode.x + EPS);
    expect(right(mode)).toBeLessThanOrEqual(send.x + EPS);
    expect(send.w).toBeGreaterThanOrEqual(44 - EPS);
    expect(mode.w).toBeGreaterThanOrEqual(44 - EPS);
    expect(right(qRow)).toBeLessThanOrEqual(width + EPS);
    expect(inside(qText, qRow)).toBe(true);
    expect(inside(qRemove, qRow)).toBe(true);
    expect(right(qText)).toBeLessThanOrEqual(qRemove.x + EPS);
    expect(qRemove.w).toBeGreaterThanOrEqual(44 - EPS);
  });
}

test("github error state in landscape (640x320): scrolls cleanly without overlapping header or footer", async () => {
  const app: App = await open("./testing/MobileOverflowApp.tsx", { platform: "ios", width: 640, height: 320, host: { params: { scene: "github", ghMode: "error" } } });
  await app.waitFor("id:github-command");
  await app.press("id:probe-frames");
  await app.waitUntil(() => (app.texts().find((text) => text.startsWith("frames:")) ?? "").includes("row:github-error-icon"));
  const line = app.texts().find((text) => text.startsWith("frames:"))!;
  const f: Frames = {};
  for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) f[name] = { x: x!, y: y!, w: w!, h: h! };
  const back = f["touch:mobile-back"]!;
  const icon = f["row:github-error-icon"]!;
  const foot = f["row:github-foot"]!;
  expect(icon.y).toBeGreaterThanOrEqual(bottom(back) - EPS);
  expect(bottom(foot)).toBeLessThanOrEqual(320 + EPS);
  await app.scroll("id:github-error", 160);
  await app.waitFor("id:github-retry");
});

const ROW_CASES: [string, { label: string; value: string }][] = [
  ["a short pair", { label: "聊天", value: "默认" }],
  ["a long value", { label: "中继", value: `已连接 · ${LONG_VALUE}` }],
  ["a long label", { label: "聊天中的工具调用方式与显示的细节设置项目", value: "默认" }],
  ["both long", { label: "聊天中的工具调用方式与显示的细节设置项目", value: `已连接 · ${LONG_VALUE}.and.more.labels.example` }],
];

for (const width of WIDTHS) for (const [name, params] of ROW_CASES) {
  test(`value and picker rows at ${width}pt, ${name}: label and value stay in the row and never overlap`, async () => {
    const f = await scene(width, { scene: "rows", ...params });
    for (const id of ["value-row", "picker-row"]) {
      const row = f[`row:${id}`]!;
      const label = f[`row:${id}:label`]!;
      const value = f[`row:${id}:value`]!;
      expect(inside(label, row)).toBe(true);
      expect(inside(value, row)).toBe(true);
      expect(value.x >= right(label) + GAP - EPS || value.y >= bottom(label) - EPS).toBe(true);
      // A short label is one line whatever the value does.
      if (params.label.length <= 4) expect(label.h).toBeLessThanOrEqual(22 + EPS);
      // The row is at least 44pt tall and grows when the value goes under the label.
      expect(row.h).toBeGreaterThanOrEqual(44 - EPS);
      // Under the label the value starts where the label starts, with a small gap; beside it, it ends at the row's right edge.
      if (value.y >= bottom(label) - EPS) {
        expect(Math.abs(value.x - label.x)).toBeLessThanOrEqual(1);
        expect(value.y - bottom(label)).toBeGreaterThanOrEqual(1);
      } else {
        expect(Math.abs(right(value) - right(row))).toBeLessThanOrEqual(1);
      }
    }
  });
}

const centreY = (r: Rect) => r.y + r.h / 2;
for (const width of WIDTHS) {
  test(`a short pair at ${width}pt is one line, vertically centred in its row, value at the right: ValueRow, PickerRow and Fact`, async () => {
    const rows = await scene(width, { scene: "rows", label: "聊天", value: "默认" });
    const facts = await scene(width, { scene: "privacy" });
    const samples: [string, Frames][] = [["value-row", rows], ["picker-row", rows], ["privacy-e2e", facts]];
    for (const [id, f] of samples) {
      const row = f[`row:${id}`]!;
      const label = f[`row:${id}:label`]!;
      const value = f[`row:${id}:value`]!;
      expect(label.h).toBeLessThanOrEqual(22 + EPS);
      // One line: label and value side by side on the same centre line, and that line is the row's.
      expect(Math.abs(centreY(label) - centreY(row))).toBeLessThanOrEqual(1);
      expect(Math.abs(centreY(value) - centreY(row))).toBeLessThanOrEqual(1);
      expect(value.x).toBeGreaterThanOrEqual(right(label) + GAP - EPS);
      expect(Math.abs(right(value) - right(row))).toBeLessThanOrEqual(1);
    }
  });
}
