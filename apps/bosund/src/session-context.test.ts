import { expect, test } from "bun:test";
import { createDevice } from "@bosun/identity";
import type { RuntimeAdapter } from "./adapters/types.ts";
import { SqliteEventLog } from "./eventlog.ts";
import type { IdentityProvider } from "./identity.ts";
import {
  DEFAULT_PROMPT_CACHE_TTL_MS,
  evaluatePromptCache,
  redactHistoryText,
  sessionContext,
} from "./session-context.ts";
import { DaemonStore } from "./store.ts";
import { ThreadWriter } from "./writer.ts";

function setup() {
  const store = new DaemonStore(new SqliteEventLog(":memory:"));
  const machine = createDevice("machine");
  const threadKey = { id: "k1", key: crypto.getRandomValues(new Uint8Array(32)) };
  const identity = { machine, threadKey: () => threadKey } as unknown as IdentityProvider;
  const thread = "thr_ctx_test";
  const writer = new ThreadWriter(thread, store, identity, () => {});
  const adapter = {
    estimateInputTokens: (text: string) => Math.ceil(text.length / 4),
  } as unknown as RuntimeAdapter;
  return { store, writer, adapter, thread };
}

test("sessionContext delta includes redacted image and file attachment refs without leaking base64, fileKey, or host paths", () => {
  const { store, writer, adapter } = setup();
  try {
    writer.write({
      kind: "user_message", item: "itm_1", run: "run_1", ts: 100, status: "completed",
      data: { text: "Initial Codex prompt" },
    });
    writer.write({
      kind: "assistant_message", item: "itm_2", run: "run_1", ts: 101, status: "completed",
      data: { text: "Initial Codex reply" },
    });
    const codexPos = writer.position();

    const fakeBase64 = Buffer.from("PNG_BINARY_IMAGE_BYTES_SUPER_LONG_PAYLOAD_1234567890").toString("base64");
    const secretFileKey = "fk_super_secret_decryption_key_999999";

    // Claude-era turn with user image attachment (with host path in name + fileKey), image-only message, and tool result image block
    writer.write({
      kind: "user_message", item: "itm_3", run: "run_2", ts: 200, status: "completed",
      data: {
        text: `Check this error screenshot (key ${secretFileKey})`,
        attachments: [{
          id: "att_img_1",
          name: "/Users/alice/Desktop/private/IMG_2231.png",
          mime: "image/png",
          size: 120_450,
          blob: "blb_shot_2231",
          fileKey: secretFileKey,
        }, {
          id: "att_log_1",
          name: "C:\\Users\\alice\\logs\\pay-callback.log",
          mime: "text/plain",
          size: 8_192,
        }],
      },
    });
    writer.write({
      kind: "tool_call", item: "itm_4", run: "run_2", ts: 201, status: "completed",
      data: {
        name: "capture_screenshot",
        output: {
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: fakeBase64 } },
            { type: "resource", resource: { uri: "file:///home/bob/reports/trace.pdf", mimeType: "application/pdf", size: 4_096 } },
          ],
        },
      },
    });
    writer.write({
      kind: "user_message", item: "itm_5", run: "run_3", ts: 202, status: "completed",
      data: {
        text: "",
        images: [{ path: "/Users/alice/Pictures/only-image.webp", mime: "image/webp", size: 2_048, digest: "sha256_webp_001" }],
      },
    });
    writer.write({
      kind: "assistant_message", item: "itm_6", run: "run_3", ts: 203, status: "completed",
      data: { text: "Analyzed the screenshot" },
    });

    const delta = sessionContext(store, writer, adapter, codexPos)!;
    expect(delta).toBeDefined();
    // Delta excludes pre-cursor turns
    expect(delta).not.toContain("Initial Codex prompt");
    expect(delta).not.toContain("Initial Codex reply");

    // Structured redacted refs are present
    expect(delta).toContain("[attachment: IMG_2231.png, image/png, 120450B, blob=blb_shot_2231]");
    expect(delta).toContain("[attachment: pay-callback.log, text/plain, 8192B, id=att_log_1]");
    expect(delta).toContain("Tool finished: capture_screenshot");
    expect(delta).toContain("[attachment: unnamed, image/png, 52B, digest=sha256:");
    expect(delta).toContain("[attachment: trace.pdf, application/pdf, 4096B, ref=unavailable]");
    expect(delta).toContain("User: [attachment: only-image.webp, image/webp, 2048B, digest=sha256_webp_001]");
    expect(delta).toContain("Assistant: Analyzed the screenshot");

    // Zero leakage of base64 payload, fileKey, or absolute host paths!
    expect(delta).not.toContain(fakeBase64);
    expect(delta).not.toContain(secretFileKey);
    expect(delta).not.toContain("/Users/alice");
    expect(delta).not.toContain("C:\\Users\\alice");
    expect(delta).not.toContain("/home/bob");
  } finally {
    store.close();
  }
});

test("redactHistoryText strips inline base64 data URIs including optional MIME parameters into redacted attachment refs", () => {
  const b64 = Buffer.from("inline-png-bytes-payload-1234567890").toString("base64");
  const redacted = redactHistoryText(`Here is data:image/png;base64,${b64} embedded`);
  expect(redacted).toContain("[attachment: inline, image/png, 35B, digest=sha256:");
  expect(redacted).not.toContain(b64);

  const svgB64 = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><rect/></svg>").toString("base64");
  const withParams = redactHistoryText(
    `svg=data:image/svg+xml;charset=utf-8;base64,${svgB64} ` +
    `txt=data:text/plain;charset=utf-8;name=note.txt;base64,${b64} ` +
    `bin=data:application/octet-stream;name="my file.bin";base64,${b64}`,
  );
  expect(withParams).toContain("[attachment: inline, image/svg+xml,");
  expect(withParams).toContain("[attachment: inline, text/plain, 35B, digest=sha256:");
  expect(withParams).toContain("[attachment: inline, application/octet-stream, 35B, digest=sha256:");
  expect(withParams).not.toContain(svgB64);
  expect(withParams).not.toContain(b64);
});

test("evaluatePromptCache accurately classifies warm, ttl_expired, new_session, session_replaced, cursor_unverifiable, and unknown", () => {
  const base = 1_000_000;
  expect(DEFAULT_PROMPT_CACHE_TTL_MS).toBe(300_000);

  // Warm within 5-minute TTL
  expect(evaluatePromptCache("claude", { initialized: true, lastActiveAt: base }, base + 120_000)).toEqual({
    runtime: "claude",
    status: "warm",
    ttlMs: 300_000,
    lastActiveAt: base,
    idleMs: 120_000,
    remainingTtlMs: 180_000,
    reusedSession: true,
  });

  // Cold once 5-minute TTL expires
  expect(evaluatePromptCache("claude", { initialized: true, lastActiveAt: base }, base + 300_000)).toEqual({
    runtime: "claude",
    status: "cold",
    ttlMs: 300_000,
    lastActiveAt: base,
    idleMs: 300_000,
    remainingTtlMs: 0,
    reusedSession: true,
    coldReason: "ttl_expired",
  });

  // Cold on new/missing session or runtime switch without prior session
  expect(evaluatePromptCache("codex", null, base)).toMatchObject({
    status: "cold", reusedSession: false, coldReason: "new_session",
  });
  expect(evaluatePromptCache("codex", null, base, { runtimeSwitched: true })).toMatchObject({
    status: "cold", reusedSession: false, coldReason: "runtime_switched",
  });

  // Cold on session replacement
  expect(evaluatePromptCache("claude", { initialized: true, lastActiveAt: base }, base + 1_000, { replaced: true })).toMatchObject({
    status: "cold", reusedSession: false, coldReason: "session_replaced",
  });

  // Cold on unverifiable cursor even inside TTL window
  expect(evaluatePromptCache("claude", { initialized: true, lastActiveAt: base }, base + 10_000, { cursorUnverifiable: true })).toMatchObject({
    status: "cold", reusedSession: true, coldReason: "cursor_unverifiable",
  });

  // Unknown when initialized session predates lastActiveAt/lastSuccessAt
  expect(evaluatePromptCache("claude", { initialized: true }, base)).toEqual({
    runtime: "claude",
    status: "unknown",
    ttlMs: 300_000,
    lastActiveAt: null,
    idleMs: null,
    remainingTtlMs: null,
    reusedSession: true,
  });

  // Cold when initialized session has 0 turns and no lastSuccessAt (e.g. eagerly opened or freshly restarted session)
  expect(evaluatePromptCache("codex", { initialized: true, turns: 0, lastActiveAt: base }, base + 1_000)).toEqual({
    runtime: "codex",
    status: "cold",
    ttlMs: 300_000,
    lastActiveAt: base,
    idleMs: 1_000,
    remainingTtlMs: 0,
    reusedSession: false,
    coldReason: "new_session",
  });

  // Unknown on backwards clock skew (now < lastActiveAt) instead of falsely claiming warm
  expect(evaluatePromptCache("claude", { initialized: true, turns: 1, lastActiveAt: base + 10_000 }, base)).toEqual({
    runtime: "claude",
    status: "unknown",
    ttlMs: 300_000,
    lastActiveAt: base + 10_000,
    idleMs: null,
    remainingTtlMs: null,
    reusedSession: true,
  });
});
