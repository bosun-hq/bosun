// Every verified record of one thread's chain, for carried context (§8.8): read from this machine's own log when it is
// the writer, else from the relay with the key the parent minted. Anything that does not verify fails the whole read.
import { Keyring, openThreadRecord } from "@bosun/identity";
import { b64u, fromB64u, ThreadCursor } from "@bosun/protocol";
import type { IdentityProvider } from "../identity.ts";
import type { RelaySettings } from "../relay-client.ts";
import type { DaemonStore } from "../store.ts";
import type { CarryRead, CarryRecord } from "../subtasks/carry.ts";
import { MAX_REMOTE_BYTES, RemoteRecall } from "./remote.ts";

const MAX_LOCAL_RECORDS = 100_000;
const PAGE = 500;

export interface ChainSource { childThread: string; writer: string; key: string; secret: string }

function localChain(store: DaemonStore, identity: IdentityProvider, thread: string): CarryRecord[] {
  const head = store.log.head(thread);
  if (!head || store.deletionFenced(thread)) throw new Error("thread unavailable");
  const context = identity.threadMetaContext(thread);
  const cursor = new ThreadCursor(0);
  const records: CarryRecord[] = [];
  let bytes = 0;
  for (let epoch = 0; epoch <= head.epoch; epoch++) {
    for (let after = 0; ;) {
      const page = store.envelopesAfter(thread, epoch, after, PAGE);
      for (const { envelope } of page) {
        if (records.length >= MAX_LOCAL_RECORDS || (bytes += envelope.ct.length) > MAX_REMOTE_BYTES) {
          throw new Error("history budget exceeded");
        }
        const opened = openThreadRecord(envelope, context);
        const action = cursor.classify(envelope).action;
        if (action === "apply") cursor.applied(envelope.seq, opened.hash);
        else if (action !== "enter_epoch" || !cursor.enterEpoch(opened).entered) throw new Error("history gap");
        records.push({ epoch: envelope.epoch, seq: envelope.seq, hash: b64u(opened.hash),
          ...(opened.supported && { body: opened.body }) });
        after = envelope.seq;
      }
      if (page.length < PAGE) break;
    }
  }
  if (cursor.epoch !== head.epoch || cursor.lastAppliedSeq !== head.seq) throw new Error("history head mismatch");
  return records;
}

export async function readThreadChain(source: ChainSource, deps: {
  store: DaemonStore; identity: IdentityProvider; relay?: RelaySettings; signal: AbortSignal;
}): Promise<CarryRead> {
  const { store, identity, relay } = deps;
  try {
    if (source.writer === identity.machine.device) return { records: localChain(store, identity, source.childThread) };
    if (!relay || store.deletionFenced(source.childThread)) return { failed: true };
    const keyring = new Keyring(source.childThread);
    keyring.add({ scope: source.childThread, key: source.key, secret: fromB64u(source.secret), fromEpoch: 0 });
    // Bound to the paused attempt's machine by the parent's own row, never by what the relay says.
    keyring.writer = source.writer;
    const records: CarryRecord[] = [];
    const connection = await RemoteRecall.connect(relay, identity, deps.signal);
    try {
      if (!await connection.history(keyring, () => {}, record => records.push(record))) return { failed: true };
    } finally {
      connection.close();
      for (const held of keyring.list()) held.secret.fill(0);
    }
    return { records };
  } catch {
    return { failed: true };
  }
}

/** Whether the account service still holds the thread: asked before every enqueue of a preview reply. */
export async function threadLive(thread: string, writer: string, deps: {
  identity: IdentityProvider; relay?: RelaySettings; signal: AbortSignal;
}): Promise<boolean> {
  if (!deps.relay) return false;
  try {
    const connection = await RemoteRecall.connect(deps.relay, deps.identity, deps.signal);
    try { await connection.assertLive(thread, writer); return true; }
    finally { connection.close(); }
  } catch {
    return false;
  }
}
