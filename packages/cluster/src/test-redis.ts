import { connect, createServer, type Socket } from "node:net";
import { connectCluster, type ClusterOptions } from "./cluster.ts";

export const testRedisUrl = Bun.env.BOSUN_TEST_REDIS_URL;

/** Sits between a process and Redis or PostgreSQL, so that a test can cut or freeze its network. */
export async function tcpProxy(url = testRedisUrl!) {
  const target = new URL(url);
  const pairs = new Set<[Socket, Socket]>();
  let mode: "open" | "cut" | "frozen" = "open";
  let roundTripMs = 0;
  const server = createServer(client => {
    if (mode !== "open") { client.destroy(); return; }
    const upstream = connect(Number(target.port || 6379), target.hostname);
    const pair: [Socket, Socket] = [client, upstream];
    pairs.add(pair);
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      const pass = (data: Buffer) => { if (mode !== "frozen") to.write(data); };
      // Set for the whole connection, so that a change cannot put data out of order.
      const delay = roundTripMs / 2;
      from.on("data", delay ? data => { setTimeout(pass, delay, data); } : pass);
      from.on("error", () => {});
      from.on("close", () => { to.destroy(); pairs.delete(pair); });
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const own = new URL(url);
  own.hostname = "127.0.0.1";
  own.port = String((server.address() as { port: number }).port);
  const drop = () => { for (const [client, upstream] of pairs) { client.destroy(); upstream.destroy(); } };
  return {
    url: own.href,
    cut() { mode = "cut"; drop(); },
    /** Connections stay open but nothing passes, as in a network partition. */
    freeze() { mode = "frozen"; },
    /** Drops the connections. New ones take this much longer for each answer. */
    distant(ms: number) { roundTripMs = ms; drop(); },
    heal() { if (mode === "frozen") drop(); mode = "open"; },
    close() { mode = "cut"; drop(); server.close(); },
  };
}

export const testPrefix = () => `bosun-test:${crypto.randomUUID()}:`;

export function testCluster(options: Partial<ClusterOptions> & { prefix: string }) {
  return connectCluster({ url: testRedisUrl!, handler: { event() {}, resync() {} }, memberTtlMs: 1200, heartbeatMs: 200, ...options });
}
