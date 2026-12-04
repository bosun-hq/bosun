// Task lists in message Markdown are read-only (#578): a done item is struck and muted, an open one is in the body ink, and a
// press on a box changes nothing (the view gets no `onTaskPress`; the boxes take no pointer events). Headless:
// `nsh test TaskLists.test.tsx` (testing/TaskListApp.tsx). Not verifiable headless: the boxes' accessibility state (`role`
// checkbox, checked or not) is the text view's own and the test API cannot read it.
import { expect, open, test } from "nsh/test";
import theme from "./theme.json";
import { bubbleMarkdown, cardMarkdown, phoneCardMarkdown, phoneReplyMarkdown, replyMarkdown } from "./src/ui/markdown";

const ink = (scheme: "light" | "dark", name: string) => `${(theme.cssVars[scheme] as Record<string, string>)[name]}ff`;
const start = () => open("./testing/TaskListApp.tsx", { platform: "macos", width: 600, height: 300, clock: {} });
const done = (app: Awaited<ReturnType<typeof start>>) => app.texts().filter((t) => t === "✓").length;

test("done items are struck and muted, open ones keep the body ink, in light and dark", async () => {
  const app = await start();
  expect(done(app)).toBe(2);
  for (const scheme of ["light", "dark"] as const) {
    await app.setColorScheme(scheme);
    const finished = app.spanStyle("text:写迁移");
    expect(finished.lineThrough).toBe(true);
    expect(finished.color).toBe(ink(scheme, "description"));
    const open = app.spanStyle("text:跑测试");
    expect(open.lineThrough).toBe(false);
    expect(open.color).toBe(ink(scheme, "body"));
  }
});

test("a press on a box changes nothing: the list is read-only", async () => {
  const app = await start();
  await app.press("role:checkbox >> nth=1");
  await app.press("role:checkbox >> nth=0");
  expect(done(app)).toBe(2);
  expect(app.spanStyle("text:跑测试").lineThrough).toBe(false);
  expect(app.spanStyle("text:写迁移").lineThrough).toBe(true);
});

test("every message typography takes no pointer events on the boxes", () => {
  for (const parts of [replyMarkdown, bubbleMarkdown, cardMarkdown, phoneReplyMarkdown, phoneCardMarkdown]) {
    expect(parts.taskMarker).toContain("pointer-events-none");
  }
});
