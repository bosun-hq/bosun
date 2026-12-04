// The iPhone thread header's bottom edge (apps/client/src/ui/mobile/threadHeaderModel.ts, nsh-free): how visible the hairline is for the
// timeline's scroll offset. The drawing (no layout shift, light and dark, a list made anew) is measured by apps/client/MobileHeaderEdge.test.tsx.
import { expect, test } from "bun:test";
import ts from "typescript";
import { HEADER_EDGE_EPSILON, HEADER_EDGE_RAMP, headerEdgeOffset, headerEdgeOpacity } from "../../apps/client/src/ui/mobile/threadHeaderModel";

test("the edge is invisible at the top, partial inside the first 8pt and full from 8pt on", () => {
  expect(HEADER_EDGE_RAMP).toBe(8);
  expect(headerEdgeOpacity(0)).toBe(0);
  expect(headerEdgeOpacity(2)).toBe(0.25);
  expect(headerEdgeOpacity(4)).toBe(0.5);
  expect(headerEdgeOpacity(6)).toBe(0.75);
  expect(headerEdgeOpacity(8)).toBe(1);
  expect(headerEdgeOpacity(8.5)).toBe(1);
  expect(headerEdgeOpacity(5_000)).toBe(1);
});

test("pulled past the top, or without a usable offset, the edge stays hidden", () => {
  expect(headerEdgeOpacity(-30)).toBe(0);
  expect(headerEdgeOpacity(Number.NaN)).toBe(0);
  expect(headerEdgeOpacity(Number.POSITIVE_INFINITY)).toBe(0);
});

test("the fade never goes down as the offset grows", () => {
  let last = -1;
  for (let offset = -4; offset <= 12; offset += 0.5) {
    const now = headerEdgeOpacity(offset);
    expect(now).toBeGreaterThanOrEqual(last);
    expect(now).toBeGreaterThanOrEqual(0);
    expect(now).toBeLessThanOrEqual(1);
    last = now;
  }
});

test("with reduced motion the edge is only ever hidden or shown, switching at half the ramp", () => {
  for (let offset = -4; offset <= 12; offset += 0.25) expect([0, 1]).toContain(headerEdgeOpacity(offset, true));
  expect(headerEdgeOpacity(0, true)).toBe(0);
  expect(headerEdgeOpacity(3.9, true)).toBe(0);
  expect(headerEdgeOpacity(4, true)).toBe(1);
  expect(headerEdgeOpacity(8, true)).toBe(1);
  expect(headerEdgeOpacity(Number.NaN, true)).toBe(0);
});

test("a scroll that rests a hair past the top is the top", () => {
  expect(HEADER_EDGE_EPSILON).toBe(0.5);
  expect(headerEdgeOpacity(0.25)).toBe(0);
  expect(headerEdgeOpacity(0.49)).toBe(0);
  expect(headerEdgeOpacity(0.5)).toBe(0.0625);
  expect(headerEdgeOpacity(0.25, true)).toBe(0);
});

test("the offset the header keeps is clamped to the ramp: a bounce is the top, everything past 8pt is one value", () => {
  expect(headerEdgeOffset(-120)).toBe(0);
  expect(headerEdgeOffset(0)).toBe(0);
  expect(headerEdgeOffset(3)).toBe(3);
  expect(headerEdgeOffset(8)).toBe(8);
  expect(headerEdgeOffset(8.01)).toBe(8);
  expect(headerEdgeOffset(40_000)).toBe(8);
  expect(headerEdgeOffset(Number.NaN)).toBe(0);
  expect(headerEdgeOffset(Number.POSITIVE_INFINITY)).toBe(0);
  // The clamp does not change what is drawn.
  for (const offset of [-5, 0, 0.3, 4, 8, 12, 900]) {
    expect(headerEdgeOpacity(headerEdgeOffset(offset))).toBe(headerEdgeOpacity(offset));
    expect(headerEdgeOpacity(headerEdgeOffset(offset), true)).toBe(headerEdgeOpacity(offset, true));
  }
});

test("the edge view is decoration for assistive technologies and takes no touch (the header's source, parsed: the drawing runs on nsh)", async () => {
  const path = new URL("../../apps/client/src/ui/mobile/ThreadHeader.tsx", import.meta.url).pathname;
  const file = ts.createSourceFile(path, await Bun.file(path).text(), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let edge: ts.JsxSelfClosingElement | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isJsxSelfClosingElement(node) && node.attributes.properties.some((p) => ts.isJsxAttribute(p) && p.name.getText() === "testID" && p.initializer?.getText() === '"thread-header-edge"')) edge = node;
    ts.forEachChild(node, visit);
  };
  visit(file);
  expect(edge).toBeDefined();
  const attrs = new Map<string, ts.JsxAttribute>();
  for (const p of edge!.attributes.properties) if (ts.isJsxAttribute(p)) attrs.set(p.name.getText(), p);
  // Hidden from assistive technologies, and not an element a screen reader could name.
  expect(attrs.has("accessibilityElementsHidden")).toBe(true);
  expect(attrs.get("accessibilityElementsHidden")!.initializer).toBeUndefined(); // bare attribute: true
  expect(attrs.get("importantForAccessibility")!.initializer!.getText()).toBe('"no-hide-descendants"');
  for (const name of ["accessibilityLabel", "role", "accessible", "onPress"]) expect(attrs.has(name)).toBe(false);
  expect(attrs.get("style")!.getText()).toContain('pointerEvents: "none"');
  // The existing hairline token, resolved by the runtime per theme: no colour of its own, no shadow, no blur.
  expect(attrs.get("class")!.initializer!.getText()).toContain("bg-hairline");
  expect(edge!.getText()).not.toMatch(/shadow|blur|#[0-9a-f]{3,8}\b/i);
});
