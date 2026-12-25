import { afterEach, expect, test } from "bun:test";
import { MemoryLocalStore } from "./index.ts";
import { closeSessions, createAccountHarness, until } from "./live-session-account.fixture.ts";

afterEach(closeSessions);

/** Leaves room between two records for other work, as a browser's storage does. */
class SlowStore extends MemoryLocalStore {
  override async applyProjection(batch: Parameters<MemoryLocalStore["applyProjection"]>[0]) {
    await Bun.sleep(0);
    await super.applyProjection(batch);
  }
}

test("a long catch-up announces a thread now and then, and its last record at once", async () => {
  const h = await createAccountHarness();
  h.header();
  for (let i = 0; i < 300; i++) h.append(h.text(`a${i}`, `message ${i}`));
  const session = await h.connect(h.phone, new SlowStore());
  const heard: number[] = [];
  let lists = 0;
  session.subscribe(event => {
    if (event.type === "thread" && event.threadId === h.thread) heard.push(session.thread(h.thread)?.items.length ?? 0);
    if (event.type === "threads") lists += 1;
  });
  await until(() => heard.at(-1) === 300);
  expect(heard.length).toBeLessThan(20);
  expect(lists).toBeLessThan(20);

  // After the catch-up every change is heard, also parts of a reply that come one by one.
  heard.length = 0;
  h.publish(h.text("a300", "live"));
  await until(() => heard.at(-1) === 301);
  h.publish({ item: "run", kind: "run", status: "running" });
  const shown: (string | undefined)[] = [];
  session.subscribe(event => {
    if (event.type === "thread") shown.push(h.md(session, "reply"));
  });
  for (const [idx, text] of ["one ", "two ", "three"].entries()) {
    h.delta("reply", idx, text);
    await until(() => h.md(session, "reply")?.endsWith(text) === true && shown.at(-1) === h.md(session, "reply"));
  }
  expect(shown.filter(Boolean)).toEqual(["one ", "one two ", "one two three"]);
});

test("a change made by the user is heard at once during a catch-up", async () => {
  const h = await createAccountHarness();
  h.header();
  for (let i = 0; i < 300; i++) h.append(h.text(`a${i}`, `message ${i}`));
  const session = await h.connect(h.phone, new SlowStore());
  await until(() => session.thread(h.thread) !== undefined);
  const pinned: (boolean | undefined)[] = [];
  session.subscribe(event => {
    if (event.type === "threads") pinned.push(session.thread(h.thread)?.summary.pinned);
  });
  await session.setThreadPinned(h.thread, true);
  expect(pinned).toContain(true);
  expect(session.thread(h.thread)!.items.length).toBeLessThan(300);
});
