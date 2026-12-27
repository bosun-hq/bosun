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

test("a growing answer is heard as text each time, and the rest of the app hears of it now and then", async () => {
  const h = await createAccountHarness();
  h.header();
  const session = await h.connect(h.phone);
  await until(() => session.thread(h.thread) !== undefined);
  h.publish({ item: "run", kind: "run", status: "running" });
  h.delta("reply", 0, "0 ");
  await until(() => h.md(session, "reply") === "0 ");
  let texts = 0;
  let threads = 0;
  session.subscribe(event => {
    if (event.type === "text") {
      texts += 1;
      expect(event).toEqual({ type: "text", threadId: h.thread, itemId: "reply" });
    }
    if (event.type === "thread") threads += 1;
  });
  for (let idx = 1; idx <= 40; idx++) {
    h.delta("reply", idx, `${idx} `);
    await Bun.sleep(10);
  }
  await until(() => texts === 40);
  expect(threads).toBeLessThan(5);
  // Its end is heard at once, also right after more text.
  h.delta("reply", 41, "41 ");
  threads = 0;
  h.publish(h.text("reply", "done"));
  await Bun.sleep(100);
  expect(h.md(session, "reply")).toBe("done");
  expect(threads).toBeGreaterThan(0);
});

test("frames that wait while the storage is slow are stored together and all shown", async () => {
  class SlowFrames extends MemoryLocalStore {
    marks: number[] = [];
    override async acceptFrame(...args: Parameters<MemoryLocalStore["acceptFrame"]>) {
      this.marks.push(args[3]);
      await Bun.sleep(30);
      return super.acceptFrame(...args);
    }
  }
  const h = await createAccountHarness();
  h.header();
  const store = new SlowFrames();
  const session = await h.connect(h.phone, store);
  await until(() => session.thread(h.thread) !== undefined);
  h.publish({ item: "run", kind: "run", status: "running" });
  let whole = "";
  for (let idx = 0; idx < 60; idx++) {
    h.delta("reply", idx, `${idx} `);
    whole += `${idx} `;
    await Bun.sleep(2);
  }
  await until(() => h.md(session, "reply") === whole);
  expect(store.marks.length).toBeLessThan(20);
  expect(store.marks).toEqual([...store.marks].sort((a, b) => a - b));
});
