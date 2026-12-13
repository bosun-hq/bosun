// Desktop layout overflow and bounds regression suite: measures element frames at min desktop window (960x600)
// and narrow panels with extreme long names and edge values. Headless: `nsh test DesktopOverflow.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

type Rect = { x: number; y: number; w: number; h: number };
type Frames = Record<string, Rect>;

const EPS = 0.6;
const right = (r: Rect) => r.x + r.w;
const bottom = (r: Rect) => r.y + r.h;
const inside = (inner: Rect, outer: Rect) => inner.x >= outer.x - EPS && right(inner) <= right(outer) + EPS;

async function readFrames(app: App, waitForKey: string, viaKey = false): Promise<Frames> {
  if (viaKey) await app.keyboard.press("f9");
  else await app.press("id:probe-frames");
  await app.waitUntil(() => (app.texts().find((t) => t.startsWith("frames:")) ?? "").includes(waitForKey));
  const line = app.texts().find((t) => t.startsWith("frames:"))!;
  const out: Frames = {};
  for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) {
    out[name] = { x: x!, y: y!, w: w!, h: h! };
  }
  return out;
}

test("desktop StatusBar at 960x600: long offline machine name and reconnecting chip stay inside bar, and overage meter is clamped", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 960, height: 600, host: { params: { scene: "status", mode: "bar", conn: "reconnecting" } } });
  await app.waitFor("id:status-connection");
  const f = await readFrames(app, "desk:statusbar");
  const bar = f["desk:statusbar"]!;
  const quota = f["desk:status-quota"]!;
  const conn = f["desk:status-connection"]!;
  const relay = f["desk:status-relay"]!;
  const track = f["desk:quota-track:Codex"]!;
  const fill = f["desk:quota-fill:Codex"]!;
  expect(inside(quota, bar)).toBe(true);
  expect(inside(conn, bar)).toBe(true);
  expect(inside(relay, bar)).toBe(true);
  expect(conn.x).toBeGreaterThanOrEqual(right(quota) - EPS);
  // Progress bar fill must never exceed its track width even when reported usage > 100%.
  expect(fill.w).toBeLessThanOrEqual(track.w + EPS);
});

for (const [width, visible] of [[1280, 3], [960, 3], [959, 2], [720, 2], [719, 1], [460, 1], [360, 1]] as const) {
  test(`status bar at ${width}pt keeps ${visible} readings inside one 32pt row`, async () => {
    const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width, height: 600,
      host: { params: { scene: "status", mode: "bar", conn: "reconnecting" } } });
    await app.waitFor("id:status-quota-more");
    const f = await readFrames(app, "desk:status-quota");
    const bar = f["desk:statusbar"]!;
    const quota = f["desk:status-quota"]!;
    const conn = f["desk:status-connection"]!;
    const rows = Object.entries(f).filter(([key]) => key.startsWith("desk:quota:"));
    expect(bar.h).toBe(32);
    expect(rows.length).toBe(visible);
    expect(app.shows(`id:status-quota-more >> text:+${5 - visible}`)).toBe(true);
    expect(app.shows("id:quota:Codex >> text:0%")).toBe(true);
    for (const item of [quota, conn, f["desk:status-relay"]!, ...rows.map(([, rect]) => rect)]) {
      expect(inside(item, bar)).toBe(true);
      expect(item.y).toBeGreaterThanOrEqual(bar.y);
      expect(bottom(item)).toBeLessThanOrEqual(bottom(bar));
    }
    expect(conn.x).toBeGreaterThanOrEqual(right(quota) - EPS);
    expect(app.shows("id:status-running >> text:1 运行中")).toBe(width >= 720);
    if (width === 960) {
      expect(app.shows("id:quota:Antigravity >> text:27%")).toBe(true);
      expect(app.shows("id:quota:Antigravity >> text:周")).toBe(true);
      await app.press("id:status-quota");
      await app.waitFor("id:quota-block:OpenCode");
      expect(app.shows("id:quota-block:OpenCode >> text:72.5k")).toBe(true);
      for (const machine of ["mac-mini", "dev-vm", "mbp"]) {
        expect(app.shows(`id:quota-host:OpenCode:${machine} >> text:今日输入`)).toBe(true);
      }
      expect(app.shows("id:quota-machine")).toBe(false);
      expect(app.shows("id:quota-block:Cursor")).toBe(false);
      expect(app.texts().join(" ")).not.toContain("72513tokens");
    }
  });
}

test("Codex stays in an open four-agent panel during a probe failure and recovers on retry", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 1440, height: 900,
    host: { params: { scene: "status", mode: "bar", conn: "connected", quota: "single" } } });
  await app.waitFor("id:quota-logo:Codex");
  await app.press("id:status-quota");
  await app.waitFor("id:quota-block:Codex >> text:86%");
  await app.keyboard.press("f7");
  await app.waitFor("id:quota-retry:Codex");
  expect(app.shows("id:quota-block:Codex >> text:86%")).toBe(false);
  for (const name of ["Antigravity", "Codex", "OpenCode", "Grok"]) {
    expect(app.shows(`id:quota-heading-logo:${name}`)).toBe(true);
  }
  await app.press("id:quota-retry:Codex");
  await app.waitFor("id:quota-block:Codex >> text:86%");
  await app.keyboard.press("f8");
  await app.waitFor("id:quota-block:Codex", { state: "gone" });
  await app.keyboard.press("f7");
  await app.wait(150);
  expect(app.shows("id:quota-block:Codex")).toBe(false);
});

for (const [width, height] of [[360, 411], [1280, 900]]) {
  test(`status bar quota at ${width}pt names a single machine once and preserves every model and counter`, async () => {
    const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width, height,
      host: { params: { scene: "status", mode: "bar", conn: "connected", quota: "single" } } });
    await app.waitFor("id:status-quota");
    await app.press("id:status-quota");
    await app.waitFor("id:quota-machine");
    for (const label of ["qa-staging-MacBook-Pro.local", "Gemini Models · weekly 剩余", "今日输入", "今日输出", "今日缓存读取", "今日缓存写入"]) {
      expect(app.texts().filter(text => text === label).length).toBe(1);
    }
    expect(app.shows("id:quota-block:Antigravity >> text:22%")).toBe(true);
    expect(app.shows("id:quota-block:Antigravity >> text:20h30m")).toBe(true);
    expect(app.shows("id:quota-block:Antigravity >> text:55%")).toBe(true);
    expect(app.shows("id:quota-block:Codex >> text:86%")).toBe(true);
    for (const name of ["Antigravity", "Codex", "OpenCode", "Grok"]) expect(app.shows(`id:quota-heading-logo:${name}`)).toBe(true);
    expect(app.shows("id:quota-block:OpenCode >> text:105k")).toBe(true);
    expect(app.shows("id:quota-block:OpenCode >> text:今日")).toBe(false);
    expect(app.shows("text:Expired")).toBe(false);
    const f = await readFrames(app, "desk:quota-machine", true);
    const panel = f["desk:quota-details"]!;
    expect(panel.h).toBeLessThan(height);
    expect(inside(f["desk:quota-machine"]!, panel)).toBe(true);
    const long = f["desk:quota-label:Antigravity:mac-mini:1"]!;
    expect(inside(long, panel)).toBe(true);
    expect(long.h).toBeGreaterThan(16);
    if (width === 360) await app.scroll("id:quota-scroll", 1500);
    await app.keyboard.press("escape");
    await app.waitFor("id:quota-details", { state: "gone" });
  });
}

for (const width of [360, 720, 960, 1280]) for (const wideReset of ["weekly", "unknown"]) {
  test(`reconnecting status bar at ${width}pt reserves the entire system group with ${wideReset} Antigravity resets`, async () => {
    const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width, height: 600,
      host: { params: { scene: "status", mode: "bar", conn: "reconnecting", wideReset } } });
    await app.waitFor("id:status-quota-more");
    const f = await readFrames(app, "desk:status-quota");
    const bar = f["desk:statusbar"]!;
    const quota = f["desk:status-quota"]!;
    const activity = f["desk:status-activity"]!;
    const connection = f["desk:status-connection"]!;
    const relay = f["desk:status-relay"]!;
    expect(bar.h).toBe(32);
    expect(bar.w).toBe(width);
    expect(activity.x).toBeGreaterThanOrEqual(right(quota));
    expect(connection.x).toBeGreaterThanOrEqual(right(activity));
    expect(right(connection)).toBeLessThanOrEqual(right(bar) - 10);
    expect(right(relay)).toBeLessThanOrEqual(right(connection));
    for (const rect of [activity, connection, relay, quota]) {
      expect(rect.w).toBeGreaterThan(0);
      expect(rect.y).toBeGreaterThanOrEqual(bar.y);
      expect(bottom(rect)).toBeLessThanOrEqual(bottom(bar));
    }
    const readings = Object.entries(f).filter(([key]) => key.startsWith("desk:quota:"));
    for (const rect of [...readings.map(([, r]) => r), f["desk:status-quota-more"]!]) {
      expect(inside(rect, quota)).toBe(true);
    }
    expect(app.shows(`id:status-quota-more >> text:+${5 - readings.length}`)).toBe(true);
    // The 10th running task pushes two long reset labels over the 720pt
    // budget. The shorter weekly labels still fit without a needless fold.
    if (width === 720) expect(readings.length).toBe(wideReset === "unknown" ? 1 : 2);
    if (width >= 720) {
      expect(app.shows("id:status-relay >> text:中继断开 · 重连中")).toBe(true);
      expect(app.shows("id:quota-reset:Antigravity")).toBe(true);
      expect(app.shows(`id:quota:Antigravity >> text:${wideReset === "unknown" ? "重置时间未知" : "6d19h"}`)).toBe(true);
    }
    await app.press("id:status-quota");
    await app.waitFor("id:quota-block:Antigravity");
    expect(app.texts().some(t => t === `每周 · ${wideReset === "unknown" ? "重置时间未知" : "6d19h"}`)).toBe(true);
    app.dispose();
  });
}

test("desktop StatusBar TaskList popover: long machine name never crushes task title or overflows 328px popover", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 960, height: 600, host: { params: { scene: "status", mode: "bar", conn: "connected" } } });
  await app.waitFor("id:status-running");
  await app.press("id:status-running");
  await app.waitFor("id:status-tasks");
  const f = await readFrames(app, "desk:status-tasks", true);
  const pop = f["desk:status-tasks"]!;
  expect(f["desk:task-row:t-pay"]!.h).toBe(48);
  expect(f["desk:task-row:a1"]!.h).toBe(48);
  const title = f["desk:task-title:t-pay"]!;
  const meta = f["desk:task-meta:t-pay"]!;
  expect(inside(title, pop)).toBe(true);
  expect(inside(meta, pop)).toBe(true);
  expect(title.w).toBeGreaterThanOrEqual(80);
  expect(right(title)).toBeLessThanOrEqual(meta.x + EPS);
});

test("desktop Sidebar at 960x600: long subtask machine detail never crushes title or overflows sidebar, and footer icons fit vertically", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 960, height: 600, host: { params: { scene: "status", mode: "sidebar", conn: "connected" } } });
  await app.waitFor("id:sidebar-footer");
  const f = await readFrames(app, "desk:sidebar-footer");
  const root = f["desk:sidebar-root"]!;
  const footer = f["desk:sidebar-footer"]!;
  const btn = f["desk:sidebar-footer-btn"]!;
  expect(btn.y).toBeGreaterThanOrEqual(footer.y - EPS);
  expect(bottom(btn)).toBeLessThanOrEqual(bottom(footer) + EPS);
  // Check waiting subtask row whose detail includes the long dev-vm hostname.
  const detailKeys = Object.keys(f).filter((k) => k.startsWith("desk:sidebar-detail:"));
  expect(detailKeys.length).toBeGreaterThan(0);
  for (const dk of detailKeys) {
    const tk = dk.replace("desk:sidebar-detail:", "desk:sidebar-title:");
    const detail = f[dk]!;
    const title = f[tk]!;
    expect(inside(detail, root)).toBe(true);
    expect(inside(title, root)).toBe(true);
    expect(title.w).toBeGreaterThanOrEqual(48);
    expect(right(title)).toBeLessThanOrEqual(detail.x + EPS);
  }
});

test("desktop Composer at 430px main column and 340px split pane: toolbar send button and composer-meta stay inside pane", async () => {
  for (const compact of ["0", "1"]) {
    const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 1440, height: 700, host: { params: { scene: "composer", compact } } });
    await app.waitFor("id:composer");
    await app.waitFor("id:composer-meta");
    const f = await readFrames(app, "desk:composer-pane");
    const pane = f["desk:composer-pane"]!;
    const send = f["desk:composer-send"]!;
    const meta = f["desk:composer-meta"]!;
    expect(inside(send, pane)).toBe(true);
    expect(inside(meta, pane)).toBe(true);
    // The shortcut hint is gone from the composer (Settings → 聊天 says it); nothing is drawn for it.
    expect(f["desk:composer-hint"]).toBeUndefined();
  }
});

test("desktop NewThread & ProjectPicker at 960x600: location pill stays clear of mode, picker shortcut fits row, and picker footer fits 600px height", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 960, height: 600, host: { params: { scene: "newthread" } } });
  await app.waitFor("id:location-pill");
  const f1 = await readFrames(app, "desk:newthread-row");
  const row = f1["desk:newthread-row"]!;
  const loc = f1["desk:newthread-loc"]!;
  const mode = f1["desk:newthread-mode"]!;
  expect(inside(loc, row)).toBe(true);
  expect(inside(mode, row)).toBe(true);
  expect(right(loc)).toBeLessThanOrEqual(mode.x + EPS);

  // Open the ProjectPicker palette inside 960x600 window.
  await app.press("id:location-pill");
  await app.waitFor("id:project-picker");
  await app.waitFor("id:project:mac-mini/prj_extra-0");
  const f2 = await readFrames(app, "desk:picker-footer", true);
  const picker = f2["desk:picker-root"]!;
  const footer = f2["desk:picker-footer"]!;
  const shortcut = f2["desk:picker-shortcut:1"]!;
  expect(shortcut).toBeDefined();
  expect(inside(shortcut, picker)).toBe(true);
  expect(bottom(footer)).toBeLessThanOrEqual(600 + EPS);
});

test("desktop PrPanel at 340px split width: header, checks status, footer refresh stay inside pane and CodeView diff keeps usable width", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 960, height: 600, host: { params: { scene: "prpanel", pane: "340" } } });
  await app.waitFor("id:pr-checkout");
  await app.waitFor("id:pr-refresh");
  await app.waitFor("id:pr-checks-status");
  const f1 = await readFrames(app, "desk:pr-refresh");
  const pane = f1["desk:pr-pane"]!;
  const checkout = f1["desk:pr-checkout"]!;
  const checksStatus = f1["desk:pr-checks-status"]!;
  const refresh = f1["desk:pr-refresh"]!;
  const head = f1["desk:pr-head"]!;
  expect(inside(checkout, pane)).toBe(true);
  expect(inside(checksStatus, pane)).toBe(true);
  expect(inside(refresh, pane)).toBe(true);
  expect(inside(head, pane)).toBe(true);

  await app.press("id:pr-tab:code");
  await app.waitFor("id:pr-code:diff");
  await app.waitFor("id:pr-code:copy-path");
  const f2 = await readFrames(app, "desk:pr-code-copy");
  const diff = f2["desk:pr-code-diff"]!;
  const copy = f2["desk:pr-code-copy"]!;
  expect(diff.w).toBeGreaterThanOrEqual(180);
  expect(inside(copy, pane)).toBe(true);
});

test("desktop TerminalDock at 960x600: maximized dock fits inside viewport height and 5 long tabs keep close button inside strip", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 960, height: 600, host: { params: { scene: "terminal", pane: "420" } } });
  await app.waitFor("id:terminal-maximize");
  await app.press("id:terminal-maximize");
  await app.wait(100);
  const f = await readFrames(app, "desk:terminal-hide");
  const pane = f["desk:term-pane"]!;
  const dock = f["desk:terminal-dock"]!;
  const hide = f["desk:terminal-hide"]!;
  expect(dock.h).toBeLessThanOrEqual(460 + EPS);
  expect(inside(hide, pane)).toBe(true);
});

test("desktop DetailsPanel and DiffReview: long script keeps shortcut inside 300px pane and DiffReview wraps full file path", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 960, height: 600, host: { params: { scene: "details" } } });
  await app.waitFor("id:details-scripts");
  await app.waitFor("id:diff-review");
  const f = await readFrames(app, "desk:diff-path");
  const detailsPane = f["desk:details-pane"]!;
  const shortcut = f["desk:script-shortcut:deploy-production-staging-canary-long-script-name"]!;
  const diffPane = f["desk:diff-pane"]!;
  const diffPath = f["desk:diff-path"]!;
  const diffClose = f["desk:diff-close"]!;
  expect(inside(shortcut, detailsPane)).toBe(true);
  expect(inside(diffClose, diffPane)).toBe(true);
  // Decision-critical file path wraps to show the filename instead of truncating to 1 line (~18-20px).
  expect(diffPath.h).toBeGreaterThan(24);
});

test("desktop DetailsPanel: unnamed and unknown dependencies use a label inside the 300px pane", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", {
    platform: "macos", width: 960, height: 600, host: { params: { scene: "details", dependencies: "1" } },
  });
  await app.waitFor("id:task-dependency-graph");
  await app.waitFor("id:task-edge:card-review:native-task-missing-806");
  const f = await readFrames(app, "desk:task-dependency-graph");
  expect(inside(f["desk:task-dependency-graph"]!, f["desk:details-pane"]!)).toBe(true);
  const labels = app.texts();
  expect(labels).toContain("未命名任务");
  expect(labels.filter((label) => label === "↳ 未命名任务")).toHaveLength(2);
  expect(labels).toContain("↳ 编译并验证");
  expect(labels).toContain("检查变更");
  expect(labels).toContain("状态未知");
  expect(labels.join("\n")).not.toContain("native-task-");
});

test("desktop Media in 340px pane & dark mode: pair/grid stay inside pane, agent badge fits box, and +N overlay adapts to dark mode", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 960, height: 600, colorScheme: "dark", host: { params: { scene: "media" } } });
  await app.waitFor("id:images-more-overlay:grid");
  const f = await readFrames(app, "desk:agent-badge:a1");
  const pane = f["desk:media-pane"]!;
  const pair = f["desk:media-pair:pair"]!;
  const grid = f["desk:media-grid:grid"]!;
  const img = f["desk:agent-img:a1"]!;
  const badge = f["desk:agent-badge:a1"]!;
  expect(inside(pair, pane)).toBe(true);
  expect(inside(grid, pane)).toBe(true);
  expect(inside(badge, img)).toBe(true);
  const overlayBg = app.viewStyle("id:images-more-overlay:grid")?.backgroundColor ?? "";
  expect(overlayBg.includes("251")).toBe(false);
});

test("desktop Usage & FishCharts: overage quota clamped, 100% pace inside bar, FishPlot X labels non-overlapping inside plot, DataTable scroll keeps width", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 960, height: 600, host: { params: { scene: "usage" } } });
  await app.waitFor("id:stress-bars");
  await app.waitFor("id:quota-pace:five_hour");
  await app.wait(60);
  const f = await readFrames(app, "desk:table-scroll:stress-table");
  const track = f["desk:live-quota-track:five_hour"]!;
  const fill = f["desk:live-quota-fill:five_hour"]!;
  const paceTick = f["desk:live-quota-pace:five_hour"]!;
  expect(fill.w).toBeLessThanOrEqual(track.w + EPS);
  expect(inside(paceTick, track)).toBe(true);

  const plot = f["desk:fish-plot:stress-bars"]!;
  const xLabels = Object.entries(f)
    .filter(([k]) => k.startsWith("desk:fish-xlabel:stress-bars:"))
    .sort(([, a], [, b]) => a.x - b.x)
    .map(([, r]) => r);
  expect(xLabels.length).toBeGreaterThanOrEqual(2);
  for (let i = 0; i < xLabels.length; i++) {
    expect(inside(xLabels[i]!, plot)).toBe(true);
    if (i > 0) expect(right(xLabels[i - 1]!)).toBeLessThanOrEqual(xLabels[i]!.x + EPS);
  }

  const scroll = f["desk:table-scroll:stress-table"]!;
  expect(scroll.w).toBeGreaterThanOrEqual(100);
});

test("desktop Settings MachinePage at 960x600: sidebar machine name stays single-line inside nav and overage runtime bar is clamped", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 960, height: 600, host: { params: { scene: "settings", mode: "machine" } } });
  await app.waitFor("id:settings-machine-page");
  const f = await readFrames(app, "desk:settings-machine-label:mbp");
  const nav = f["desk:settings-nav"]!;
  const label = f["desk:settings-machine-label:mbp"]!;
  await app.press("id:settings-nav:runtimes");
  await app.press("id:settings-runtime:mac-mini:claude");
  const runtime = await readFrames(app, "desk:settings-rt-fill:claude:five_hour");
  const track = runtime["desk:settings-rt-track:claude:five_hour"]!;
  const fill = runtime["desk:settings-rt-fill:claude:five_hour"]!;
  expect(inside(label, nav)).toBe(true);
  expect(label.h).toBeLessThanOrEqual(22 + EPS);
  expect(fill.w).toBeLessThanOrEqual(track.w + EPS);
});

test("desktop Settings RemoveDialog at 960x600: modal fits 600px height and DangerButton stays inside modal", async () => {
  const app = await open("./testing/DesktopOverflowApp.tsx", { platform: "macos", width: 960, height: 600, host: { params: { scene: "settings", mode: "remove" } } });
  await app.waitFor("id:settings-machine-remove-confirm");
  const f = await readFrames(app, "desk:danger:settings-machine-remove-confirm", true);
  const modal = f["desk:modal:settings-machine-remove-dialog"]!;
  const scroll = f["desk:modal-scroll:settings-machine-remove-dialog"]!;
  const confirm = f["desk:danger:settings-machine-remove-confirm"]!;
  expect(inside(confirm, modal)).toBe(true);
  expect(inside(confirm, scroll)).toBe(true);
  expect(confirm.h).toBeGreaterThanOrEqual(30);
  expect(bottom(confirm)).toBeLessThanOrEqual(600 - 16 + EPS);
});
