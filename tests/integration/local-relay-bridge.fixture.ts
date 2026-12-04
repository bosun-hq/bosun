import { createConnection, type Socket } from "node:net";
import type { NativeLocalRelayBridge } from "../../apps/client/src/net/dual-path-socket.ts";

/** Real Unix-socket NativeLocalRelayBridge backed by node:net for end-to-end local-mode tests. */
export function unixBridgeFor(defaultSocketPath: string): NativeLocalRelayBridge & { check(id: number): Promise<void>; closeAll(): void } {
  let nextId = 1;
  const conns = new Map<number, { sock: Socket; lines: string[]; buf: string; closed: boolean }>();
  return {
    async connectLocalRelay(path?: string | null) {
      const target = path ?? defaultSocketPath;
      const sock = createConnection({ path: target });
      await new Promise<void>((res, rej) => {
        sock.once("connect", () => res());
        sock.once("error", rej);
      });
      const id = nextId++;
      const entry = { sock, lines: [] as string[], buf: "", closed: false };
      sock.on("data", (chunk: Buffer) => {
        entry.buf += chunk.toString("utf8");
        for (;;) {
          const nl = entry.buf.indexOf("\n");
          if (nl === -1) break;
          entry.lines.push(entry.buf.slice(0, nl));
          entry.buf = entry.buf.slice(nl + 1);
        }
      });
      sock.on("close", () => { entry.closed = true; });
      sock.on("error", () => { entry.closed = true; });
      conns.set(id, entry);
      return id;
    },
    async send(id, text) {
      const c = conns.get(id);
      if (!c || c.closed) throw new Error("closed");
      await new Promise<void>((res, rej) => c.sock.write(`${text}\n`, (err) => (err ? rej(err) : res())));
    },
    async receive(id) {
      const c = conns.get(id);
      if (!c) throw new Error("closed");
      if (c.lines.length > 0) return c.lines.shift()!;
      if (c.closed) throw new Error("closed");
      return null;
    },
    async check(id) {
      if (conns.get(id)?.closed !== false) throw new Error("closed");
    },
    async close(id) {
      const c = conns.get(id);
      if (c) {
        c.closed = true;
        c.sock.destroy();
        conns.delete(id);
      }
    },
    closeAll() {
      for (const c of conns.values()) {
        c.closed = true;
        c.sock.destroy();
      }
      conns.clear();
    },
  };
}
