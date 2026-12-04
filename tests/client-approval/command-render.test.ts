import { expect, test } from "bun:test";
import {
  splitFallbackChunks, verifyTextLayout, verifyVisibleRect, type LayoutRect, type TextLine,
} from "../../apps/client/src/ui/cards/commandRender";
import { verifyPlanContentRect } from "../../apps/client/src/ui/cards/planRender";

const rect = (x: number, y: number, width: number, height: number): LayoutRect => ({
  pagePosition: { x, y },
  bounds: { origin: { x: 0, y: 0 }, size: { width, height } },
});

const line = (text: string, x: number, y: number, width: number, height: number): TextLine => ({
  text,
  bounds: { origin: { x, y }, size: { width, height } },
});

test("verifyTextLayout rejects empty lines, blank text, truncated text, and zero-size lines", () => {
  expect(verifyTextLayout([], "git status")).toBeNull();
  expect(verifyTextLayout([line("git status", 0, 0, 80, 18)], "")).toBeNull();
  expect(verifyTextLayout([line("", 0, 0, 80, 18)], "git status")).toBeNull();
  expect(verifyTextLayout([line("git st…", 0, 0, 80, 18)], "git status")).toBeNull();
  expect(verifyTextLayout([line("git status", 0, 0, 0, 18)], "git status")).toBeNull();
  expect(verifyTextLayout([line("git status", 0, 0, 80, 0)], "git status")).toBeNull();
});

test("verifyTextLayout accepts complete wrapped and multiline layouts and reports vertical extent", () => {
  const full = "cd /Users/tester/berth && git diff --stat origin/main";
  const metrics = verifyTextLayout([
    line("cd /Users/tester/berth &&", 0, 0, 320, 18),
    line("git diff --stat origin/main", 0, 18, 310, 18),
  ], full);
  expect(metrics).toEqual({ lineCount: 2, minX: 0, minY: 0, maxX: 320, maxY: 36 });

  const multiline = verifyTextLayout([
    line("echo one", 0, 0, 90, 18),
    line("", 0, 18, 0, 18),
    line("echo two", 0, 36, 90, 18),
  ], "echo one\n\necho two");
  expect(multiline).toEqual({ lineCount: 3, minX: 0, minY: 0, maxX: 90, maxY: 54 });
});

test("verifyVisibleRect never unlocks from container size alone: rejects blank/zero text, clipping, and offscreen rects", () => {
  const metrics = verifyTextLayout([
    line("a".repeat(60), 0, 0, 380, 18),
    line("b".repeat(60), 0, 18, 380, 18),
    line("c".repeat(60), 0, 36, 380, 18),
    line("d".repeat(60), 0, 54, 380, 18),
    line("e".repeat(60), 0, 72, 380, 18),
    line("f".repeat(35), 0, 90, 220, 18),
  ], `${"a".repeat(60)}${"b".repeat(60)}${"c".repeat(60)}${"d".repeat(60)}${"e".repeat(60)}${"f".repeat(35)}`)!;
  expect(metrics.maxY).toBe(108);

  // Exact rc6 failure shape: container box measured 408x124, but text view measured 0 height or null.
  expect(verifyVisibleRect(rect(20, 60, 408, 124), rect(30, 68, 388, 0), metrics)).toBe(false);
  expect(verifyVisibleRect(rect(20, 60, 408, 124), null, metrics)).toBe(false);

  // Offscreen text outside container bounds.
  expect(verifyVisibleRect(rect(20, 60, 408, 124), rect(30, 500, 388, 108), metrics)).toBe(false);
  expect(verifyVisibleRect(rect(20, 60, 408, 124), rect(30, -200, 388, 108), metrics)).toBe(false);

  // Clipped inside a max-h container (40-line layout = 720pt inside 240pt container).
  const clippedMetrics = { lineCount: 40, minX: 0, minY: 0, maxX: 380, maxY: 720 };
  expect(verifyVisibleRect(rect(20, 60, 408, 240), rect(30, 68, 388, 240), clippedMetrics)).toBe(false);

  // Genuine visible render inside container bounds passes.
  expect(verifyVisibleRect(rect(20, 60, 408, 124), rect(30, 68, 388, 108), metrics)).toBe(true);
});

test("splitFallbackChunks preserves every character, empty line, and UTF-16 surrogate pair", () => {
  const long = `${"cd /tmp/work && ".repeat(20)}echo 😀 end`;
  const multiline = `first\n\n${long}\nlast`;
  const chunks = splitFallbackChunks(multiline, 120);
  expect(chunks.length).toBeGreaterThan(4);
  expect(chunks.some((c) => c.blank)).toBe(true);

  // Reconstruct non-blank pieces and verify every non-newline character survived intact.
  const joined = chunks.map((c) => (c.blank ? "" : c.text)).join("");
  expect(joined).toBe(multiline.replaceAll("\n", ""));
  expect(joined).toContain("😀");
});

test("R2-H1: verifyVisibleRect rejects negative line origin and horizontal overflow past text/container width", () => {
  const box = rect(20, 60, 200, 40);
  const textBox = rect(24, 64, 190, 20);

  // Horizontal overflow past textBox and container.
  expect(verifyVisibleRect(box, textBox, { lineCount: 1, minX: 0, minY: 0, maxX: 250, maxY: 18 })).toBe(false);
  // Fits textBox width only within container, overflows textBox width.
  expect(verifyVisibleRect(rect(20, 60, 300, 40), rect(24, 64, 150, 20), { lineCount: 1, minX: 0, minY: 0, maxX: 220, maxY: 18 })).toBe(false);
  // Negative minX / minY beyond tolerance.
  expect(verifyVisibleRect(box, textBox, { lineCount: 1, minX: -10, minY: 0, maxX: 180, maxY: 18 })).toBe(false);
  expect(verifyVisibleRect(box, textBox, { lineCount: 1, minX: 0, minY: -10, maxX: 180, maxY: 18 })).toBe(false);
  // Fits horizontally and vertically within tolerance.
  expect(verifyVisibleRect(box, textBox, { lineCount: 1, minX: 0, minY: 0, maxX: 190, maxY: 18 })).toBe(true);
});

test("R2-M1: verifyVisibleRect enforces optional viewport clipping for both and horizontal-only scroll axes", () => {
  const container = rect(20, 500, 360, 60);
  const textBox = rect(24, 504, 350, 52);
  const metrics = { lineCount: 2, minX: 0, minY: 0, maxX: 340, maxY: 36 };

  // Null or zero-sized viewport fails closed.
  expect(verifyVisibleRect(container, textBox, metrics, 2, { rect: null, axes: "both" })).toBe(false);
  expect(verifyVisibleRect(container, textBox, metrics, 2, { rect: rect(0, 0, 0, 420), axes: "horizontal" })).toBe(false);

  // Vertical scroll container (height 420 at y=40): row at y=500 is below fold vertically,
  // so `axes: "both"` rejects it while `axes: "horizontal"` accepts it as long as horizontal fits.
  const scrollViewport = rect(16, 40, 380, 420);
  expect(verifyVisibleRect(container, textBox, metrics, 2, { rect: scrollViewport, axes: "both" })).toBe(false);
  expect(verifyVisibleRect(container, textBox, metrics, 2, { rect: scrollViewport, axes: "horizontal" })).toBe(true);

  // Horizontal clipping by viewport is rejected even in `"horizontal"` mode.
  const narrowViewport = rect(16, 40, 200, 420);
  expect(verifyVisibleRect(container, textBox, metrics, 2, { rect: narrowViewport, axes: "horizontal" })).toBe(false);
});

test("R2-H2: verifyPlanContentRect rejects blank/collapsed unpadded markdown inside a padded wrapper", () => {
  const paddedContainer = rect(10, 20, 360, 24);
  // Zero-height or collapsed markdown host node fails even when container has padding height.
  expect(verifyPlanContentRect(rect(24, 32, 332, 0), paddedContainer)).toBe(false);
  expect(verifyPlanContentRect(rect(24, 32, 332, 4), paddedContainer)).toBe(false);
  expect(verifyPlanContentRect(null, paddedContainer)).toBe(false);
  // Clipped outside container fails.
  expect(verifyPlanContentRect(rect(24, 200, 332, 40), paddedContainer)).toBe(false);
  // Genuine rendered unpadded markdown passes.
  expect(verifyPlanContentRect(rect(24, 32, 332, 44), rect(10, 20, 360, 68))).toBe(true);
});
