import { afterEach, expect, test } from "bun:test";
import { DesktopBridgeDataSource, clearPublishedDrafts, draftElsewhere } from "./index.ts";
import { closeSessions, createAccountHarness, until } from "./live-session-account.fixture.ts";

afterEach(closeSessions);

test("shows what another device typed, and gives this device's own text to the others until it is taken back", async () => {
  const h = await createAccountHarness();
  h.header();
  const session = await h.connect(h.phone);
  await until(() => session.thread(h.thread) !== undefined);
  h.meta(`draft:${h.laptop.device}`, { text: "写到一半", refs: [], attachments: [] });
  const shown = () => draftElsewhere(session, session.thread(h.thread)!.summary);
  await until(() => shown() !== undefined);
  expect(shown()).toMatchObject({ device: h.laptop.device, text: "写到一半" });

  await session.publishDraft(h.thread, "手机上的草稿");
  const own = () => session.thread(h.thread)!.summary.drafts?.find(draft => draft.device === h.phone.device)?.text;
  expect(own()).toBe("手机上的草稿");
  expect(shown()?.text).toBe("写到一半");
  await clearPublishedDrafts(session);
  expect(own()).toBeUndefined();

  h.meta(`draft:${h.laptop.device}`, null, h.laptop, Date.now() + 1);
  await until(() => shown() === undefined);
});

test("does not publish a text that is too long to be synced", async () => {
  const h = await createAccountHarness();
  h.header();
  const session = await h.connect(h.phone);
  await until(() => session.thread(h.thread) !== undefined);
  await session.publishDraft(h.thread, "短");
  await session.publishDraft(h.thread, "长".repeat(30_000));
  expect(session.thread(h.thread)!.summary.drafts).toBeUndefined();
});

test("the desktop app publishes a draft once, under its own device", async () => {
  const sent: unknown[] = [];
  const thread = { id: "thr_1", title: "t", machineId: "m", project: "p", taskFields: { "draft:dev_mac": { value: { text: "a", refs: [], attachments: [] }, at: 1 } } };
  const source = new DesktopBridgeDataSource({ baseUrl: "http://127.0.0.1:1", token: "t", client: "bosun-desktop" }, { state: { threads: [thread], machines: [] }, details: {}, devices: [{ device: "dev_mac", name: "Mac", role: "client", platform: "macos", addedAt: 1, current: true, securityCode: [] }] } as never);
  Object.assign(source, { dispatchAction: async (action: unknown) => { sent.push(action); return {}; }, thread: () => ({ summary: { drafts: [{ device: "dev_mac", text: "a", at: 1 }] } }) });
  await source.publishDraft("thr_1", "a");
  expect(sent).toEqual([]);
  await source.publishDraft("thr_1", "ab");
  await source.publishDraft("thr_1", null);
  expect(sent).toEqual([
    { kind: "changeTask", threadId: "thr_1", change: { type: "draft", text: "ab" } },
    { kind: "changeTask", threadId: "thr_1", change: { type: "draft", text: null } },
  ]);
});
