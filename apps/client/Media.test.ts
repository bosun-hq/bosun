// Desktop-Media rules without the UI: image layouts, sizes, file types, chip states, the lightbox's
// footer and zoom, line selection, and lightbox navigation in the store.
//   nsh test Media.test.ts
import { expect, test } from "nsh/test";
import { BlobTransfer } from "@bosun/crypto/blob-transfer";
import { localUrl, sha256Hex, verifyAttachment } from "./src/data/attachments";
import { FakeDataSource } from "./testing/fixtures/fake";
import { MEDIA_FILES, MEDIA_THREAD_ID } from "./src/data/mediaFixtures";
import type { ImageRef, PendingAttachment } from "./src/data/types";
import { memoryChatSettings } from "./src/data/chatSettings";
import { createStore, extendSelection, linesLabel, type Store } from "./src/store";
import { commandRow } from "./src/data/record-rows";
import { imageHost } from "./src/ui/SafeMarkdown";
import {
  chipStatus,
  fileCaption,
  fileKind,
  fitSize,
  formatBytes,
  imageLayout,
  lightboxFooter,
  linesCaption,
  needsPull,
  sendBlockedHint,
  toggleZoom,
} from "./src/ui/media/model";

test("native attachment transfer uploads only ciphertext and verifies the full download", async () => {
  let ciphertext: Uint8Array<ArrayBuffer> | undefined;
  const operations: unknown[] = [];
  const ticket = "A".repeat(43);
  let uploadUrl: string | undefined;
  const transfer = new BlobTransfer("wss://relay.test/ws", (message) => {
    operations.push(message.t);
    const info = { v: 0, id: message.id, blob: message.blob, expiresAt: Date.now() + 60_000 };
    const result = message.t === "blob_put"
      ? { ...info, t: "blob_put_ticket", url: `https://relay.test/v0/blobs/${message.blob}`, ticket }
      : message.t === "blob_commit"
        ? { ...info, t: "blob_committed" }
        : { ...info, t: "blob_get_url", url: "https://storage.test/blob" };
    queueMicrotask(() => transfer.receive(result));
    return true;
  }, async (url, init) => {
    if (init?.method === "PUT") {
      uploadUrl = String(url);
      expect(new Headers(init.headers).get("Authorization")).toBe(`Bosun-Ticket ${ticket}`);
      ciphertext = new Uint8Array(init.body as Uint8Array);
      return new Response(null, { status: 201 });
    }
    return new Response(ciphertext);
  });
  const data = new TextEncoder().encode("native attachment fixture");
  const ref = await transfer.upload(data);
  expect(uploadUrl).toBe(`https://relay.test/v0/blobs/${ref.blob}`);
  expect(operations).toEqual(["blob_put", "blob_commit"]);
  expect(new TextDecoder().decode(ciphertext!.subarray(0, 4))).toBe("BSB0");
  const restored = await transfer.download(ref);
  expect([...restored]).toEqual([...data]);
});

test("one image keeps its ratio within 320; two side by side; more in a grid with +N", () => {
  expect(fitSize(1440, 900)).toEqual({ width: 320, height: 200 });
  expect(fitSize(1170, 2532)).toEqual({ width: 148, height: 320 });
  expect(fitSize(100, 80)).toEqual({ width: 100, height: 80 });
  expect(imageLayout(1, { width: 1440, height: 900 })).toEqual({ kind: "single", width: 320, height: 200 });
  expect(imageLayout(2)).toEqual({ kind: "pair" });
  expect(imageLayout(3)).toEqual({ kind: "grid", tiles: 3, more: 0 });
  expect(imageLayout(5)).toEqual({ kind: "grid", tiles: 5, more: 0 });
  expect(imageLayout(8)).toEqual({ kind: "grid", tiles: 5, more: 3 });
});

test("sizes in decimal units", () => {
  expect(formatBytes(1_200_000)).toBe("1.2 MB");
  expect(formatBytes(380_000)).toBe("380 KB");
  expect(formatBytes(1_800_000_000)).toBe("1.8 GB");
  expect(formatBytes(2_000_000)).toBe("2 MB");
  expect(formatBytes(512)).toBe("512 B");
});

test("file cards by type, and files over 100 MB stay on their machine", () => {
  expect(["a.log", "b.pdf", "c.zip", "d.mp4", "e.csv", "f.dump"].map((n) => fileKind(n).label)).toEqual(["LOG", "PDF", "ZIP", "MP4", "CSV", "BIN"]);
  expect(fileKind("a.log").preview).toBe("text");
  expect(fileKind("b.pdf").preview).toBe("system");
  expect(fileKind("c.zip").preview).toBe("none");
  expect(fileKind("d.mp4").video).toBe(true);
  expect(fileCaption(MEDIA_FILES.log)).toBe("380 KB · 来自 iPhone · 已加密");
  expect(fileCaption(MEDIA_FILES.mp4)).toBe("0:42 · 9.6 MB");
  expect(fileCaption(MEDIA_FILES.csv)).toBe("1,204 行 · 预览前 200 行");
  expect(fileCaption(MEDIA_FILES.bin)).toBe("1.8 GB · 超过 100 MB，留在 dev-vm 上，按需拉取");
  expect(needsPull(MEDIA_FILES.bin)).toBe(true);
  expect(needsPull({ ...MEDIA_FILES.bin, state: "ready" })).toBe(false);
  expect(fileCaption({ ...MEDIA_FILES.bin, state: "pulling", progress: 0.5 })).toBe("正在从 dev-vm 拉取 50%");
});

test("composer chips: encrypted, upload progress, failed with retry, compress on send", () => {
  const a = (p: Partial<PendingAttachment>): PendingAttachment => ({ id: "x", name: "x.png", bytes: 1_200_000, kind: "image", status: "encrypted", ...p });
  expect(chipStatus(a({}))).toEqual({ text: "1.2 MB · 已加密", tone: "description", retry: false });
  expect(chipStatus(a({ status: "uploading", progress: 0.62 }))).toEqual({ text: "加密上传 62%", tone: "subtitle", retry: false });
  expect(chipStatus(a({ status: "failed" }))).toEqual({ text: "上传失败 · ", tone: "danger", retry: true });
  expect(chipStatus(a({ status: "pending", bytes: 18_400_000 })).text).toBe("18.4 MB · 发送时压缩");
  // After Send, while the message waits for its uploads; a failure says why.
  expect(chipStatus(a({ status: "uploading", progress: 0.4 }), true).text).toBe("发送中 · 加密上传 40%");
  expect(chipStatus(a({ status: "pending", bytes: 18_400_000 }), true).text).toBe("发送中 · 压缩并上传");
  expect(chipStatus(a({ status: "failed", error: "网络中断" })).text).toBe("上传失败（网络中断） · ");
  expect(sendBlockedHint(1)).toBe("1 个上传失败，发送前需要重试或移除");
  expect(sendBlockedHint(0)).toBeNull();
});

test("lightbox footer and zoom", () => {
  expect(lightboxFooter(1, 3, 1)).toBe("2 / 3 · 双指缩放 · 双击 100%");
  expect(lightboxFooter(0, 3, 2)).toBe("1 / 3 · 200% · 双击还原");
  expect(toggleZoom(1, 2.5)).toBe(2.5);
  expect(toggleZoom(2.5, 2.5)).toBe(1);
  expect(toggleZoom(1, 0.5)).toBe(1);
});

test("line selection: click, Shift-click extends from the anchor, quote label", () => {
  const one = extendSelection(null, 1204, false);
  expect(one).toEqual({ anchor: 1204, from: 1204, to: 1204 });
  expect(extendSelection(one, 1202, true)).toEqual({ anchor: 1204, from: 1202, to: 1204 });
  expect(extendSelection(one, 1206, false)).toEqual({ anchor: 1206, from: 1206, to: 1206 });
  expect(linesLabel("pay-callback.log", { from: 1204, to: 1204 })).toBe("pay-callback.log L1204");
  expect(linesLabel("pay-callback.log", { from: 1203, to: 1205 })).toBe("pay-callback.log L1203–1205");
  expect(linesCaption(1198, 13, null)).toBe("第 1,198–1,210 行");
  expect(linesCaption(1198, 13, { from: 1203, to: 1205 })).toBe("已选第 1,203–1,205 行");
});

test("lightbox navigation stays within the message's images; quoting closes it", async () => {
  const s = createStore(new FakeDataSource({ connectDelayMs: 0 }));
  await s.load();
  await s.select(MEDIA_THREAD_ID);
  const images: ImageRef[] = [1, 2, 3].map((n) => ({ id: `i${n}`, name: `${n}.png`, width: 10, height: 10, bytes: 1 }));
  s.openLightbox("m", images, 1);
  s.stepLightbox(1);
  expect(s.lightbox()!.index).toBe(2);
  s.stepLightbox(1);
  expect(s.lightbox()!.index).toBe(2);
  s.zoomLightbox(3);
  s.stepLightbox(-5);
  expect(s.lightbox()).toEqual({ itemId: "m", images, index: 0, zoom: 1 });
  s.zoomLightbox(100);
  expect(s.lightbox()!.zoom).toBe(8);
  s.quoteImage(images[0]!);
  expect(s.lightbox()).toBeNull();
  expect(s.quotes()).toEqual([{ id: "i1", label: "1.png" }]);
  s.quoteImage(images[0]!);
  expect(s.quotes().length).toBe(1);
});

/** A store with cross-device draft sync on (it is off by default): the media thread's draft chips
 * from another device then arrive with its snapshot. */
async function syncedStore() {
  const s = createStore(new FakeDataSource({ connectDelayMs: 0 }), undefined, undefined, memoryChatSettings());
  await s.load();
  await s.preferences.actions!.loaded;
  await s.preferences.actions!.setAccount({ syncDrafts: true });
  return s;
}

test("the media thread's draft brings its chips once; they follow the thread", async () => {
  const s = await syncedStore();
  await s.select(MEDIA_THREAD_ID);
  expect(s.attachments().map((a) => a.status)).toEqual(["encrypted", "uploading", "failed", "pending", "encrypted"]);
  expect(s.canSend()).toBe(false);
  s.removeAttachment("pa-3");
  expect(s.canSend()).toBe(true);
  await s.select("t-pay");
  expect(s.attachments()).toEqual([]);
  await s.select(MEDIA_THREAD_ID);
  expect(s.attachments().length).toBe(4);
});

// Review of #115

test("only verified local bytes become an image URL; nothing from a message does", async () => {
  const bytes = new TextEncoder().encode("png bytes");
  const good = await verifyAttachment(bytes, await sha256Hex(bytes), "image/png");
  expect(localUrl(good)?.startsWith("blob:")).toBe(true);
  expect(await verifyAttachment(bytes, "00".repeat(32))).toBeNull();
  // A message can carry any object or string; none of them is a verified handle.
  expect(localUrl({ url: "blob:nsh://app/x", sha256: good!.sha256, bytes: 9 })).toBeNull();
  expect(localUrl("https://example.com/a.png")).toBeNull();
  expect(localUrl(JSON.parse(JSON.stringify(good)))).toBeNull();
});

test("an inert Markdown image says where it would come from", () => {
  expect(imageHost("https://user:pw@CDN.Example.com:8443/a.png?x=1")).toBe("cdn.example.com:8443");
  expect(imageHost("data:image/png;base64,AAAA")).toBe("内嵌数据");
  expect(imageHost("./a.png")).toBe("相对路径");
});

const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const userCount = (s: Store) => s.items().filter((i) => i.kind === "user").length;

test("Send during an upload keeps the chips until it is encrypted, then sends them", async () => {
  const s = await syncedStore();
  await s.select(MEDIA_THREAD_ID);
  s.removeAttachment("pa-3"); // the failed one
  const before = userCount(s);
  s.draft.set("看这几张");
  await s.sendWhenUploaded("看这几张", false);
  // Held: chips stay (pa-2 uploading resumes, pa-4 compresses and uploads), nothing sent yet.
  expect(s.waitingSend()).toEqual({
    threadId: MEDIA_THREAD_ID,
    text: "看这几张",
    rawDraft: "看这几张",
    body: "看这几张",
    quotes: [],
    replyTo: null,
    mode: "send",
    duringRun: "steer",
    expectedRun: null,
    attachmentIds: ["pa-1", "pa-2", "pa-4", "pa-5"],
  });
  expect(s.attachments().length).toBe(4);
  expect(userCount(s)).toBe(before);
  await until(() => s.waitingSend() === null && userCount(s) === before + 1);
  const sent = s.items().filter((i) => i.kind === "user").at(-1)!;
  expect(sent.kind === "user" && sent.images?.map((i) => i.id)).toEqual(["pa-1", "pa-2", "pa-4"]);
  expect(sent.kind === "user" && sent.files?.map((f) => f.id)).toEqual(["pa-5"]);
  expect(s.attachments()).toEqual([]);
  expect(s.draft()).toBe("");
});

test("an upload failing just after Send keeps the draft and the chip, with retry and remove", async () => {
  const s = createStore(new FakeDataSource({ connectDelayMs: 0 }));
  await s.load();
  await s.select(MEDIA_THREAD_ID);
  for (const a of s.attachments()) s.removeAttachment(a.id);
  await s.addAttachments([{ id: "late", name: "will-fail.png", bytes: 1_000, kind: "image", status: "uploading", progress: 0 }]);
  const before = userCount(s);
  s.draft.set("看图");
  await s.sendWhenUploaded("看图", false); // pressed while the upload runs; it fails at 60 %
  await until(() => s.attachments()[0]?.status === "failed");
  expect(s.waitingSend()).toBeNull();
  expect(s.attachments().map((a) => [a.id, a.status, a.error])).toEqual([["late", "failed", "网络中断"]]);
  expect(userCount(s)).toBe(before); // nothing went out
  expect(s.draft()).toBe("看图");
  expect(s.canSend()).toBe(false);
  s.removeAttachment("late");
  expect(s.canSend()).toBe(true);
});

// Second review of #115: a held message goes exactly where Send aimed it, with its attachments.

const encrypted = (id: string, kind: "image" | "file" = "image"): PendingAttachment => ({ id, name: `${id}.${kind === "image" ? "png" : "log"}`, bytes: 1_000, kind, status: "encrypted" });
const uploading = (id: string): PendingAttachment => ({ id, name: `${id}.png`, bytes: 1_000, kind: "image", status: "uploading", progress: 0 });
const subtaskOf = (s: Store, id: string) => s.items().find((i) => i.kind === "subtask" && i.id === id) as Extract<ReturnType<Store["items"]>[number], { kind: "subtask" }>;
const target = { subtaskId: "sync-st1", label: "回复子任务 · dev-vm · Codex", runtime: "Codex" };

const fresh = async (thread: string, tokensPerSecond = 100) => {
  const s = createStore(new FakeDataSource({ connectDelayMs: 0, tokensPerSecond }));
  await s.load();
  await s.select(thread);
  for (const a of s.attachments()) s.removeAttachment(a.id);
  return s;
};

test("a failed login probe while uploading preserves the message and attachment for explicit retry", async () => {
  const s = await fresh("t-sync");
  await s.addAttachments([uploading("shot")]);
  const before = userCount(s);
  s.draft.set("检查附件");
  await s.sendWhenUploaded("检查附件", false);
  expect(s.waitingSend()?.text).toBe("检查附件");
  s.machines.update(list => list.map(m => m.id === "dev-vm" ? { ...m, runtimes: [
    { id: "codex", login: "unknown", loginProbeFailed: true, limits: [], accountCount: null, version: null },
  ] } : m));
  expect(s.canSend()).toBe(false);
  await until(() => s.waitingSend() === null);
  expect(userCount(s)).toBe(before);
  expect(s.draft()).toBe("检查附件");
  expect(s.attachments().map(a => [a.id, a.status])).toEqual([["shot", "encrypted"]]);
  expect(s.heldNotice()).toContain("登录状态暂时无法确认");
});

test("changing the reply target after Send does not redirect the held message", async () => {
  const s = await fresh("t-sync");
  await s.addAttachments([uploading("img")]);
  const before = userCount(s);
  s.draft.set("给主线程");
  await s.sendWhenUploaded("给主线程", false); // to the main thread
  s.replyTarget.set(target); // then the user picks a subtask while the image uploads
  await until(() => s.waitingSend() === null);
  expect(s.heldNotice()).toBe("发送后改了回复对象，消息没有发送，请重新发送");
  expect(subtaskOf(s, "sync-st1").replies ?? []).toEqual([]);
  expect(userCount(s)).toBe(before);
  expect(s.draft()).toBe("给主线程");
  expect(s.attachments().map((a) => [a.id, a.status])).toEqual([["img", "encrypted"]]);
});

test("a held reply goes to the subtask captured at Send, with its attachments", async () => {
  const s = await fresh("t-sync");
  await s.addAttachments([uploading("shot")]);
  s.replyTarget.set(target);
  s.draft.set("看这张");
  await s.sendWhenUploaded("看这张", false);
  expect(s.waitingSend()?.mode).toBe("reply");
  await until(() => s.waitingSend() === null);
  await until(() => (subtaskOf(s, "sync-st1").replies ?? []).length === 1);
  expect(subtaskOf(s, "sync-st1").replies).toMatchObject([{ text: "看这张" }]);
  expect(subtaskOf(s, "sync-st1").replyAttachments).toEqual(["shot"]);
  expect(s.attachments()).toEqual([]);
  expect(s.replyTarget()).toBeNull();
});

test("attachments go with a steer and with a queued message", async () => {
  const s = await fresh("t-sync", 40);
  await s.submit("先跑测试");
  expect(s.generating()).toBe(true);
  // Enter while generating: a steer, carrying the image.
  await s.addAttachments([encrypted("steer-img")]);
  await s.submit("顺便看下这张");
  await until(() => s.items().some((i) => i.kind === "user" && i.md === "顺便看下这张"));
  const steered = s.items().find((i) => i.kind === "user" && i.md === "顺便看下这张")!;
  expect(steered.kind === "user" && steered.steer && steered.images?.map((i) => i.id)).toEqual(["steer-img"]);
  // ⌘Enter while generating: queued with the log, sent with it after the turn.
  await s.addAttachments([encrypted("queued-log", "file")]);
  await s.queueOrSend("跑完再看日志");
  expect(s.queued().map((q) => q.attachments?.map((a) => a.id))).toEqual([["queued-log"]]);
  expect(s.attachments()).toEqual([]);
  await until(() => s.items().some((i) => i.kind === "user" && i.md === "跑完再看日志"), 15_000);
  const sent = s.items().find((i) => i.kind === "user" && i.md === "跑完再看日志")!;
  expect(sent.kind === "user" && sent.files?.map((f) => f.id)).toEqual(["queued-log"]);
});

test("a held steer whose run ended is not sent into another run", async () => {
  const s = await fresh("t-sync", 40);
  await s.submit("先跑测试");
  await s.addAttachments([uploading("late")]);
  s.draft.set("插一句");
  await s.sendWhenUploaded("插一句", false);
  expect(s.waitingSend()?.mode).toBe("steer");
  await s.interrupt(); // the run ends while the image uploads
  await until(() => s.waitingSend() === null);
  expect(s.heldNotice()).toBe("要插话的那一轮已经结束，消息没有发送");
  expect(s.items().some((i) => i.kind === "user" && i.md === "插一句")).toBe(false);
  expect(s.draft()).toBe("插一句");
});

test("verification hashes and publishes one snapshot of the bytes", async () => {
  const bytes = new TextEncoder().encode("original");
  const hash = await sha256Hex(bytes);
  const pending = verifyAttachment(bytes, hash, "image/png");
  bytes.fill(0); // the caller reuses its buffer before verification finishes
  const handle = await pending;
  expect(handle?.sha256).toBe(hash);
  expect(handle?.bytes).toBe(8);
});

test("verified bytes are a copy: a caller's Buffer changing afterwards does not change what is published", async () => {
  // Buffer.prototype.slice aliases its memory; the published blob must not follow the caller's buffer.
  const buf = Buffer.from("png bytes");
  const expected = await sha256Hex(new Uint8Array(buf));
  const pending = verifyAttachment(buf, expected, "image/png");
  buf.fill(0); // the caller reuses its buffer while the hash is computed
  const handle = await pending;
  expect(handle?.sha256).toBe(expected);
  expect(handle?.bytes).toBe(9);
  expect(new Uint8Array(await (await fetch(handle!.url)).arrayBuffer())).toEqual(new TextEncoder().encode("png bytes"));
});

test("commandRow projects verified image attachments from command records", () => {
  const blob = "A".repeat(43);
  const fileKey = `${"B".repeat(42)}A`;
  const row = commandRow({
    item: "itm_cmd_1",
    kind: "command",
    run: "run_1",
    ts: 1,
    status: "completed",
    data: {
      command: "capture-screenshot",
      output: "[image]",
      attachments: [
        { id: "att_cmd_1", name: "screen.png", mime: "image/png", size: 68, width: 1, height: 1, blob, fileKey },
      ],
    },
  }, "capture-screenshot");
  expect(row.call?.attachments).toEqual([
    { name: "screen.png", size: "68 B", bytes: 68, width: 1, height: 1, attachmentId: "att_cmd_1", mime: "image/png" },
  ]);
});
