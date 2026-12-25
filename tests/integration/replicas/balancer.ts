import { connect, createServer, type Socket } from "node:net";

/** The address the replicas see, as BOSUN_TRUSTED_IP_HEADER. Clients that send none get one of their own. */
export const ADDRESS_HEADER = "x-test-ip";
/** A test can send one connection or request to a chosen replica. Without it the balancer takes turns. */
export const REPLICA_HEADER = "x-test-replica";

type Backend = { name: string; port: number; ready: boolean };

/**
 * An ordinary load balancer without sticky sessions: it asks each replica's readiness path, gives every HTTP request
 * and every WebSocket to the next ready replica, and leaves open connections alone when a replica stops being ready.
 * It works on bytes, so close codes and half-closed connections reach the client exactly as the replica sent them.
 */
export async function startBalancer(readyPath = "/health/ready") {
  const backends = new Map<string, Backend>();
  const open = new Map<Socket, { replica: string; websocket: boolean }>();
  /** What each replica really handled. */
  const served = new Map<string, { requests: number; sockets: number }>();
  let preferred: string | undefined;
  let turn = 0;
  let addresses = 0;

  const clients = new Set<Socket>();
  const server = createServer(client => {
    clients.add(client);
    client.on("close", () => clients.delete(client));
    let head = Buffer.alloc(0);
    client.on("error", () => {});
    const read = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      client.off("data", read);
      client.pause();
      const lines = head.subarray(0, end).toString("latin1").split("\r\n");
      const header = (name: string) => lines.find(line => line.toLowerCase().startsWith(name + ":"))?.slice(name.length + 1).trim();
      const websocket = header("upgrade")?.toLowerCase() === "websocket";
      const pinned = header(REPLICA_HEADER) ?? preferred;
      // One request per connection, so that keep-alive cannot act as a sticky session.
      if (!header(ADDRESS_HEADER)) lines.push(`${ADDRESS_HEADER}: 10.1.${Math.trunc(addresses / 250) % 250}.${addresses++ % 250 + 1}`);
      const forwarded = websocket ? lines : [...lines.filter(line => !/^(connection|keep-alive):/i.test(line)), "Connection: close"];
      forward(client, Buffer.concat([Buffer.from(forwarded.join("\r\n")), head.subarray(end)]), websocket, candidates(pinned));
    };
    client.on("data", read);
  });

  function candidates(pinned?: string): Backend[] {
    const ready = [...backends.values()].filter(backend => backend.ready);
    if (pinned) return ready.filter(backend => backend.name === pinned);
    const start = turn++ % Math.max(1, ready.length);
    return [...ready.slice(start), ...ready.slice(0, start)];
  }

  function forward(client: Socket, first: Buffer, websocket: boolean, [backend, ...others]: Backend[]) {
    if (!backend) {
      client.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nRetry-After: 1\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = connect(backend.port, "127.0.0.1");
    let connected = false;
    upstream.on("connect", () => {
      connected = true;
      open.set(client, { replica: backend.name, websocket });
      const count = served.get(backend.name) ?? { requests: 0, sockets: 0 };
      count[websocket ? "sockets" : "requests"]++;
      served.set(backend.name, count);
      upstream.write(first);
      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    });
    upstream.on("error", () => {
      // Nothing was sent yet, so another replica can take the request.
      if (!connected) forward(client, first, websocket, others);
      else client.destroy();
    });
    upstream.on("close", () => { if (connected) { open.delete(client); client.end(); } });
    client.on("close", () => { open.delete(client); upstream.destroy(); });
  }

  const check = async (backend: Backend) => {
    backend.ready = await fetch(`http://127.0.0.1:${backend.port}${readyPath}`, { signal: AbortSignal.timeout(1000), keepalive: false })
      .then(response => response.ok, () => false);
  };
  const timer = setInterval(() => { for (const backend of backends.values()) void check(backend); }, 200);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };

  return {
    port,
    http: `http://127.0.0.1:${port}`,
    ws: `ws://127.0.0.1:${port}`,
    served,
    async add(name: string, backendPort: number) {
      const backend = { name, port: backendPort, ready: false };
      await check(backend);
      backends.set(name, backend);
    },
    remove(name: string) { backends.delete(name); },
    /** Sends everything that does not choose a replica itself to one, or takes turns again. */
    prefer(name?: string) { preferred = name; },
    ready: () => [...backends.values()].filter(backend => backend.ready).map(backend => backend.name),
    sockets: (name?: string) => [...open.values()].filter(entry => entry.websocket && (!name || entry.replica === name)).length,
    async close() {
      clearInterval(timer);
      for (const client of clients) client.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
