// The iPhone thread header's bottom edge, with the real ThreadScreen, ThreadHeader and timeline on the fake source (390x844).
// Headless: `nsh test MobileHeaderEdge.test.tsx`. The opacity function itself is tests/client-threads/thread-header-edge.test.ts.
// The timeline's scroll offset is the real one: `app.scroll` drags the list, whose `onScroll` feeds the header.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const start = async (options: { reducedMotion?: boolean; colorScheme?: "light" | "dark" } = {}): Promise<App> => {
  const app = await open("./testing/MobileHeaderEdgeApp.tsx", { ...phone, ...options });
  await app.waitFor("id:thread-search");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:thread-title");
  return app;
};

type Rect = { x: number; y: number; w: number; h: number };
const frames = async (app: App): Promise<Record<string, Rect>> => {
  await app.press("id:probe-frames");
  await app.waitFor("text:/^frames:/");
  const line = app.texts().find((text) => text.startsWith("frames:"))!;
  const out: Record<string, Rect> = {};
  for (const [name, [x, y, w, h]] of Object.entries(JSON.parse(line.slice("frames:".length)) as Record<string, number[]>)) out[name] = { x: x!, y: y!, w: w!, h: h! };
  return out;
};
const opacity = (app: App) => app.viewStyle("id:thread-header-edge")!.opacity;
const toTop = (app: App) => app.scroll("id:timeline", -5_000);

test("the thread opens at the end of its conversation, so content is already under the header: the edge is drawn", async () => {
  const app = await start();
  expect(opacity(app)).toBe(1);
});

test("at the top of the timeline the edge is invisible; 4pt in it is half drawn; from 8pt on it is full", async () => {
  const app = await start();
  await toTop(app);
  expect(opacity(app)).toBe(0);
  await app.scroll("id:timeline", 4);
  expect(Math.abs(opacity(app) - 0.5)).toBeLessThan(1e-6);
  await app.scroll("id:timeline", 4);
  expect(opacity(app)).toBe(1);
  await app.scroll("id:timeline", 300);
  expect(opacity(app)).toBe(1);
});

test("the fade follows the scroll in both directions, and scrolling back to the top hides the edge", async () => {
  const app = await start();
  await toTop(app);
  const up: number[] = [];
  for (let i = 0; i < 8; i++) { await app.scroll("id:timeline", 1); up.push(opacity(app)); }
  expect(up[0]).toBeGreaterThan(0);
  expect(up[0]).toBeLessThan(1);
  for (let i = 1; i < up.length; i++) expect(up[i]).toBeGreaterThanOrEqual(up[i - 1]!);
  expect(up[up.length - 1]).toBe(1);
  await app.scroll("id:timeline", 200);
  await toTop(app);
  expect(opacity(app)).toBe(0);
});

test("the edge is a hairline over the last pixel of the header: the header and the timeline are in the same place at every offset", async () => {
  const app = await start();
  await toTop(app);
  const at = new Map<string, Record<string, Rect>>();
  at.set("0", await frames(app));
  for (const [name, distance] of [["2", 2], ["4", 2], ["6", 2], ["8", 2], ["100", 92]] as const) {
    await app.scroll("id:timeline", distance);
    at.set(name, await frames(app));
  }
  await toTop(app);
  at.set("back at 0", await frames(app));
  const base = at.get("0")!;
  expect(base["header:root"]!.h).toBeGreaterThanOrEqual(52);
  const edge = base["header:edge"]!;
  const root = base["header:root"]!;
  // One pixel high, as wide as the header, flush with its bottom edge and inside it.
  expect(edge.h).toBeLessThanOrEqual(1.01);
  expect(edge.w).toBe(root.w);
  expect(edge.x).toBe(root.x);
  expect(edge.y + edge.h).toBe(root.y + root.h);
  expect(base["thread:timeline"]!.y).toBeGreaterThanOrEqual(root.y + root.h - 0.01);
  for (const [name, f] of at) for (const key of ["header:root", "header:edge", "thread:timeline"]) expect([name, key, f[key]]).toEqual([name, key, base[key]]);
});

test("with reduced motion the edge is hidden or shown, never half drawn", async () => {
  const app = await start({ reducedMotion: true });
  await toTop(app);
  const seen = [opacity(app)];
  for (let i = 0; i < 12; i++) { await app.scroll("id:timeline", 1); seen.push(opacity(app)); }
  for (const value of seen) expect([0, 1]).toContain(value);
  expect(seen[0]).toBe(0);
  expect(seen[seen.length - 1]).toBe(1);
  // It switches once, going down.
  expect(seen.filter((value, i) => i > 0 && value !== seen[i - 1]).length).toBe(1);
  await toTop(app);
  expect(opacity(app)).toBe(0);
});

test("the same frames with reduced motion", async () => {
  const app = await start({ reducedMotion: true });
  await toTop(app);
  const hidden = await frames(app);
  await app.scroll("id:timeline", 40);
  const shown = await frames(app);
  expect(opacity(app)).toBe(1);
  for (const key of ["header:root", "header:edge", "thread:timeline"]) expect(shown[key]).toEqual(hidden[key]);
});

test("the edge takes the hairline token of the theme: light and dark", async () => {
  const light = await start({ colorScheme: "light" });
  const dark = await start({ colorScheme: "dark" });
  const a = light.viewStyle("id:thread-header-edge")!.backgroundColor;
  const b = dark.viewStyle("id:thread-header-edge")!.backgroundColor;
  expect(a).toBe("#60200010");
  expect(b).toBe("#ffdcc61f");
  await toTop(dark);
  expect(opacity(dark)).toBe(0);
  await dark.scroll("id:timeline", 8);
  expect(opacity(dark)).toBe(1);
});

test("the header's controls still take their presses with the edge drawn over their row (the edge takes no touch)", async () => {
  const app = await start();
  await toTop(app);
  await app.scroll("id:timeline", 40);
  expect(opacity(app)).toBe(1);
  await app.press("id:thread-files");
  await app.waitFor("text:/文件/");
});

test("a timeline made anew follows its own position: scrolled to the top, reopening the thread lands at the end, under the header", async () => {
  const app = await start();
  await toTop(app);
  expect(opacity(app)).toBe(0);
  // The store opens the thread again (回到最新消息): a new list, opening at the end of the conversation.
  await app.press("id:probe-reopen");
  await app.waitUntil(() => opacity(app) === 1);
  // It is the new list that reports: scrolling it to the top hides the edge again, and back down shows it.
  await toTop(app);
  expect(opacity(app)).toBe(0);
  await app.scroll("id:timeline", 40);
  expect(opacity(app)).toBe(1);
});
