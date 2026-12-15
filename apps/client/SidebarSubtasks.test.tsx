// A subtask's thread is listed once (dogfood v12: it showed under its parent AND at the top of its own project). Headless:
//   nsh test SidebarSubtasks.test.tsx
// The source indexes the child thread beside its parent, as a live source does (the demo's fake source leaves children out of its
// index, which is why this never showed in tests). The list rule is data/thread-tree, covered by
// tests/client-subagents/thread-tree.test.ts; here it is the production desktop sidebar and iPhone thread list drawing it.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const TITLE = "定位 SignatureMismatch";
const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;

const desktop = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/SidebarSubtasksApp.tsx", { platform: "macos", width: 1440, height: 900, host: { params } });
  await app.waitFor("id:sidebar");
  if (!params.search) await app.waitFor("id:thread:t-sync");
  return app;
};
const mobile = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/SidebarSubtasksApp.tsx", { ...phone, host: { params: { mobile: "1", ...params } } });
  await app.waitFor("id:thread-search");
  return app;
};
/** How many texts on screen carry the subtask's name (the thread view of the open parent shows its card too). */
const named = (app: App) => app.texts().filter((t) => t.includes(TITLE)).length;
/** The 等你处理 rows of the sidebar. */
const waiting = (app: App) => app.texts().filter((t) => /^等你处理 · \d+$/.test(t));

test("the verified child is the parent's nested row and nothing else: not a second row at the top of its project", async () => {
  const app = await desktop();
  await app.waitFor("id:subtask-row:pay-st1");
  expect(app.shows("id:thread:pay-st1")).toBe(false);
  // Its own project group (pay-core on dev-vm) keeps the project's other threads and gains no row for the child.
  expect(app.shows("id:thread:t-sync")).toBe(true);
  expect(app.shows("id:thread:t-pay")).toBe(true);
  expect(app.shows("id:subtask-row:pay-st1")).toBe(true);
});

test("a running subtask is the same: one nested row, no thread row", async () => {
  const app = await desktop({ running: "1" });
  await app.waitFor("id:subtask-row:pay-st1");
  expect(app.shows("id:thread:pay-st1")).toBe(false);
});

test("the request counts once: 等你处理 reads the same with the child indexed as without it", async () => {
  const alone = await desktop({ unindexed: "1" });
  const baseline = waiting(alone);
  expect(baseline).toHaveLength(1);
  const indexed = await desktop();
  expect(waiting(indexed)).toEqual(baseline);
  // One request of the subtask, listed once however the child thread is indexed.
  const rows = (app: App) => app.texts().filter((t) => t === "dev-vm · 批准").length;
  expect(rows(indexed)).toBe(rows(alone));
});

test("a child nothing verifies is a thread of its own, listed at the top of its project", async () => {
  const app = await desktop({ unlinked: "1" });
  await app.waitFor("id:thread:pay-st1");
  expect(app.shows("id:thread:t-pay")).toBe(true);
  expect(app.shows("id:subtask-row:pay-st1")).toBe(true);
});

test("when the parent is archived the tree cannot show it, so the child is listed on its own, once", async () => {
  const app = await desktop({ archived: "1" });
  await app.waitFor("id:thread:pay-st1");
  expect(app.shows("id:thread:t-pay")).toBe(false);
  expect(app.shows("id:subtask-row:pay-st1")).toBe(false);
});

test("a search that does not match the parent lists the child that matches", async () => {
  const app = await desktop({ search: "SignatureMismatch" });
  await app.waitFor("id:thread:pay-st1");
  expect(app.shows("id:thread:t-pay")).toBe(false);
});

test("iPhone: the thread list has the parent's row only; the child is the parent's subtask", async () => {
  const app = await mobile();
  await app.waitFor("id:thread:t-pay");
  expect(app.shows("id:thread:pay-st1")).toBe(false);
  // One waiting pill for the parent's request, not a second one for the child's own copy of it.
  expect(app.shows("id:status:t-pay >> text:等你批准")).toBe(true);
  expect(app.shows("id:status:pay-st1")).toBe(false);
  expect(named(app)).toBe(0);
});

test("iPhone: a child its parent cannot show is listed, with its project in the filter", async () => {
  const app = await mobile({ archived: "1" });
  await app.waitFor("id:thread:pay-st1");
  expect(app.shows("id:thread:t-pay")).toBe(false);
  const unlinked = await mobile({ unlinked: "1" });
  await unlinked.waitFor("id:thread:pay-st1");
});

test("an ended subtask stays under its parent instead of popping into the sidebar or mobile list", async () => {
  const unread = await desktop({ done: "1" });
  expect(unread.shows("id:thread:pay-st1")).toBe(false);
  expect(unread.shows("id:subtask-row:pay-st1")).toBe(false);
  expect(unread.shows("id:thread:t-pay")).toBe(true);
  const read = await desktop({ done: "1", read: "1" });
  expect(read.shows("id:thread:pay-st1")).toBe(false);
  expect(read.shows("id:thread:t-pay")).toBe(true);
  const phoneUnread = await mobile({ done: "1" });
  await phoneUnread.waitFor("id:thread:t-pay");
  expect(phoneUnread.shows("id:thread:pay-st1")).toBe(false);
  const phoneRead = await mobile({ done: "1", read: "1" });
  await phoneRead.waitFor("id:thread:t-pay");
  expect(phoneRead.shows("id:thread:pay-st1")).toBe(false);
});

test("a Codex worker's thread is never a row of the sidebar or the iPhone list, and is in no project filter", async () => {
  const app = await desktop({ codex: "1" });
  expect(app.shows("id:thread:codex-w1")).toBe(false);
  expect(app.shows("id:group:codex-worker@dev-vm")).toBe(false);
  const phone = await mobile({ codex: "1" });
  await phone.waitFor("id:thread:t-pay");
  expect(phone.shows("id:thread:codex-w1")).toBe(false);
  await phone.press("id:filter-project");
  await phone.waitFor("id:choice:pay-gateway");
  expect(phone.shows("id:choice:codex-worker")).toBe(false);
});
