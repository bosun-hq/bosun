import { afterEach, describe, expect, test } from "bun:test";
import { canonicalBytes, sealBlob, sha256 } from "@bosun/crypto";
import { createDevice } from "@bosun/identity";
import { b64u, type RecordBody } from "@bosun/protocol";
import { changeDiffNotes, loadDiffNotes, MemoryLocalStore, type ToolRunItem } from "./index.ts";
import { closeSessions, createAccountHarness, settle, until, type Wire } from "./live-session-account.fixture.ts";

afterEach(closeSessions);

describe("record log across devices", () => {
  test("a device that was offline during a key rotation still gets every message", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "before"));
    const session = await h.connect(h.phone);
    await until(() => h.items(session).includes("a1"));

    h.drop();
    h.rotate();
    h.append(h.text("a2", "written while the phone was offline"));
    await until(() => session.connection() === "connected");
    await until(() => h.items(session).includes("a2"));
    h.publish(h.text("a3", "live"));
    await until(() => h.items(session).includes("a3"));
    expect(h.items(session)).toEqual(["a1", "a2", "a3"]);
  });

  test("what each run used and how full the context is come from the thread's records", async () => {
    const h = await createAccountHarness();
    h.header();
    const usage = (item: string, ts: number, data: Record<string, unknown>) => ({ item, kind: "usage" as const, ts, status: "completed" as const, data });
    h.append(usage("use_1", 1_000, { input: 100, cachedInput: 40, output: 10, costUsd: 0.02, context: { used: 110, size: 1000 } }));
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread)?.runUsage?.length === 1);
    h.publish(usage("use_2", 2_000, { input: 300, output: 20, context: { used: 320, size: 1000 } }));
    await until(() => session.thread(h.thread)?.runUsage?.length === 2);
    expect(session.thread(h.thread)).toMatchObject({
      contextUsedTokens: 320,
      contextLimitTokens: 1000,
      runUsage: [{ id: "use_1", input: 100, cachedInput: 40, output: 10, costUsd: 0.02 }, { id: "use_2", input: 300, output: 20 }],
    });
    expect(session.thread(h.thread)!.items).toEqual([]);
  });

  test("records that arrive before their new key are fetched once the grant lands", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    h.broadcast(h.rotate());
    h.publish(h.text("a1", "one"));
    h.publish(h.text("a2", "two"));
    await settle();
    h.grantLate();
    await until(() => h.items(session).includes("a2"));
    expect(h.items(session)).toEqual(["a1", "a2"]);
  });

  test("records under a key this device never got do not hide the ones it can read", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "unreadable here"));
    h.rotate();
    h.append(h.text("a2", "readable"));
    h.forgetFirstKey();
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => h.items(session).includes("a2"));
    h.publish(h.text("a3", "live"));
    await until(() => h.items(session).includes("a3"));
    // The hole stays open in the store, so a later key can still fill it.
    expect((await store.threadState(h.thread)).cursor).toBeNull();
    h.grantFirst();
    await until(() => h.items(session).includes("a1"));
    expect(h.items(session)).toEqual(["a1", "a2", "a3"]);
  });

  test("a missing delivery is refetched instead of leaving a hole", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => h.items(session).includes("a1"));
    h.append(h.text("a2", "lost on the way"));
    h.publish(h.text("a3", "three"));
    await until(() => h.items(session).includes("a3"));
    expect(h.items(session)).toEqual(["a1", "a2", "a3"]);
    expect((await store.threadState(h.thread)).cursor).toMatchObject({ epoch: 0, seq: 4 });
  });

  test("a replayed older version never overwrites a newer one", async () => {
    const h = await createAccountHarness();
    h.header();
    const old = h.append(h.text("a1", "draft", "running"));
    h.append(h.text("a1", "final"));
    const session = await h.connect(h.phone);
    await until(() => h.md(session, "a1") === "final");
    h.broadcast(old);
    await settle();
    expect(h.md(session, "a1")).toBe("final");
  });

  test("two tabs sharing one local store both show messages sent while one was disconnected", async () => {
    const h = await createAccountHarness();
    h.header();
    const store = new MemoryLocalStore();
    const first = await h.connect(h.phone, store);
    await until(() => first.thread(h.thread) !== undefined);
    h.drop();
    h.append(h.text("a1", "missed by the first tab"));
    const second = await h.connect(h.phone, store);
    await until(() => h.items(second).includes("a1"));
    await until(() => first.connection() === "connected");
    await until(() => h.items(first).includes("a1"));
  });

  test("a cache written by an older version, with a hole in it, repairs itself in order", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    h.append(h.text("a2", "skipped by the old version"));
    const last = h.append(h.text("a3", "three"));
    const store = new MemoryLocalStore();
    const seed = await h.connect(h.phone, store);
    await until(() => h.items(seed).includes("a3"));
    const { cursor, records, header } = await store.threadState(h.thread);
    seed.close();

    const { contiguous: _, ...legacyCursor } = cursor!;
    const old = new MemoryLocalStore();
    await old.applyProjection({ threads: [header!], records: records.filter(row => row.itemId !== "a2"), cursors: [legacyCursor] });
    const session = await h.connect(h.phone, old);
    expect(h.items(session)).toEqual(["a1", "a3"]);
    await until(() => h.items(session).includes("a2"));
    expect(h.items(session)).toEqual(["a1", "a2", "a3"]);
    await until(() => session.connection() === "connected");
    await settle();
    expect((await old.threadState(h.thread)).cursor).toMatchObject({ seq: last.seq, contiguous: true });
  });

  test("a cached head that is not in the relay's log is replaced by a full read", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    const store = new MemoryLocalStore();
    const first = await h.connect(h.phone, store);
    await until(() => h.items(first).includes("a1"));
    const { cursor } = await store.threadState(h.thread);
    first.close();
    await store.applyProjection({ cursors: [{ ...cursor!, headHash: b64u(new Uint8Array(32).fill(9)) }] });
    h.append(h.text("a2", "two"));
    const second = await h.connect(h.phone, store);
    await until(() => h.items(second).includes("a2"));
    expect(h.items(second)).toEqual(["a1", "a2"]);
  });

  test("messages still show when local storage is full, and are fetched again after a restart", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => h.items(session).includes("a1"));
    await settle();
    const write = store.applyProjection.bind(store);
    const save = store.setSetting.bind(store);
    store.applyProjection = store.setSetting = async () => { throw new Error("QuotaExceededError"); };
    h.broadcast(h.rotate());
    h.publish(h.text("a2", "two"));
    h.grantLate();
    await until(() => h.items(session).includes("a2"));
    store.applyProjection = write;
    store.setSetting = save;
    h.publish(h.text("a3", "three"));
    await until(() => h.items(session).includes("a3"));
    session.close();
    const restarted = await h.connect(h.phone, store);
    await until(() => h.items(restarted).includes("a3"));
    expect(h.items(restarted)).toEqual(["a1", "a2", "a3"]);
  });
});

describe("what a device shows after a restart", () => {
  test("title, mode, model, parent and time come back from the cache without a relay", async () => {
    const h = await createAccountHarness();
    const ts = Date.now() - 86_400_000;
    h.header({ parentThread: "thr_parent" }, ts);
    const store = new MemoryLocalStore();
    const live = await h.connect(h.phone, store);
    await until(() => live.thread(h.thread)?.summary.location.model === "gpt-5");
    await settle();
    const before = live.thread(h.thread)!.summary;
    live.close();

    const cached = await h.connect(h.phone, store);
    const after = cached.thread(h.thread)!.summary;
    expect(after.location).toEqual(before.location);
    expect(after.parentThreadId).toBe("thr_parent");
    expect(after.updatedAt).toBe(ts);
  });

  test("an unnamed thread shows its first message as title, and its real workspace, on every device", async () => {
    const h = await createAccountHarness();
    h.header({ title: "" });
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    expect(session.thread(h.thread)?.summary.location.workspaceMode).toBe("main");
    h.publish({ item: "u1", kind: "user_message", ts: Date.now(), status: "completed", data: { text: "  你好  " } });
    h.publish({ item: "u2", kind: "user_message", ts: Date.now(), status: "completed", data: { text: "第二条" } });
    const workspace = (extra: Wire = {}) => h.publish({
      item: "itm_workspace",
      kind: "workspace",
      data: { id: h.thread, owner: h.machine.device, branch: `bosun/${h.thread}`, baseCommit: "a".repeat(40), pinned: false, state: "active", cleanAt: null, ...extra },
    });
    workspace();
    await until(() => session.thread(h.thread)?.summary.location.workspaceMode === "worktree");
    expect(session.thread(h.thread)?.summary.title).toBe("你好");
    expect(session.thread(h.thread)?.summary.localChanges).toBeUndefined();
    workspace({ dirty: false, unpushed: 2 });
    await until(() => session.thread(h.thread)?.summary.localChanges === true);
    workspace({ dirty: false, unpushed: 0 });
    await until(() => session.thread(h.thread)?.summary.localChanges === false);
  });

  test("a machine that goes away stops counting as running, and a message on its way starts to wait", async () => {
    const h = await createAccountHarness();
    h.header();
    h.publish({ item: "run_1", kind: "run", run: "run_1", status: "running", data: {} });
    const session = await h.connect(h.phone, new MemoryLocalStore());
    await until(() => session.thread(h.thread)?.summary.running === true);
    h.onCommand((envelope, socket) => socket.push({ v: 0, t: "queued", id: envelope.id }));
    const sent = session.sendMessage(h.thread, "还在吗");
    await settle();
    h.broadcast({ v: 0, t: "presence", device: h.machine.device, online: false });
    await sent;
    expect(session.waitingMessages(h.thread).map(w => w.text)).toEqual(["还在吗"]);
    expect(session.thread(h.thread)?.summary).toMatchObject({ running: false, badge: null });
    h.broadcast({ v: 0, t: "presence", device: h.machine.device, online: true });
    await until(() => session.thread(h.thread)?.summary.running === true);
  });

  test("a message for an offline machine waits, also over a restart, until the machine answers", async () => {
    const h = await createAccountHarness();
    h.header();
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => session.thread(h.thread) !== undefined);
    const commands: Wire[] = [];
    h.onCommand((envelope, socket) => {
      commands.push(envelope);
      socket.push({ v: 0, t: "queued", id: envelope.id });
    });
    h.broadcast({ v: 0, t: "presence", device: h.machine.device, online: false });
    await session.sendMessage(h.thread, "第一条");
    await session.sendMessage(h.thread, "第二条");
    expect(session.waitingMessages(h.thread).map(w => w.text)).toEqual(["第一条", "第二条"]);
    await settle();
    session.close();

    const restarted = await h.connect(h.phone, store);
    await until(() => restarted.thread(h.thread) !== undefined);
    expect(restarted.waitingMessages(h.thread)).toHaveLength(2);
    h.reply(commands[0]!);
    h.reply(commands[1]!, { outcome: "rejected", reason: "closed" });
    await until(() => restarted.waitingMessages(h.thread)[0]?.failed === true);
    const [refused, ...others] = restarted.waitingMessages(h.thread);
    expect([refused?.text, others.length]).toEqual(["第二条", 0]);
    await restarted.dismissWaitingMessage(h.thread, refused!.id);
    expect(restarted.waitingMessages(h.thread)).toEqual([]);

    // The machine cannot tell whether this one arrived.
    h.broadcast({ v: 0, t: "presence", device: h.machine.device, online: false });
    await restarted.sendMessage(h.thread, "第三条");
    h.reply(commands.at(-1)!, { outcome: "indeterminate", reason: "delivery_unknown" });
    await until(() => restarted.waitingMessages(h.thread)[0]?.unknown === true);
    const [unsure] = restarted.waitingMessages(h.thread);
    expect(unsure).not.toHaveProperty("failed");
    await restarted.dismissWaitingMessage(h.thread, unsure!.id);
    expect(restarted.waitingMessages(h.thread)).toEqual([]);
  });

  test("a picture of a message is read by its ID, and what cannot be read says why", async () => {
    const h = await createAccountHarness();
    h.header();
    const bytes = new TextEncoder().encode("picture");
    const [stored, gone] = [sealBlob(bytes), sealBlob(bytes)];
    h.blobs.set(stored.reference.blob, stored.ciphertext);
    const file = (id: string, more: object) => ({ id, name: `${id}.png`, mime: "image/png", size: bytes.length, ...more });
    const attachments = [
      file("att_ok", { ...stored.reference, width: 4, height: 2 }), file("att_gone", gone.reference),
      file("att_local", { writerLocal: true }), file("att_new", { ...stored.reference, storageId: 7 }),
    ];
    h.append({
      item: "itm_call", kind: "tool_call",
      data: { server: "codex", name: "imageGeneration", input: { prompt: "a cat" }, output: "[image]", attachments } as RecordBody["data"],
    });
    const session = await h.connect(h.phone, new MemoryLocalStore());
    await until(() => h.items(session).includes("itm_call"));
    const run = session.thread(h.thread)!.items.find(item => item.id === "itm_call") as ToolRunItem;
    expect(run.steps[0]).toMatchObject({
      generatedImage: { prompt: "a cat" },
      attachments: [{ id: "att_ok", kind: "image", width: 4, height: 2 }, { id: "att_gone" }, { id: "att_local" }, { id: "att_new" }],
    });
    expect(JSON.stringify(run)).not.toContain(stored.reference.fileKey);
    const read = (id: string) => session.readAttachment(h.thread, "itm_call", id);
    expect(await read("att_ok")).toEqual(bytes);
    await expect(read("att_gone")).rejects.toMatchObject({ code: "attachment_expired", message: "附件已过期" });
    await expect(read("att_local")).rejects.toMatchObject({ code: "attachment_writer_local" });
    await expect(read("att_new")).rejects.toMatchObject({ code: "unsupported_storage" });
    await expect(read("att_other")).rejects.toMatchObject({ code: "attachment_not_synced" });
  });

  test("an artifact that the storage does not have comes from its machine", async () => {
    const h = await createAccountHarness();
    h.header();
    const page = new TextEncoder().encode("<!doctype html><h1>Tides</h1>");
    const { size, ...kept } = sealBlob(page).reference;
    h.append({
      item: "art_tides", kind: "artifact",
      data: { artifact: "art_tides", version: 1, state: "active", title: "Tides", artifactKind: "html", bytes: size, sha256: b64u(sha256(page)), ...kept, replies: false, updatedAt: Date.now() } as RecordBody["data"],
    });
    const session = await h.connect(h.phone, new MemoryLocalStore());
    await until(() => h.items(session).includes("art_tides"));
    const load = () => session.loadArtifactPreview(h.thread, "art_tides");
    await expect(load()).rejects.toMatchObject({ code: "not_found" });

    h.announce({ attachmentRead: true });
    await until(() => session.machines().some(m => m.online && m.supportsAttachmentRead));
    h.onCommand(envelope => h.refuseFile(envelope, "not_found"));
    await expect(load()).rejects.toMatchObject({ code: "not_found", message: "没有找到产物文件，它可能还没上传。请让生成它的电脑保持在线，再重试" });
    h.onCommand(envelope => h.replyFile(envelope, "blob", page.map(byte => byte ^ 1)));
    await expect(load()).rejects.toMatchObject({ code: "integrity" });
    h.onCommand(envelope => {
      expect(h.openBody(envelope)).toMatchObject({ op: "fs.readAttachment", path: "art_tides/art_tides" });
      h.replyFile(envelope, "blob", page);
    });
    await load();
    expect(session.thread(h.thread)!.items.find(item => item.id === "art_tides")).toMatchObject({ previewHtml: expect.stringContaining("Tides") });
  });

  /** An account with one Markdown artifact whose storage a browser cannot read: fetch throws, as it does without CORS. */
  async function unreadableMarkdown() {
    const h = await createAccountHarness();
    h.header();
    const text = "# 潮汐\n\n| 港口 | 高潮 |\n| --- | --- |\n| 厦门 | 06:12 |\n";
    const page = new TextEncoder().encode(text);
    const sealed = sealBlob(page);
    const { size, ...kept } = sealed.reference;
    h.blobs.set(kept.blob, sealed.ciphertext);
    h.append({
      item: "art_notes", kind: "artifact",
      data: { artifact: "art_notes", version: 1, state: "active", title: "Notes", artifactKind: "markdown", bytes: size, sha256: b64u(sha256(page)), ...kept, replies: false, updatedAt: Date.now() } as RecordBody["data"],
    });
    h.fetchStorage = async () => { throw new TypeError("Failed to fetch"); };
    const session = await h.connect(h.phone, new MemoryLocalStore());
    await until(() => h.items(session).includes("art_notes"));
    return {
      h, session, page, text,
      load: () => session.loadArtifactPreview(h.thread, "art_notes"),
      shown: () => session.thread(h.thread)!.items.find(item => item.id === "art_notes") as { previewText?: string },
    };
  }

  test("a Markdown artifact that the browser cannot fetch from the storage comes from its machine", async () => {
    const { h, session, page, text, load, shown } = await unreadableMarkdown();
    h.announce({ attachmentRead: true });
    await until(() => session.machines().some(m => m.online && m.supportsAttachmentRead));
    h.onCommand(envelope => h.replyFile(envelope, "blob", page));
    await load();
    expect(shown().previewText).toBe(text);
  });

  test("an artifact that neither the storage nor its machine gives says what each of them needs", async () => {
    const { h, session, load } = await unreadableMarkdown();
    await expect(load()).rejects.toMatchObject({ code: "unavailable", message: expect.stringContaining("生成它的电脑不在线") });
    h.announce({ attachmentRead: true });
    await until(() => session.machines().some(m => m.online && m.supportsAttachmentRead));
    h.onCommand(envelope => h.refuseFile(envelope, "not_found"));
    await expect(load()).rejects.toMatchObject({ code: "unavailable", message: expect.stringContaining("生成它的电脑上也没有这个文件了") });
  });

  test("a late answer for an older version of a site does not take the files of the newer one away", async () => {
    const h = await createAccountHarness();
    h.header();
    /** One `index.html` in a ustar archive. */
    const site = (html: string) => {
      const file = new TextEncoder().encode(html);
      const tar = new Uint8Array(2048);
      const put = (at: number, text: string) => tar.set(new TextEncoder().encode(text), at);
      put(0, "index.html"); put(100, "0000644\0"); put(124, `${file.length.toString(8).padStart(11, "0")}\0`); put(148, "        "); put(156, "0"); put(257, "ustar\x0000");
      put(148, `${tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `);
      tar.set(file, 512);
      return { tar, sealed: sealBlob(tar) };
    };
    const sites = [site("<h1>one"), site("<h1>two")];
    const record = (version: number) => {
      const { tar, sealed: { reference: { size, ...kept } } } = sites[version - 1]!;
      return {
        item: "art_site", kind: "artifact" as const,
        data: { artifact: "art_site", version, state: "active", title: "Site", artifactKind: "site", entry: "index.html", files: 1, bytes: size, sha256: b64u(sha256(tar)), ...kept, replies: false, updatedAt: Date.now() } as RecordBody["data"],
      };
    };
    let answerFirst: (() => void) | undefined;
    h.fetchStorage = async url => {
      const [first, second] = sites.map(one => one.sealed);
      const body = (sealed: typeof first) => new Response(new Uint8Array(sealed!.ciphertext));
      if (!url.includes(first!.reference.blob)) return body(second);
      return await new Promise(resolve => { answerFirst = () => resolve(body(first)); });
    };
    for (const one of sites) h.blobs.set(one.sealed.reference.blob, one.sealed.ciphertext);
    h.append(record(1));
    const session = await h.connect(h.phone, new MemoryLocalStore());
    await until(() => h.items(session).includes("art_site"));
    const late = session.loadArtifactPreview(h.thread, "art_site");
    await until(() => answerFirst !== undefined);
    h.publish(record(2));
    await until(() => session.thread(h.thread)!.items.some(item => item.id === "art_site" && (item as { version?: number }).version === 2));
    await session.loadArtifactPreview(h.thread, "art_site");
    expect(session.artifactSite(h.thread, "art_site")?.version).toBe(2);
    answerFirst!();
    await late;
    expect(session.artifactSite(h.thread, "art_site")?.version).toBe(2);
  });

  test("a load that the connection ends says so, also when it is back before the load has failed", async () => {
    const { h, session, load } = await unreadableMarkdown();
    let end!: () => void;
    h.fetchStorage = () => new Promise((_, reject) => { end = () => reject(new TypeError("Failed to fetch")); });
    const loading = load().then(() => undefined, error => error);
    await until(() => end !== undefined);
    h.drop();
    await until(() => session.connection() !== "connected");
    await until(() => session.connection() === "connected", 10_000);
    end();
    expect(await loading).toMatchObject({ code: "disconnected" });
  });

  test("storage that stays silent does not hold up the copy of the machine, and its late answer changes nothing", async () => {
    const { h, session, page, text, load, shown } = await unreadableMarkdown();
    h.announce({ attachmentRead: true });
    await until(() => session.machines().some(m => m.online && m.supportsAttachmentRead));
    let downloads = 0;
    let abandoned = false;
    h.fetchStorage = (url, signal) => {
      downloads++;
      signal?.addEventListener("abort", () => { abandoned = true; });
      return new Promise(() => {});
    };
    let asked = 0;
    h.onCommand(envelope => { asked++; h.replyFile(envelope, "blob", page); });
    const started = performance.now();
    await Promise.all([load(), load(), load()]);
    expect(performance.now() - started).toBeLessThan(2_500);
    expect(shown().previewText).toBe(text);
    expect({ downloads, asked, abandoned }).toEqual({ downloads: 1, asked: 1, abandoned: true });
  });

  test("a picture that the storage does not have comes from its machine, once that is there", async () => {
    const h = await createAccountHarness();
    h.header();
    const bytes = new Uint8Array(100_000).map((_, n) => n);
    const kept = sealBlob(bytes);
    const DAY = 24 * 60 * 60 * 1000;
    const draw = (item: string, ts: number, more: object = {}) => h.append({
      item, kind: "tool_call", ts,
      data: { server: "codex", name: "imageGeneration", output: "[image]", attachments: [{ id: "att_1", name: "a.png", mime: "image/png", ...kept.reference, ...more }] } as RecordBody["data"],
    });
    draw("itm_copied", Date.now());
    draw("itm_local", Date.now(), { writerLocal: true });
    draw("itm_old", Date.now() - 100 * DAY);
    const session = await h.connect(h.phone, new MemoryLocalStore());
    await until(() => h.items(session).includes("itm_old"));
    const online = (on: boolean) => h.broadcast({ v: 0, t: "presence", device: h.machine.device, online: on });
    const read = (item: string) => session.readAttachment(h.thread, item, "att_1");
    const code = async (item: string) => (await read(item).then(() => ({ code: "read" }), error => error)).code;

    h.announce({});
    await until(() => session.machines().some(m => m.id === h.machine.device && m.online));
    expect(await code("itm_copied")).toBe("attachment_expired");
    expect(await code("itm_local")).toBe("attachment_writer_local");

    h.announce({ attachmentRead: true });
    await until(() => session.machines().some(m => m.supportsAttachmentRead));
    const asked: Wire[] = [];
    h.onCommand(envelope => { asked.push(h.openBody(envelope)); h.replyFile(envelope, "blob", bytes); });
    expect(await read("itm_copied")).toEqual(bytes);
    expect(await read("itm_local")).toEqual(bytes);
    expect(asked.map(({ op, path }) => ({ op, path }))).toEqual([
      { op: "fs.readAttachment", path: "itm_copied/att_1" }, { op: "fs.readAttachment", path: "itm_local/att_1" },
    ]);
    h.onCommand(envelope => h.replyFile(envelope, "blob", bytes.subarray(1)));
    expect(await code("itm_copied")).toBe("attachment_not_synced");
    h.onCommand(envelope => h.refuseFile(envelope, "not_found"));
    expect(await code("itm_copied")).toBe("attachment_expired");

    online(false);
    await until(() => session.machines().every(m => !m.online));
    await expect(read("itm_copied")).rejects.toMatchObject({ code: "attachment_waits_for_machine", message: "仅保存在原机上，原机上线后可查看" });
    expect(await code("itm_local")).toBe("attachment_waits_for_machine");
    expect(await code("itm_old")).toBe("attachment_expired");

    // The machine sent it to the storage. Whoever looks at the thread hears of it.
    expect(session.thread(h.thread)!.attachmentsReady).toBeUndefined();
    h.blobs.set(kept.reference.blob, kept.ciphertext);
    h.frame({ kind: "attachment_ready", blob: kept.reference.blob });
    await until(() => session.thread(h.thread)!.attachmentsReady === 1);
    for (const item of ["itm_copied", "itm_local", "itm_old"]) expect(await read(item)).toEqual(bytes);
  });

  test("the files of a thread's project are listed and read from its machine, and a damaged reply is refused", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone, new MemoryLocalStore());
    await until(() => session.connection() === "connected" && Boolean(session.thread(h.thread)));
    h.announce({});
    await until(() => session.machines().some(m => m.id === h.machine.device && m.online));
    const bytes = (text: string) => new TextEncoder().encode(text);
    const tree = [
      { children: [{ kind: "file", name: "a.ts" }], kind: "directory", name: "src", truncated: false },
      { kind: "file", name: "README.md" },
    ];
    h.onCommand(envelope => h.replyFile(envelope, "tree", canonicalBytes(tree)));
    expect(await session.listFiles(h.thread)).toEqual([
      { name: "src", path: "src", kind: "directory", truncated: false, children: [{ name: "a.ts", path: "src/a.ts", kind: "file" }] },
      { name: "README.md", path: "README.md", kind: "file" },
    ]);
    const long = "行\n".repeat(40_000);
    h.onCommand(envelope => h.replyFile(envelope, "utf8", bytes(long)));
    expect(await session.readFile(h.thread, "src/a.ts")).toEqual({ text: long, truncated: false });
    h.onCommand(envelope => h.replyFile(envelope, "utf8", bytes("one"), "A".repeat(43)));
    await expect(session.readFile(h.thread, "src/a.ts")).rejects.toMatchObject({ code: "invalid" });
  });

  test("the changes in a thread's folder are read from its machine, and a folder without Git is no error", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone, new MemoryLocalStore());
    await until(() => session.connection() === "connected" && Boolean(session.thread(h.thread)));
    h.announce({ workspaceChanges: true });
    await until(() => session.machines().some(m => m.id === h.machine.device && m.online && m.supportsWorkspaceChanges === true));
    const asked: Wire[] = [];
    let reply: Wire = { entries: [{ status: "??", path: "out.txt" }], truncated: false };
    h.onCommand(envelope => {
      const { ckpt: _, ...body } = h.openBody(envelope);
      asked.push(body);
      h.reply(envelope, reply);
    });
    const file = { path: "out.txt", kind: "add" as const };
    expect(await session.workspaceChanges(h.thread)).toEqual({ git: true, files: [file], truncated: false });
    reply = { diff: "--- /dev/null\n+++ b/out.txt\n@@ -0,0 +1,1 @@\n+one\n", truncated: false };
    expect(await session.workspaceDiff(h.thread, file)).toMatchObject({ path: "out.txt", added: 1, binary: false });
    reply = { outcome: "rejected", reason: "not_a_repo" };
    expect(await session.workspaceChanges(h.thread)).toEqual({ git: false, files: [], truncated: false });
    reply = { outcome: "rejected", reason: "denied" };
    await expect(session.workspaceDiff(h.thread, file)).rejects.toMatchObject({ code: "denied" });
    expect(asked.slice(0, 2)).toEqual([
      { op: "git.status", thread: h.thread },
      { op: "git.diff", thread: h.thread, path: "out.txt", base: "HEAD" },
    ]);
  });

  test("directory commands carry handles and an expiry, and are not sent again after a reconnect", async () => {
    const h = await createAccountHarness();
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store, { commandAckTimeoutMs: 60 });
    await until(() => session.connection() === "connected");
    await settle();
    const machine = h.machine.device;
    const page = { folder: "A".repeat(24), names: ["work"], more: false, canAdd: false };
    const bodies: Wire[] = [];
    let reply: Wire = { projectFolders: page };
    h.onCommand(envelope => {
      const { ckpt: _, expiresAt, ...body } = h.openBody(envelope);
      if (expiresAt !== undefined) expect(Math.abs((expiresAt as number) - Date.now() - 30_000)).toBeLessThan(5_000);
      bodies.push({ ...body, expires: expiresAt !== undefined });
      // A clone is answered later than any other command is waited for.
      if (body.op === "project_clone") setTimeout(() => h.reply(envelope, reply), 120);
      else h.reply(envelope, reply);
    });
    expect(await session.browseFolders(machine)).toEqual(page);
    await session.browseFolders(machine, { folder: page.folder, child: 0 });
    reply = { projectFolders: { ...page, names: ["../etc"] } };
    await expect(session.browseFolders(machine, { folder: page.folder, next: true })).rejects.toMatchObject({ code: "invalid" });
    reply = { project: "prj_1" };
    expect(await session.addFolder(machine, page.folder)).toBe("prj_1");
    expect(await session.cloneProject(machine, { folder: page.folder, remote: "https://github.com/a/b.git", name: "b" })).toBe("prj_1");
    // An already registered directory is refused, and the refusal names its project.
    reply = { outcome: "rejected", reason: "duplicate", project: "prj_2" };
    expect(await session.addDiscovered(machine, "cand_x")).toBe("prj_2");
    reply = { outcome: "rejected", reason: "unknown_candidate" };
    await expect(session.addFolder(machine, page.folder)).rejects.toMatchObject({ code: "unknown_candidate" });
    expect(bodies.slice(0, 6)).toEqual([
      { op: "project_folders", expires: true },
      { op: "project_folders", folder: page.folder, child: 0, expires: true },
      { op: "project_folders", folder: page.folder, next: true, expires: true },
      { op: "project_folder_add", folder: page.folder, expires: true },
      { op: "project_clone", folder: page.folder, remote: "https://github.com/a/b.git", name: "b", expires: true },
      { op: "project_add", candidate: "cand_x", expires: false },
    ]);

    h.onCommand(null);
    const lost = session.addFolder(machine, page.folder).catch((err: { code: string }) => err.code);
    await settle();
    expect(await store.pendingCommands()).toEqual([]);
    expect(await lost).toBe("timeout");
  });

  test("a queued message sits where it was sent, in the same order on every device", async () => {
    const h = await createAccountHarness();
    h.header();
    const store = new MemoryLocalStore();
    const live = await h.connect(h.phone, store);
    const user = (status: RecordBody["status"], text = "next") => ({
      item: "msg_q",
      kind: "user_message" as const,
      status,
      data: { text, origin: "user", delivery: "queue", ...(status === "completed" ? {} : { queue: { position: 1 } }) },
    });
    h.publish(user("pending"));
    await until(() => live.thread(h.thread)?.queued.length === 1);
    expect(h.items(live)).toEqual([]);
    h.publish(user("pending", "edited elsewhere"));
    await until(() => live.thread(h.thread)?.queued[0]?.text === "edited elsewhere");
    h.publish(h.text("a1", "previous answer"));
    h.publish(user("completed", "edited elsewhere"));
    h.publish(h.text("a2", "next answer"));
    await until(() => h.items(live).includes("a2"));
    expect(live.thread(h.thread)?.queued).toEqual([]);
    expect(h.items(live)).toEqual(["a1", "msg_q", "a2"]);

    const other = await h.connect(h.laptop);
    await until(() => h.items(other).includes("a2"));
    expect(h.items(other)).toEqual(["a1", "msg_q", "a2"]);
    live.close();
    const cached = await h.connect(h.phone, store);
    expect(h.items(cached)).toEqual(["a1", "msg_q", "a2"]);
  });

  test("a queued message removed on one device disappears from the others", async () => {
    const h = await createAccountHarness();
    h.header();
    const data = { text: "never mind", origin: "user", queue: { position: 1 } };
    h.append({ item: "msg_q", kind: "user_message", status: "pending", data });
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => session.thread(h.thread)?.queued.length === 1);
    h.publish({ item: "msg_q", kind: "user_message", status: "cancelled", data });
    await until(() => session.thread(h.thread)?.queued.length === 0);
    expect(h.items(session)).toEqual([]);
    session.close();
    const cached = await h.connect(h.phone, store);
    expect(cached.thread(h.thread)?.queued).toEqual([]);
    expect(h.items(cached)).toEqual([]);
  });
});

describe("streaming text on a second device", () => {
  test("a device that joins mid-reply follows it, and marks the text it missed", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "", "running"));
    const session = await h.connect(h.phone);
    await until(() => h.items(session).includes("a1"));
    h.delta("a1", 5, "world");
    await settle();
    expect(h.md(session, "a1")).toBe("…world");
    h.frame({ kind: "delta_snapshot", item: "a1", part: "text", through: 5, text: "hello world" });
    h.delta("a1", 6, "!");
    await until(() => h.md(session, "a1") === "hello world!");
    // A snapshot behind the current text changes nothing.
    h.frame({ kind: "delta_snapshot", item: "a1", part: "text", through: 3, text: "hello" });
    await settle();
    expect(h.md(session, "a1")).toBe("hello world!");
    h.publish(h.text("a1", "hello world! Done."));
    await until(() => h.md(session, "a1") === "hello world! Done.");
  });

  test("two tabs of one device both show the whole reply", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "", "running"));
    const store = new MemoryLocalStore();
    const first = await h.connect(h.phone, store);
    const second = await h.connect(h.phone, store);
    await until(() => h.items(first).includes("a1") && h.items(second).includes("a1"));
    for (const [idx, text] of ["one ", "two ", "three"].entries()) h.delta("a1", idx, text);
    await until(() => h.md(first, "a1") === "one two three");
    await until(() => h.md(second, "a1") === "one two three");
  });

  test("a reconnect mid-reply keeps the text already shown", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "", "running"));
    const session = await h.connect(h.phone);
    await until(() => h.items(session).includes("a1"));
    h.delta("a1", 0, "hello ");
    await until(() => h.md(session, "a1") === "hello ");
    h.drop();
    await until(() => session.connection() === "connected");
    await settle();
    h.delta("a1", 4, "tail");
    await settle();
    expect(h.md(session, "a1")).toBe("hello …tail");
  });
});

describe("metadata set on another device", () => {
  test("a rename shows here, survives a new thread header and a restart", async () => {
    const h = await createAccountHarness();
    h.header();
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => session.thread(h.thread) !== undefined);
    h.meta("title", "在笔记本上改的名字");
    await until(() => session.thread(h.thread)?.summary.title === "在笔记本上改的名字");
    h.broadcast(h.header({ model: "gpt-6" }));
    await until(() => session.thread(h.thread)?.summary.location.model === "gpt-6");
    expect(session.thread(h.thread)?.summary.title).toBe("在笔记本上改的名字");
    session.close();
    const cached = await h.connect(h.phone, store);
    expect(cached.thread(h.thread)?.summary.title).toBe("在笔记本上改的名字");
    h.meta("title", null);
    await until(() => cached.thread(h.thread)?.summary.title === "记录标题");
  });

  test("a change sealed under a key this device receives later is applied once the key arrives", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    h.broadcast(h.rotate());
    h.meta("pinned", true);
    await settle();
    expect(session.thread(h.thread)?.summary.pinned).toBeFalsy();
    h.grantLate();
    await until(() => session.thread(h.thread)?.summary.pinned === true);
  });
});

describe("changes to the device list", () => {
  test("a rename by a device this one has not heard of yet is applied once its entry arrives", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    const tablet = createDevice("client");
    const entry = h.addDevice(tablet);
    h.meta("title", "平板改的名字", tablet);
    await settle();
    expect(session.thread(h.thread)?.summary.title).toBe("记录标题");
    h.broadcast(entry);
    await until(() => session.thread(h.thread)?.summary.title === "平板改的名字");
  });

  test("a key granted before the matching device entry arrives is kept", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    h.addDevice(createDevice("client"));
    h.broadcast(h.rotate());
    h.publish(h.text("a1", "after the rotation"));
    h.grantLate();
    await until(() => h.items(session).includes("a1"));
  });
});

describe("sending while the connection drops", () => {
  test("a send survives a reconnect under the same id, so it neither fails nor runs twice", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    const seen: Wire[] = [];
    h.onCommand((envelope, socket) => {
      seen.push(envelope);
      if (seen.length === 1) socket.drop();
      else h.reply(envelope, { disposition: "dispatched" });
    });
    await session.sendMessage(h.thread, "ship it");
    expect(seen.length).toBe(2);
    expect(seen[1]).toEqual(seen[0]!);
  });

  test("an unanswered send says the result is unknown instead of failed", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone, new MemoryLocalStore(), { commandAckTimeoutMs: 50 });
    await until(() => session.thread(h.thread) !== undefined);
    const error = await session.sendMessage(h.thread, "hi").catch(err => err as Error & { code?: string });
    expect(error).toMatchObject({ code: "delivery_unknown" });
  });

  test("a command the relay refuses fails at once with its reason and keeps the session", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    h.onCommand((envelope, socket) => socket.push({ v: 0, t: "error", code: "revoked_device", id: envelope.id }));
    const error = await session.sendMessage(h.thread, "hi").catch(err => err as Error & { code?: string });
    expect(error).toMatchObject({ code: "revoked_device" });
    expect(session.connection()).toBe("connected");
  });

  test("an answer does not wait behind a long catch-up", async () => {
    const h = await createAccountHarness();
    h.header();
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store, { commandAckTimeoutMs: 200 });
    await until(() => session.thread(h.thread) !== undefined);
    await settle();
    const write = store.applyProjection.bind(store);
    store.applyProjection = async batch => { await Bun.sleep(20); await write(batch); };
    h.onCommand(envelope => h.reply(envelope));
    for (let n = 0; n < 40; n++) h.publish(h.text(`b${n}`, "backlog"));
    await session.sendMessage(h.thread, "hi");
  });

  test("steering and sending a queued message now name the active run", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append({ item: "run_1", kind: "run", status: "running", run: "run_1" });
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread)?.summary.running === true);
    const bodies: Wire[] = [];
    h.onCommand(envelope => {
      bodies.push(h.openBody(envelope));
      h.reply(envelope);
    });
    await session.steer(h.thread, "also this");
    await session.promoteQueued(h.thread, "msg_q");
    expect(bodies[0]).toMatchObject({ op: "send", delivery: "steer", expectedRun: "run_1" });
    expect(bodies[1]).toMatchObject({ op: "queue_edit", queuedItem: "msg_q", promote: true, expectedRun: "run_1" });
  });

  test("an answer to a follow-up question does not wait for the turn to end", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append({ item: "run_1", kind: "run", status: "running", run: "run_1" });
    h.append({
      item: "ask", kind: "question", status: "waiting", run: "run_1",
      data: { request: "req_1", delivery: "follow_up", questions: [{ id: "q", question: "Which?", options: [{ label: "x" }] }] },
    });
    const session = await h.connect(h.phone);
    await until(() => Boolean(session.thread(h.thread)?.items.some(item => item.kind === "question")));
    const bodies: Wire[] = [];
    h.onCommand(envelope => {
      bodies.push(h.openBody(envelope));
      h.reply(envelope);
    });
    await session.answerQuestion(h.thread, "ask", { q: { selected: ["x"], other: null } });
    expect(bodies).toMatchObject([{ op: "send", delivery: "steer", expectedRun: "run_1", text: "x" }]);
  });
});

describe("threads that ended on another device", () => {
  test("a thread deleted for good disappears, live or on the next connection, and stays away", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    const phoneStore = new MemoryLocalStore();
    const phone = await h.connect(h.phone, phoneStore);
    const laptopStore = new MemoryLocalStore();
    const laptop = await h.connect(h.laptop, laptopStore);
    await until(() => h.items(phone).length === 1 && h.items(laptop).length === 1);
    laptop.close();
    await settle();
    const note = (id: string) => ({ id, path: "a.ts", at: 0, lines: [], text: id });
    const put = [{ threadId: h.thread, note: note("gone") }, { threadId: "thr_other", note: note("kept") }];
    await changeDiffNotes(phoneStore, phone.accountId, { put });

    h.broadcast(h.deleteThread());
    await until(() => phone.thread(h.thread) === undefined);
    expect(phone.isThreadDeleted(h.thread)).toBe(true);
    await settle();
    expect(await loadDiffNotes(phoneStore, phone.accountId)).toEqual([put[1]!]);
    h.publish(h.text("a2", "late"));
    await settle();
    expect(phone.threads()).toEqual([]);

    const back = await h.connect(h.laptop, laptopStore);
    await until(() => back.isThreadDeleted(h.thread));
    expect(back.threads()).toEqual([]);
    expect(await laptopStore.listThreads()).toEqual([]);
    expect((await laptopStore.threadState(h.thread)).records).toEqual([]);
    back.close();
    const again = await h.connect(h.laptop, laptopStore);
    expect(again.threads()).toEqual([]);
  });

  test("a deletion that does not verify removes nothing", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    const marker = h.deleteThread();
    marker.sig = b64u(new Uint8Array(64).fill(1));
    h.broadcast(marker);
    h.broadcast({ v: 0, t: "error", code: "thread_deleted", thread: h.thread });
    h.drop();
    await Bun.sleep(1_500);
    expect(session.thread(h.thread)).toBeDefined();
    expect(session.isThreadDeleted(h.thread)).toBe(false);
  });

  test("a new device reads a removed machine's thread up to the signed cutoff, read-only", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    h.rotate();
    h.append(h.text("a2", "two"));
    h.removeMachine();
    h.append(h.text("a3", "written after the removal"));
    const session = await h.connect(h.phone);
    await until(() => h.items(session).length === 2);
    expect(h.items(session)).toEqual(["a1", "a2"]);
    const { location, running } = session.thread(h.thread)!.summary;
    expect(location.machineRemoved).toBe(true);
    expect(running).toBe(false);
  });

  test("without the first key, the part after it still shows, and the key fills in the rest", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    h.rotate();
    h.append(h.text("a2", "two"));
    h.removeMachine();
    h.forgetFirstKey();
    const session = await h.connect(h.phone);
    await until(() => h.items(session).includes("a2"));
    h.grantFirst();
    await until(() => h.items(session).includes("a1"));
    expect(h.items(session)).toEqual(["a1", "a2"]);
  });

  test("history that does not end at the cutoff record is never shown", async () => {
    const forged = await createAccountHarness();
    forged.header();
    forged.append(forged.text("a1", "one"));
    forged.append(forged.text("a2", "genuine"));
    forged.removeMachine();
    forged.rewriteLast(forged.text("a2", "rewritten"));
    const session = await forged.connect(forged.phone);
    await settle();
    expect(session.thread(forged.thread)).toBeUndefined();

    const uncovered = await createAccountHarness();
    uncovered.header();
    uncovered.removeMachine({ cutoff: false });
    const other = await uncovered.connect(uncovered.phone);
    await settle();
    expect(other.thread(uncovered.thread)).toBeUndefined();
  });

  test("a machine removed while a device is offline ends its thread there, without losing what was cached", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    const store = new MemoryLocalStore();
    const before = await h.connect(h.phone, store);
    await until(() => h.items(before).length === 1);
    await settle();
    before.close();
    h.append(h.text("a2", "written later"));
    h.removeMachine();
    const after = await h.connect(h.phone, store);
    await until(() => h.items(after).length === 2);
    expect(after.thread(h.thread)?.summary.location.machineRemoved).toBe(true);
  });
});
