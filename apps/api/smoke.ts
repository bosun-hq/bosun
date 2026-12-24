// Loopback smoke test: bun apps/api/smoke.ts <ws-url> (development token file).
import { buildRecord, genesisHash, isRelayLoopback, openRecord } from "@bosun/protocol";
import { ed25519PublicKey } from "@bosun/crypto";
import { readSecretSetting } from "./src/config-env.ts";
const url = URL.parse(Bun.argv[2] ?? "");
if (!url || url.protocol !== "ws:" || !isRelayLoopback(url.hostname) || url.username || url.password) throw new Error("Expected a loopback WebSocket URL");
const token = await readSecretSetting("BOSUN_API_DEV_TOKEN_FILE", "BOSUN_ACCOUNT_DEV_TOKEN_FILE");
if (!token) throw new Error("BOSUN_API_DEV_TOKEN_FILE (or BOSUN_ACCOUNT_DEV_TOKEN_FILE) is required");
const writer = { deviceId: "dev_smoke_writer", signingSeed: crypto.getRandomValues(new Uint8Array(32)) };
const threadKey = { id: "k1", key: crypto.getRandomValues(new Uint8Array(32)) };
const thread = `thr_smoke_${Date.now()}`;
function client(device: string) {
  const ws = new WebSocket(url!.href); const inbox: any[] = []; const waiters: any[] = [];
  ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); const i = waiters.findIndex((w) => w.p(m)); if (i >= 0) waiters.splice(i, 1)[0].r(m); else inbox.push(m); };
  const next = (p: (m: any) => boolean) => { const i = inbox.findIndex(p); if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]); return new Promise<any>((r, j) => { waiters.push({ p, r }); setTimeout(() => j(new Error("timeout")), 8000); }); };
  const ready = new Promise<void>((r) => (ws.onopen = () => { ws.send(JSON.stringify({ v: 0, t: "hello", device, token })); r(); }));
  return { ws, next, ready };
}
const t0 = performance.now();
const w = client(writer.deviceId); await w.ready; await w.next((m) => m.t === "welcome");
let prev = genesisHash(); const sent: Uint8Array[] = [];
for (let seq = 1; seq <= 3; seq++) {
  const r = buildRecord({ thread, epoch: 0, seq, prev, threadKey, writer, body: { item: `i${seq}`, kind: "assistant_message", ts: Date.now(), status: "completed", data: { text: `hello ${seq}` } } });
  w.ws.send(JSON.stringify(r.envelope)); await w.next((m) => m.t === "appended" && m.seq === seq); prev = r.hash; sent.push(r.hash);
}
const reader = client("dev_smoke_reader"); await reader.ready; await reader.next((m) => m.t === "welcome");
reader.ws.send(JSON.stringify({ v: 0, t: "sub", thread, epoch: 0, after: 0 }));
const got: string[] = [];
const ctx = { thread, writer: { deviceId: writer.deviceId, publicKey: ed25519PublicKey(writer.signingSeed) }, threadKeys: () => threadKey.key };
for (let i = 0; i < 3; i++) {
  const opened = openRecord(await reader.next((m) => m.t === "rec"), ctx);
  if (!opened.supported) throw new Error(`unsupported item kind ${opened.kind}`);
  got.push(opened.body.data.text as string);
}
const live = buildRecord({ thread, epoch: 0, seq: 4, prev, threadKey, writer, body: { item: "i4", kind: "assistant_message", ts: Date.now(), status: "completed", data: { text: "live" } } });
w.ws.send(JSON.stringify(live.envelope));
const pushed = await reader.next((m) => m.t === "rec" && m.seq === 4);
console.log(JSON.stringify({ catchUp: got, livePushSeq: pushed.seq, ms: Math.round(performance.now() - t0) }));
w.ws.close(); reader.ws.close(); process.exit(0);
