import { expect, test } from "bun:test";
import { sealBlob } from "@bosun/crypto";
import { ThreadBlobTransfers } from "@bosun/crypto/blob-transfer";
import { attachmentReadError, canRetryRead } from "../../../packages/client-core/src/models/attachment-errors.ts";
import { startRelay } from "./server.ts";

// Real local API, no object storage, no account secrets, no external requests.
test("missing account storage is distinguishable from a delayed picture when reading via WS", async () => {
  const api = startRelay({ hostname: "127.0.0.1", port: 0, dbPath: ":memory:", devToken: "fixture" });
  const url = "ws://127.0.0.1:" + api.port + "/ws";
  const ws = new WebSocket(url);
  const wire: string[] = [];
  const blobs = new ThreadBlobTransfers(url, (msg) => {
    ws.send(JSON.stringify(msg));
    return true;
  }, () => true, undefined, { allowInsecureLoopback: true });
  try {
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => ws.send(JSON.stringify({v:0, t:"hello", device:"dev_qa", token:"fixture"}));
      ws.onerror = () => reject(new Error("test socket failed"));
      ws.onmessage = (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.t === "mailbox_end") resolve();
        if (msg.code) wire.push(msg.t + "/" + msg.code + (msg.id ? "/id" : "/no-id"));
        blobs.receive(msg);
      };
    });
    const { reference } = sealBlob(new Uint8Array([1, 2, 3]));
    const start = Date.now();
    const result = await blobs.download("thr_qa", reference).then(() => null, attachmentReadError);
    console.info("cold read", wire, Date.now() - start, result?.code, result?.message, "retry", canRetryRead(result));
    expect(result?.code).toBe("storage_unavailable");
    expect(canRetryRead(result)).toBe(false);
  } finally {
    blobs.disconnect();
    ws.close();
    await api.stop();
  }
}, 20000);
