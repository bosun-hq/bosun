import { waitForPair } from "@bosun/identity";
import { EnrollmentFailure } from "./adapter";

interface LocalPairPort {
  connect(): Promise<number>;
  start?(): Promise<void>;
  send(id: number, frame: string): Promise<void>;
  receive(id: number): Promise<string | null>;
  check(id: number): Promise<void>;
  close(id: number): Promise<void>;
}

export async function connectLocalPair(port: LocalPairPort, signal: AbortSignal, startIfMissing = true) {
  const unavailable = () => new EnrollmentFailure("local_unavailable");
  signal.throwIfAborted();
  const connection = (async () => {
    try { return await port.connect(); }
    catch {
      signal.throwIfAborted();
      if (!startIfMissing || !port.start) throw unavailable();
      await waitForPair(port.start().catch(() => { throw unavailable(); }), signal);
      // launchd may return before bosund has created its authenticated socket.
      const deadline = Date.now() + 10_000;
      for (;;) {
        signal.throwIfAborted();
        try { return await port.connect(); }
        catch {
          if (Date.now() >= deadline) throw unavailable();
          await waitForPair(new Promise(resolve => setTimeout(resolve, 100)), signal);
        }
      }
    }
  })();
  let id: number;
  try { id = await waitForPair(connection, signal); }
  catch (error) {
    void connection.then(handle => port.close(handle)).catch(() => {});
    throw error;
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = Promise.resolve();
  let closing: Promise<void> | undefined;

  function requireLive() { if (closing) throw unavailable(); }

  return {
    requireLive,
    flush: () => pending,
    close() {
      return closing ??= pending.catch(() => {}).then(() => port.close(id)).catch(() => {});
    },
    async check(abort: AbortSignal) {
      requireLive();
      await waitForPair(pending.then(() => port.check(id)).catch(() => { throw unavailable(); }), abort);
    },
    send(bytes: Uint8Array) {
      requireLive();
      const frame = decoder.decode(bytes);
      pending = pending.then(() => port.send(id, frame)).catch(() => { throw unavailable(); });
      void pending.catch(() => {});
    },
    async receive(abort: AbortSignal) {
      for (;;) {
        requireLive();
        await waitForPair(pending, abort);
        const text = await waitForPair(port.receive(id).catch(() => { throw unavailable(); }), abort);
        if (text !== null) return encoder.encode(text);
        await waitForPair(new Promise(resolve => setTimeout(resolve, 25)), abort);
      }
    },
  };
}
