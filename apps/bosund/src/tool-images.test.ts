import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BlobReference } from "@bosun/crypto";
import { sha256 } from "@bosun/crypto";
import { b64u, type RecordBody } from "@bosun/protocol";
import { openClaudeAdapter, type QueryHandle } from "./adapters/claude/adapter.ts";
import { toolResultText } from "./adapters/claude/map.ts";
import { openCodexAdapter } from "./adapters/codex/index.ts";
import {
  detectRasterImage,
  extractToolImages,
  MAX_TOOL_IMAGE_BYTES,
  readConfinedProjectImage,
  safeImageName,
  sealToolImages,
  stripDataImageUris,
} from "./adapters/tool-images.ts";
import type { AdapterSink, DeltaFrame } from "./adapters/types.ts";

// Valid 1x1 red PNG
const PNG_1X1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

// Valid 2x1 PNG (different bytes / digest)
const PNG_2X1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function makeFakeBlobStore() {
  const blobs = new Map<string, Uint8Array>();
  const uploadAttachment = async (bytes: Uint8Array): Promise<BlobReference> => {
    const hash = b64u(sha256(bytes));
    const keyHash = b64u(sha256(new TextEncoder().encode("key:" + hash)));
    blobs.set(hash, new Uint8Array(bytes));
    return { blob: hash, fileKey: keyHash, size: bytes.length };
  };
  return { blobs, uploadAttachment };
}

describe("tool-images extraction, safety, and confinement", () => {
  test("extracts Anthropic, MCP, Codex, and inline data URL images while stripping all base64 from sanitized output", () => {
    const b64 = Buffer.from(PNG_1X1).toString("base64");
    const b64Two = Buffer.from(PNG_2X1).toString("base64");
    const payload = [
      { type: "text", text: `Screenshot ready: data:image/png;base64,${b64Two}` },
      { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } },
      { type: "output_image", name: "gen.png", b64_json: b64Two },
    ];
    const { images, sanitized } = extractToolImages(payload, "capture.png");
    expect(images.length).toBe(2);
    expect(images[0]!.mime).toBe("image/png");
    expect(images[0]!.width).toBe(2);
    expect(images[0]!.height).toBe(1);
    expect(images[1]!.width).toBe(1);
    expect(images[1]!.height).toBe(1);
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain(b64);
    expect(serialized).not.toContain(b64Two);
    expect(serialized).toContain("[image]");
  });

  test("rejects fake images whose bytes fail magic header or exceed 100MP safety cap", () => {
    expect(detectRasterImage(new TextEncoder().encode("<html>not a png</html>"))).toBeUndefined();
    // Craft a PNG header claiming 20000 x 10000 = 200,000,000 pixels (>100MP)
    const bomb = new Uint8Array(PNG_1X1);
    const view = new DataView(bomb.buffer);
    view.setUint32(16, 20_000, false);
    view.setUint32(20, 10_000, false);
    expect(detectRasterImage(bomb)).toBeUndefined();
  });

  test("readConfinedProjectImage enforces §5.6 project root, denylist, and symlink confinement", async () => {
    const root = mkdtempSync(join(tmpdir(), "bosun-tool-img-"));
    const outside = mkdtempSync(join(tmpdir(), "bosun-tool-outside-"));
    try {
      mkdirSync(join(root, "assets"), { recursive: true });
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, "assets", "chart.png"), PNG_1X1);
      writeFileSync(join(root, ".env.png"), PNG_1X1);
      writeFileSync(join(root, ".git", "leak.png"), PNG_1X1);
      writeFileSync(join(outside, "secret.png"), PNG_1X1);
      symlinkSync(join(outside, "secret.png"), join(root, "assets", "escape.png"));

      const ok = await readConfinedProjectImage(root, "assets/chart.png");
      expect(ok).toBeDefined();
      expect(ok!.name).toBe("chart.png");
      expect(ok!.mime).toBe("image/png");
      expect(ok!.width).toBe(1);

      // Denied: outside project, escaping symlink, .env*, .git
      expect(await readConfinedProjectImage(root, join(outside, "secret.png"))).toBeUndefined();
      expect(await readConfinedProjectImage(root, "../secret.png")).toBeUndefined();
      expect(await readConfinedProjectImage(root, "assets/escape.png")).toBeUndefined();
      expect(await readConfinedProjectImage(root, ".env.png")).toBeUndefined();
      expect(await readConfinedProjectImage(root, ".git/leak.png")).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("sealed fixed-version attachment remains identical after source file is modified or deleted", async () => {
    const root = mkdtempSync(join(tmpdir(), "bosun-fixed-img-"));
    try {
      const filePath = join(root, "plot.png");
      writeFileSync(filePath, PNG_1X1);
      const extracted = await readConfinedProjectImage(root, "plot.png");
      expect(extracted).toBeDefined();

      const store = makeFakeBlobStore();
      let seq = 0;
      const sealed = await sealToolImages([extracted!], store.uploadAttachment, (p) => `${p}_${++seq}`);
      expect(sealed.length).toBe(1);
      const blobId = sealed[0]!.blob!;

      // Mutate and then delete original file on disk
      writeFileSync(filePath, PNG_2X1);
      unlinkSync(filePath);

      // Fixed-version blob still returns exact original PNG_1X1 bytes!
      expect(store.blobs.get(blobId)).toEqual(PNG_1X1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("ClaudeAdapter tool-result image attachment capture", () => {
  test("seals tool_result base64 image as fixed-version attachment and never writes raw base64 into output", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bosun-claude-img-"));
    try {
      const b64 = Buffer.from(PNG_1X1).toString("base64");
      const records: RecordBody[] = [];
      const sink: AdapterSink = {
        record: (body) => records.push(body),
        frame: (_f: DeltaFrame) => {},
      };
      const store = makeFakeBlobStore();
      const queryFn = (): QueryHandle => {
        const messages: unknown[] = [
          { type: "system", subtype: "init", session_id: "sess-img-1", model: "claude-sonnet-4-5" },
          {
            type: "assistant",
            parent_tool_use_id: null,
            message: {
              id: "msg-1",
              content: [
                { type: "tool_use", id: "tu-1", name: "Read", input: { file_path: join(cwd, "shot.png") } },
              ],
            },
          },
          {
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu-1",
                  is_error: false,
                  content: [
                    { type: "text", text: "Loaded image" },
                    { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } },
                  ],
                },
              ],
            },
          },
          {
            type: "assistant",
            parent_tool_use_id: null,
            message: { id: "msg-2", content: [{ type: "text", text: "Here is the screenshot." }] },
          },
          {
            type: "result",
            uuid: "res-1",
            subtype: "success",
            is_error: false,
            num_turns: 1,
            duration_ms: 50,
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        ];
        return {
          async *[Symbol.asyncIterator]() {
            for (const m of messages) yield m as never;
          },
          interrupt: async () => {},
          close: () => {},
        };
      };

      const adapter = await openClaudeAdapter({
        thread: "thr_img_test",
        cwd,
        runtimeGen: "gen_1",
        sink,
        mode: "auto_edit",
        modeCap: "auto_edit",
        query: queryFn,
        uploadAttachment: store.uploadAttachment,
      });

      const started = await adapter.startRun({
        run: "run_1",
        trigger: "user",
        delivery: "new",
        message: { item: "itm_u1", text: "show shot.png", origin: "user", from: "dev_1" },
      });
      expect(started.ok).toBe(true);
      if (started.ok) {
        const outcome = await started.done;
        expect(outcome.status).toBe("completed");
      }

      const toolCalls = records.filter((r) => r.kind === "tool_call");
      const finalCall = toolCalls.at(-1);
      expect(finalCall).toBeDefined();
      const attachments = finalCall!.data.attachments as Array<Record<string, unknown>> | undefined;
      expect(Array.isArray(attachments)).toBe(true);
      expect(attachments!.length).toBe(1);
      expect(attachments![0]!.name).toBe("shot.png");
      expect(attachments![0]!.mime).toBe("image/png");
      expect(attachments![0]!.width).toBe(1);
      expect(attachments![0]!.height).toBe(1);
      expect(typeof attachments![0]!.blob).toBe("string");
      expect(store.blobs.get(attachments![0]!.blob as string)).toEqual(PNG_1X1);

      // Raw base64 must NEVER appear in timeline output text!
      for (const r of records) {
        expect(JSON.stringify(r.data)).not.toContain(b64);
      }
      await adapter.close();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("CodexAdapter imageView, imageGeneration, and MCP tool-result image capture", () => {
  test("seals Codex imageView (project file), imageGeneration (base64), and mcpToolCall (base64) as fixed-version attachments", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bosun-codex-img-"));
    try {
      const b64 = Buffer.from(PNG_1X1).toString("base64");
      // Add an ancillary text chunk before IEND so the fixture remains a valid PNG.
      const chunk = Buffer.alloc(2 * 1024 * 1024, "a");
      chunk.writeUInt32BE(chunk.length - 12);
      chunk.write("tEXtFixture\0", 4);
      chunk.writeUInt32BE(Bun.hash.crc32(chunk.subarray(4, -4)), chunk.length - 4);
      const largeImage = Buffer.concat([PNG_2X1.subarray(0, -12), chunk, PNG_2X1.subarray(-12)]);
      const b64Two = Buffer.from(largeImage).toString("base64");
      writeFileSync(join(cwd, "viewed.png"), PNG_1X1);
      const generatedPath = join(cwd, "generation-result.txt");
      writeFileSync(generatedPath, b64Two);

      // Tiny inline fake Codex app-server JSON-RPC script
      const serverScript = join(cwd, "fake-codex-img-server.ts");
      writeFileSync(
        serverScript,
        `
const b64 = ${JSON.stringify(b64)};
import { fstatSync } from "node:fs";
if (!fstatSync(1).isFIFO()) process.exit(1);
const b64Two = await Bun.file(${JSON.stringify(generatedPath)}).text();
const cwd = ${JSON.stringify(cwd)};
function send(msg: unknown) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  for (;;) {
    const idx = buf.indexOf("\\n");
    if (idx < 0) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.method === "initialize") {
      send({ jsonrpc: "2.0", id: req.id, result: { serverInfo: { name: "fake-codex", version: "0.172.0" }, capabilities: {} } });
    } else if (req.method === "thread/start") {
      send({ jsonrpc: "2.0", id: req.id, result: { thread: { id: "thr_codex_img" } } });
    } else if (req.method === "turn/start") {
      send({ jsonrpc: "2.0", id: req.id, result: { turn: { id: "turn_1", status: "inProgress" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr_codex_img", turn: { id: "turn_1", status: "inProgress" } } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr_codex_img", turnId: "turn_1", item: { id: "it_view", type: "imageView", status: "completed", path: cwd + "/viewed.png" } } });
      // Codex CLI 0.172.0 stdio capture. IDs, timestamps, prompt, path and PNG bytes are fixtures.
      const generated = { type: "imageGeneration", id: "it_gen", status: "in_progress", revisedPrompt: null,
        result: "", transparentBackground: null, failure: null, generationId: null, startedAtMs: 1000, completedAtMs: null };
      const address = { threadId: "thr_codex_img", turnId: "turn_1" };
      send({ method: "item/started", params: { item: generated, ...address, startedAtMs: 1000 }, emittedAtMs: 1001 });
      send({ method: "item/completed", params: {
        item: { ...generated, status: "completed", revisedPrompt: "Draw an icon", result: b64Two, transparentBackground: false,
          completedAtMs: 2000,
          savedPath: "/native/generated_images/thread/generation.png", generationId: "00000000-0000-4000-8000-000000000001" },
        ...address, contentTokenCount: null, completedAtMs: 2000,
      }, emittedAtMs: 2030 });
      send({ method: "item/started", params: {
        item: { ...generated, id: "it_missing", startedAtMs: 2100 }, ...address, startedAtMs: 2100,
      }, emittedAtMs: 2101 });
      send({ method: "item/completed", params: {
        item: { ...generated, id: "it_upload_fails", status: "completed", result: ${JSON.stringify(Buffer.from(PNG_2X1).toString("base64"))},
          savedPath: "/native/generated_images/thread/upload-fails.png", completedAtMs: 2200 },
        ...address, contentTokenCount: null, completedAtMs: 2200,
      }, emittedAtMs: 2201 });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr_codex_img", turnId: "turn_1", item: { id: "it_mcp", type: "mcpToolCall", status: "completed", server: "shots", tool: "capture", arguments: {}, result: { content: [{ type: "image", mimeType: "image/png", data: b64 }] } } } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr_codex_img", turnId: "turn_1", item: { id: "it_msg", type: "agentMessage", status: "completed", text: "Done inspecting images." } } });
      send({ method: "turn/completed", params: { threadId: "thr_codex_img", turn: {
        id: "turn_1", rootTurnId: "turn_1", items: [], itemsView: "summary", status: "completed", error: null,
        startedAt: 1, completedAt: 3, durationMs: 2000,
      } }, emittedAtMs: 3001 });
    } else if (req.id !== undefined) {
      send({ jsonrpc: "2.0", id: req.id, result: {} });
    }
  }
});
`,
      );

      const records: RecordBody[] = [];
      const sink: AdapterSink = {
        record: (body) => records.push(body),
        frame: (_f: DeltaFrame) => {},
      };
      const store = makeFakeBlobStore();
      let rejectedUpload = false;
      const adapter = await openCodexAdapter({
        thread: "thr_codex_test",
        cwd,
        runtimeGen: "gen_codex_1",
        sink,
        argv: [process.execPath, serverScript],
        uploadAttachment: async bytes => {
          if (Buffer.from(bytes).equals(PNG_2X1)) {
            rejectedUpload = true;
            throw new Error("Image storage unavailable");
          }
          return store.uploadAttachment(bytes);
        },
      });

      try {
        const started = await adapter.startRun({
          run: "run_c1",
          trigger: "user",
          delivery: "new",
          message: { item: "itm_cu1", text: "view and generate images", origin: "user", from: "dev_1" },
        });
        expect(started.ok).toBe(true);
        if (started.ok) {
          const outcome = await started.done;
          expect(outcome.status).toBe("completed");
        }

        const latestByItem = new Map<string, RecordBody>();
        for (const r of records) latestByItem.set(r.item, r);

        const viewRec = latestByItem.get("codex:it_view");
        const genRec = latestByItem.get("codex:it_gen");
        const mcpRec = latestByItem.get("codex:it_mcp");

        expect((viewRec?.data.attachments as Array<Record<string, unknown>>)?.[0]?.name).toBe("viewed.png");
        expect(records.filter(r => r.item === "codex:it_gen").map(r => r.status)).toEqual(["running", "completed", "completed"]);
        expect(genRec?.data.input).toEqual({ prompt: "Draw an icon" });
        expect(latestByItem.get("codex:it_missing")).toMatchObject({
          status: "failed", data: { name: "imageGeneration", error: "Codex did not report the image result" },
        });
        expect(latestByItem.get("codex:it_upload_fails")).toMatchObject({ status: "completed", data: { output: "[image]" } });
        expect(latestByItem.get("codex:it_upload_fails")?.data.attachments).toBeUndefined();
        expect(rejectedUpload).toBe(true);
        const generated = (genRec?.data.attachments as Array<Record<string, unknown>>)?.[0];
        expect(generated).toMatchObject({ name: "generation.png", size: largeImage.length, width: 2 });
        expect(sha256(store.blobs.get(generated!.blob as string)!)).toEqual(sha256(largeImage));
        expect((mcpRec?.data.attachments as Array<Record<string, unknown>>)?.[0]?.mime).toBe("image/png");

        // Deleting viewed.png on disk does not affect the fixed-version sealed blob!
        unlinkSync(join(cwd, "viewed.png"));
        const viewBlob = (viewRec?.data.attachments as Array<Record<string, unknown>>)[0]!.blob as string;
        expect(store.blobs.get(viewBlob)).toEqual(PNG_1X1);

        // Zero raw base64 anywhere in records!
        for (const r of records) {
          const json = JSON.stringify(r.data);
          expect(json).not.toContain(b64);
          expect(json).not.toContain(b64Two);
        }
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

function makeHugeGif(frames: number): Uint8Array {
  const header = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00];
  const frameBlock = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 0];
  const out = new Uint8Array(header.length + frames * frameBlock.length + 1);
  out.set(header, 0);
  let pos = header.length;
  for (let i = 0; i < frames; i++) {
    out.set(frameBlock, pos);
    pos += frameBlock.length;
  }
  out[pos] = 0x3b;
  return out;
}

function makeMinimalVp8l(width: number, height: number): Uint8Array {
  const b = new Uint8Array(25);
  b.set([0x52, 0x49, 0x46, 0x46, 17, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 5, 0, 0, 0], 0);
  b[20] = 0x2f;
  const bits = (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)) >>> 0;
  b[21] = bits & 0xff;
  b[22] = (bits >>> 8) & 0xff;
  b[23] = (bits >>> 16) & 0xff;
  b[24] = (bits >>> 24) & 0xff;
  return b;
}

describe("R3-H10 & R3-L1 daemon media safety and base64 stripping", () => {
  test("rejects >600-frame GIF bomb, accepts 25-byte VP8L WebP, normalizes mismatched extensions, and strips all data:image URIs", () => {
    // R3-H10: GIF frame bomb rejected
    expect(detectRasterImage(makeHugeGif(650))).toBeUndefined();
    expect(detectRasterImage(makeHugeGif(2))).toEqual({ mime: "image/gif", width: 1, height: 1 });

    // R3-L1: 25-byte lossless VP8L WebP accepted
    expect(detectRasterImage(makeMinimalVp8l(24, 10))).toEqual({ mime: "image/webp", width: 24, height: 10 });

    // R3-H10: safeImageName rewrites extensions conflicting with detected MIME
    expect(safeImageName("photo.png", "image/jpeg", 0)).toBe("photo.jpg");
    expect(safeImageName("dump.bin", "image/png", 0)).toBe("dump.png");
    expect(safeImageName("photo.JPEG", "image/jpeg", 0)).toBe("photo.JPEG");
    expect(safeImageName("capture", "image/webp", 0)).toBe("capture.webp");

    // R3-H10: stripDataImageUris & toolResultText strip SVG/HEIC/parameterized data URIs
    const svgUri = "data:image/svg+xml;charset=utf-8;base64,PHN2Zy8+";
    const heicUri = "DATA:IMAGE/heic;base64,AAAAIGZ0eXBoZWlj";
    expect(stripDataImageUris(`a ${svgUri} b ${heicUri}`)).toBe("a [image] b [image]");
    expect(toolResultText([{ type: "text", text: `img=${svgUri}` }])).toBe("img=[image]");
    const extracted = extractToolImages(`inline ${svgUri} and ${heicUri}`);
    expect(extracted.images).toHaveLength(0);
    expect(extracted.sanitized).toBe("inline [image] and [image]");
  });

  test("readConfinedProjectImage enforces O_NOFOLLOW bounded fd reads and rejects oversized files", async () => {
    const root = mkdtempSync(join(tmpdir(), "bosun-tool-bounded-"));
    try {
      // Oversized file > MAX_TOOL_IMAGE_BYTES is rejected cleanly
      const big = new Uint8Array(MAX_TOOL_IMAGE_BYTES + 16);
      big.set(PNG_1X1, 0);
      writeFileSync(join(root, "too-big.png"), big);
      expect(await readConfinedProjectImage(root, "too-big.png")).toBeUndefined();

      // Valid file inside nested subdirectory with conflicting extension gets normalized name
      mkdirSync(join(root, "sub"), { recursive: true });
      writeFileSync(join(root, "sub", "actually-png.jpg"), PNG_1X1);
      const ok = await readConfinedProjectImage(root, "sub/actually-png.jpg");
      expect(ok).toBeDefined();
      expect(ok!.mime).toBe("image/png");
      expect(ok!.name).toBe("actually-png.png");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ClaudeAdapter strips base64 in writeStream checkpoints and handleInnerAssistant, seals valid command images, and never attaches images to file_change/subagent", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bosun-claude-r3h10-"));
    try {
      const b64 = Buffer.from(PNG_1X1).toString("base64");
      const svgB64 = Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64");
      const records: RecordBody[] = [];
      const sink: AdapterSink = {
        record: (body) => records.push(body),
        frame: (_f: DeltaFrame) => {},
      };
      const store = makeFakeBlobStore();
      const queryFn = (): QueryHandle => {
        const messages: unknown[] = [
          { type: "system", subtype: "init", session_id: "sess-h10", model: "claude-sonnet-4-5" },
          // 1. Streaming checkpoint with data:image URI
          {
            type: "stream_event",
            parent_tool_use_id: null,
            event: { type: "message_start", message: { id: "msg-stream" } },
          },
          {
            type: "stream_event",
            parent_tool_use_id: null,
            event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          },
          {
            type: "stream_event",
            parent_tool_use_id: null,
            event: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: `Streamed data:image/svg+xml;charset=utf-8;base64,${svgB64} end` },
            },
          },
          // 2. Bash (command) and Agent (subagent) tool_use + tool_result with image + inner subagent assistant message with base64
          {
            type: "assistant",
            parent_tool_use_id: null,
            message: {
              id: "msg-tools",
              content: [
                { type: "tool_use", id: "tu-bash", name: "Bash", input: { command: "echo img" } },
                { type: "tool_use", id: "tu-sub", name: "Agent", input: { description: "helper", prompt: "do work" } },
              ],
            },
          },
          {
            type: "assistant",
            parent_tool_use_id: "tu-sub",
            message: {
              id: "msg-inner",
              content: [
                { type: "text", text: `Subagent img data:image/png;base64,${b64} and data:image/svg+xml;charset=utf-8;base64,${svgB64}` },
              ],
            },
          },
          {
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu-bash",
                  is_error: false,
                  content: [
                    { type: "text", text: `Bash output data:image/svg+xml;charset=utf-8;base64,${svgB64}` },
                    { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } },
                  ],
                },
                {
                  type: "tool_result",
                  tool_use_id: "tu-sub",
                  is_error: false,
                  content: [
                    { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } },
                  ],
                },
              ],
            },
          },
          {
            type: "result",
            uuid: "res-h10",
            subtype: "success",
            is_error: false,
            num_turns: 1,
            duration_ms: 20,
            usage: { input_tokens: 5, output_tokens: 5 },
          },
        ];
        return {
          async *[Symbol.asyncIterator]() {
            for (const m of messages) yield m as never;
          },
          interrupt: async () => {},
          close: () => {},
        };
      };

      const adapter = await openClaudeAdapter({
        thread: "thr_h10",
        cwd,
        runtimeGen: "gen_h10",
        sink,
        mode: "auto_edit",
        modeCap: "auto_edit",
        checkpointMs: 0,
        query: queryFn,
        uploadAttachment: store.uploadAttachment,
      });

      const started = await adapter.startRun({
        run: "run_h10",
        trigger: "user",
        delivery: "new",
        message: { item: "itm_u1", text: "test", origin: "user", from: "dev_1" },
      });
      expect(started.ok).toBe(true);
      if (started.ok) await started.done;

      // Zero raw base64 anywhere across EVERY durable record (including streaming checkpoints & subagent inner messages)!
      for (const r of records) {
        const json = JSON.stringify(r.data);
        expect(json).not.toContain(b64);
        expect(json).not.toContain(svgB64);
      }

      // Command-kind tool results seal valid raster images (and reject SVG), while unsupported kinds (subagent) MUST NOT receive attachments.
      const commands = records.filter((r) => r.kind === "command");
      const subagents = records.filter((r) => r.kind === "subagent");
      expect(commands.length).toBeGreaterThan(0);
      expect(subagents.length).toBeGreaterThan(0);
      const finalCommand = commands.at(-1)!;
      expect(Array.isArray(finalCommand.data.attachments)).toBe(true);
      expect((finalCommand.data.attachments as Array<Record<string, unknown>>).length).toBe(1);
      expect((finalCommand.data.attachments as Array<Record<string, unknown>>)[0]!.mime).toBe("image/png");
      for (const r of subagents) {
        expect(r.data.attachments).toBeUndefined();
      }

      // Inner subagent assistant_message DID seal its valid PNG attachment!
      const innerMsgs = records.filter((r) => r.kind === "assistant_message" && r.data.subagent);
      expect(innerMsgs.some((r) => Array.isArray(r.data.attachments) && r.data.attachments.length === 1)).toBe(true);

      await adapter.close();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
