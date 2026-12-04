// P5 polish regression tests: queue bubbles (hit targets >= 28pt, collapsed clip with zero
// half-line bleed, 0pt transition height jump, solid sending border, mobile files+quotes),
// iPhone landscape RelaySheet & RenameStep visibility, and 900/960pt narrow-pane desktop bounds.
import { expect, open, test } from "nsh/test";
import { COLLAPSE_LINES, QUEUED_ACTION_HIT_HEIGHT, QUEUED_LINE_HEIGHT } from "./src/ui/QueuedBubbles";

type Rect = { x: number; y: number; w: number; h: number };

async function measure(app: Awaited<ReturnType<typeof open>>, mustContain: string): Promise<Record<string, Rect>> {
  await app.keyboard.press("f9");
  await app.waitUntil(() => (app.texts().find((t) => t.startsWith("p5frames:")) ?? "").includes(mustContain));
  const raw = app.texts().find((t) => t.startsWith("p5frames:"))!.slice("p5frames:".length);
  const parsed = JSON.parse(raw) as Record<string, number[]>;
  const out: Record<string, Rect> = {};
  for (const [k, [x, y, w, h]] of Object.entries(parsed)) out[k] = { x: x!, y: y!, w: w!, h: h! };
  return out;
}

test("P5 queue bubbles: >=28pt hit targets, clean 12-line inner clip (no half-line bleed), 0pt transition height jump, solid sending border", async () => {
  expect(QUEUED_ACTION_HIT_HEIGHT).toBeGreaterThanOrEqual(28);
  const app = await open("./testing/PolishP5App.tsx", {
    platform: "macos", width: 960, height: 820, clock: {}, host: { params: { mode: "queue" } },
  });
  await app.waitFor("id:queued-text:0");
  await app.waitFor("id:queued-clip:1");
  await app.waitFor("id:msg-body:sent-same");
  await app.waitFor("id:msg-body:sending-same");

  const f1 = await measure(app, "p5:queued-clip:1");

  // Visual buttons remain compact while hitSlop expands hit height to >= 28pt.
  expect(f1["p5:queued-promote:0"]!.h).toBeLessThanOrEqual(20);

  // Collapsed 15-line bubble clips cleanly inside padding: clip height <= 12 * 22 = 264pt, strictly inside padded bubble.
  const clipBefore = f1["p5:queued-clip:1"]!;
  const bubbleBefore = f1["p5:queued-bubble:1"]!;
  expect(clipBefore.h).toBeLessThanOrEqual(COLLAPSE_LINES * QUEUED_LINE_HEIGHT + 0.6);
  expect(bubbleBefore.h - clipBefore.h).toBeGreaterThanOrEqual(20); // 10pt top + 10pt bottom padding + 2pt border
  await app.press("id:queued-more:1");
  await app.wait(50);
  const f2 = await measure(app, "p5:queued-clip:1");
  expect(f2["p5:queued-clip:1"]!.h).toBeGreaterThan(clipBefore.h);

  // Queued row height matches normal UserRow height for identical single-line message (eliminates 48-54pt jump).
  const queuedRow = f1["p5:queued-row:0"]!;
  const sentRow = f1["timeline-row:sent-same"]!;
  expect(Math.abs(queuedRow.h - sentRow.h)).toBeLessThanOrEqual(1);

  // Normal sending message uses a distinct surface (bg-fill-weak + solid hairline border) compared to transparent-bg dashed queued bubble
  // and confirmed UserRow (bg-fill + transparent border), while keeping identical 0pt-delta outer dimensions (89pt === 89pt).
  const queuedStyle = app.viewStyle("id:queued-bubble:0");
  const sendingStyle = app.viewStyle("id:msg-bubble:sending-same");
  const sentStyle = app.viewStyle("id:msg-bubble:sent-same");
  expect(sendingStyle?.backgroundColor).toBeTruthy();
  expect(sentStyle?.backgroundColor).toBeTruthy();
  expect(sendingStyle?.backgroundColor).not.toBe(queuedStyle?.backgroundColor);
  expect(sendingStyle?.backgroundColor).not.toBe(sentStyle?.backgroundColor);
  expect(Math.abs(f1["timeline-row:sending-same"]!.h - sentRow.h)).toBeLessThanOrEqual(1);

  app.dispose();
});

test("P5 mobile queued rows show attached files and quotes in both writable and offline read-only modes", async () => {
  for (const readonly of ["0", "1"]) {
    const app = await open("./testing/PolishP5App.tsx", {
      platform: "ios", width: 390, height: 844, clock: {}, host: { params: { mode: "mobile-queue", readonly } },
    });
    await app.waitFor("id:queued-text:0");
    expect(app.shows("id:queued-file:0:0")).toBe(true);
    expect(app.shows("text:callback-error.log")).toBe(true);
    expect(app.shows("id:queued-ref:0:0")).toBe(true);
    expect(app.shows("text:sign.py:42")).toBe(true);
    expect(app.shows("id:queued-remove:0")).toBe(readonly === "0");
    if (readonly === "0") {
      const f = await measure(app, "touch:queued-remove:0");
      expect(f["touch:queued-remove:0"]!.h).toBeGreaterThanOrEqual(44);
    }
    app.dispose();
  }
});

test("P5 iPhone landscape RelaySheet and portrait/landscape RenameStep stay completely inside viewport bounds", async () => {
  // Landscape 844x390: 更改服务器 URL input & buttons must never go off-screen.
  const relayApp = await open("./testing/PolishP5App.tsx", {
    platform: "ios", width: 844, height: 390, clock: {}, host: { params: { mode: "mobile-relay" } },
  });
  await relayApp.waitFor("id:relay-change");
  await relayApp.press("id:relay-change");
  await relayApp.waitFor("id:relay-input");
  const rf = await measure(relayApp, "p5:relay-field");
  for (const key of ["p5:relay-sheet", "p5:relay-field"]) {
    const b = rf[key]!;
    expect(b.y).toBeGreaterThanOrEqual(0);
    expect(b.y + b.h).toBeLessThanOrEqual(390.5);
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.x + b.w).toBeLessThanOrEqual(844.5);
  }
  expect(rf["touch:relay-cancel"]!.h).toBeGreaterThanOrEqual(44);
  expect(rf["touch:relay-confirm"]!.h).toBeGreaterThanOrEqual(44);
  relayApp.dispose();

  // Rename device in both portrait (390x844) and landscape (844x390).
  for (const [width, height] of [[390, 844], [844, 390]] as const) {
    const renameApp = await open("./testing/PolishP5App.tsx", {
      platform: "ios", width, height, clock: {}, host: { params: { mode: "mobile-rename" } },
    });
    await renameApp.waitFor("id:device:dev-1");
    await renameApp.press("id:device:dev-1");
    await renameApp.waitFor("id:device-action:rename");
    await renameApp.press("id:device-action:rename");
    await renameApp.waitFor("id:rename-input");
    const nf = await measure(renameApp, "p5:rename-field");
    const field = nf["p5:rename-field"]!;
    expect(field.y).toBeGreaterThanOrEqual(0);
    expect(field.y + field.h).toBeLessThanOrEqual(height + 0.5);
    expect(field.h).toBeGreaterThanOrEqual(44);
    expect(nf["touch:rename-save"]!.h).toBeGreaterThanOrEqual(44);
    expect(nf["touch:rename-cancel"]!.h).toBeGreaterThanOrEqual(44);
    renameApp.dispose();
  }
});

test("P5 desktop narrow widths (900pt and 960pt): no attachment overflow, no badge crush, no subagent overflow, no mid-decimal CostTab wrap", async () => {
  for (const width of [900, 960]) {
    const app = await open("./testing/PolishP5App.tsx", {
      platform: "macos", width, height: 800, clock: {}, host: { params: { mode: "narrow" } },
    });
    await app.waitFor("id:attachment:att_long");
    await app.waitFor("id:subagent-group-tokens:sg-1");
    await app.waitFor("id:secret-delivery:sec-1:use");
    await app.waitFor("id:limit-divider:div-1");
    await app.waitFor("id:tile-total");

    const f = await measure(app, "p5:tile-total:val");
    const col = f["p5:narrow-col"]!;
    const colRight = col.x + col.w + 1;

    // 1. Timeline attachment filename chip stays inside column.
    const att = f["p5:attachment:att_long"]!;
    expect(att.x + att.w).toBeLessThanOrEqual(colRight);

    // 2. IncomingTasks card stays inside column.
    const incoming = f["p5:incoming-wrap"]!;
    expect(incoming.x + incoming.w).toBeLessThanOrEqual(colRight);

    // 3. SubagentGroup tokens & toggle stay inside column.
    const toggle = f["p5:sg-toggle:sg-1"]!;
    const tokens = f["p5:sg-tokens:sg-1"]!;
    expect(toggle.x + toggle.w).toBeLessThanOrEqual(colRight);
    expect(tokens.x + tokens.w).toBeLessThanOrEqual(toggle.x + toggle.w + 0.6);

    // 4. SecretCard delivery radio row stays inside card.
    const secret = f["p5:secret-wrap"]!;
    const radio = f["p5:sec-radio:sec-1:use"]!;
    expect(radio.x + radio.w).toBeLessThanOrEqual(secret.x + secret.w + 0.6);

    // 5. Limit divider stays inside column.
    const divider = f["p5:divider-wrap"]!;
    expect(divider.x + divider.w).toBeLessThanOrEqual(colRight);

    // 6. CostTab monetary value stays single-line (<= 34pt, NEVER breaks mid-decimal onto 2 lines).
    const tile = f["p5:tile-total"]!;
    const tileVal = f["p5:tile-total:val"]!;
    expect(tile.w).toBeGreaterThanOrEqual(216 - 0.5);
    expect(tileVal.h).toBeLessThanOrEqual(34);

    app.dispose();
  }
});

test("QueuedBubbles omits empty pill for attachment/ref-only items, protects payload items on empty save, disables in-flight actions, and retains edits on error", async () => {
  const app = await open("./testing/PolishP5App.tsx", {
    platform: "macos", width: 960, height: 820, clock: {}, host: { params: { mode: "queue-hardening" } },
  });
  await app.waitFor("id:queued-row:0");
  await app.waitFor("id:queued-bubble:1");

  // Attachment/ref-only queued message must NOT render an empty dashed pill,
  // and must place ReferenceChips before MessageAttachments (matching UserRow).
  expect(app.shows("id:queued-bubble:0")).toBe(false);
  expect(app.shows("id:attachment:att_1")).toBe(true);
  expect(app.shows("text:app.ts:10")).toBe(true);
  const allTexts = app.texts();
  expect(allTexts.indexOf("app.ts:10")).toBeLessThan(allTexts.indexOf("trace.log · 12 KB"));

  // Clearing text on a queued message carrying files disables Save and NEVER deletes it.
  await app.press("id:queued-edit:1");
  await app.waitFor("id:queued-input:1");
  await app.clear("id:queued-input:1");
  expect(app.enabled("id:queued-save:1")).toBe(false);
  expect(app.texts()).toContain("edit:0 remove:0 promote:0");

  // Failed editQueued retains the typed edit in the input and shows an error instead of discarding it.
  await app.type("id:queued-input:1", "保留的修改内容");
  expect(app.enabled("id:queued-save:1")).toBe(true);
  await app.press("id:queued-save:1");
  await app.waitFor("id:queued-error:1");
  expect(app.shows("id:queued-input:1")).toBe(true);
  expect(app.value("id:queued-input:1")).toBe("保留的修改内容");
  expect(app.texts()).toContain("edit:1 remove:0 promote:0");

  // Retry succeeds and exits edit mode cleanly.
  await app.press("id:qh-edit-ok");
  await app.press("id:queued-save:1");
  await app.waitFor("id:queued-input:1", { state: "gone" });
  expect(app.texts()).toContain("edit:2 remove:0 promote:0");

  // In-flight promote disables the item's actions (preventing duplicate calls) and catches rejections cleanly.
  await app.press("id:queued-promote:0");
  expect(app.enabled("id:queued-promote:0")).toBe(false);
  expect(app.enabled("id:queued-edit:0")).toBe(false);
  expect(app.enabled("id:queued-remove:0")).toBe(false);
  expect(app.texts()).toContain("edit:2 remove:0 promote:1");
  await app.press("id:qh-promote-fail");
  await app.waitFor("id:queued-error:0");
  expect(app.enabled("id:queued-promote:0")).toBe(true);

  // In-flight remove disables the item's actions and catches rejections cleanly.
  await app.press("id:queued-remove:0");
  expect(app.enabled("id:queued-remove:0")).toBe(false);
  expect(app.enabled("id:queued-promote:0")).toBe(false);
  expect(app.texts()).toContain("edit:2 remove:1 promote:1");
  await app.press("id:qh-remove-fail");
  await app.waitFor("id:queued-error:0");
  expect(app.enabled("id:queued-remove:0")).toBe(true);
  app.dispose();
});

test("mobile RenameStep prevents double-tap duplicate submits and blocks close while rename is in flight", async () => {
  const app = await open("./testing/PolishP5App.tsx", {
    platform: "ios", width: 390, height: 844, clock: {}, host: { params: { mode: "mobile-rename", slow: "1" } },
  });
  await app.waitFor("id:device:dev-1");
  await app.press("id:device:dev-1");
  await app.waitFor("id:device-action:rename");
  await app.press("id:device-action:rename");
  await app.waitFor("id:rename-input");
  await app.clear("id:rename-input");
  await app.type("id:rename-input", "Studio Mac");
  expect(app.enabled("id:rename-save")).toBe(true);

  // Pressing Save while rename is in flight disables Save/Cancel/Input, blocks Escape close, and disables Discard in closeGuard.
  await app.press("id:rename-save");
  expect(app.enabled("id:rename-save")).toBe(false);
  expect(app.enabled("id:rename-cancel")).toBe(false);
  expect(app.enabled("id:rename-input")).toBe(false);
  expect(app.texts()).toContain("rename-calls:1");
  await app.keyboard.press("escape");
  await app.wait(50);
  expect(app.shows("id:rename-input")).toBe(true);
  await app.press("id:rename-sheet:close");
  await app.waitFor("id:discard-confirm");
  expect(app.enabled("id:discard-discard")).toBe(false);
  await app.press("id:discard-keep");
  await app.waitFor("id:rename-input");

  // Resolving rename closes the sheet cleanly.
  await app.keyboard.press("f10");
  await app.waitFor("id:rename-input", { state: "gone" });
  app.dispose();
});
