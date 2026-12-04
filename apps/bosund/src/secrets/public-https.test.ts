import { expect, test } from "bun:test";
import { createServer } from "node:https";
import { localhostTls } from "./localhost-tls.fixture.ts";
import { publicHttps } from "./public-https.ts";

const approved = new URL("https://api.example.test/endpoint?q=1");

test("refuses private, local, special-use and mixed DNS answers before opening a connection", async () => {
  for (const address of [
    "0.10.1.1", "10.1.2.3", "100.64.0.1", "127.20.30.40", "169.254.169.254",
    "172.31.1.1", "192.168.1.1", "198.18.0.1", "224.0.0.1", "::", "::1", "fd00::1",
    "fe80::1", "::ffff:127.0.0.1", "2002:7f00:1::1", "ff02::1", "not-an-address",
  ]) {
    let connected = false;
    const transport = publicHttps(async () => [{ address: "1.1.1.1" }, { address }], async () => {
      connected = true;
      return new Response("unexpected");
    });
    await expect(transport(approved, {})).rejects.toThrow("must resolve to public addresses");
    expect(connected).toBe(false);
  }
  await expect(publicHttps(async () => [])(approved, {})).rejects.toThrow("must resolve to public addresses");
});

test("pins public IPv4 and IPv6 answers and rechecks DNS on the next request", async () => {
  const addresses = ["1.1.1.1", "2606:4700::1111", "127.0.0.1"];
  let lookups = 0;
  const connections: string[] = [];
  const transport = publicHttps(async host => {
    expect(host).toBe(approved.hostname);
    return [{ address: addresses[lookups++]! }];
  }, async (url, init) => {
    connections.push(url.href);
    expect(new Headers(init.headers).get("host")).toBe(approved.hostname);
    expect(init.tls?.serverName).toBe(approved.hostname);
    expect(init.tls?.rejectUnauthorized).toBe(true);
    expect(init.redirect).toBe("manual");
    expect(init.proxy).toBe(false);
    return new Response("ok");
  });

  await transport(approved, {});
  await transport(approved, {});
  await expect(transport(approved, {})).rejects.toThrow("must resolve to public addresses");
  expect(lookups).toBe(3);
  expect(connections).toEqual(["https://1.1.1.1/endpoint?q=1", "https://[2606:4700::1111]/endpoint?q=1"]);
});

test("a pinned TLS connection uses the approved SNI, certificate identity and HTTP Host", async () => {
  const { key, cert, ca } = await localhostTls();
  const names: string[] = [];
  const received: { host?: string | undefined; credential?: string | undefined }[] = [];
  const server = createServer({ key, cert }, (request, response) => {
    received.push({ host: request.headers.host, credential: request.headers.authorization });
    response.end("ok");
  });
  server.on("secureConnection", socket => {
    const name: unknown = Reflect.get(socket, "servername");
    if (typeof name === "string") names.push(name);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture did not bind");
    // The production path only dereferences validated public IPs. Map that checked
    // address to the test server at the last boundary to exercise Bun TLS locally.
    const transport = publicHttps(async () => [{ address: "1.1.1.1" }], (url, init) => {
      expect(url.hostname).toBe("1.1.1.1");
      url.hostname = "127.0.0.1";
      return fetch(url, init);
    });
    const init = { tls: { ca }, headers: { Authorization: "Bearer fixture-only" } };
    const response = await transport(new URL(`https://localhost:${address.port}/endpoint`), init);
    expect(await response.text()).toBe("ok");
    expect(names).toEqual(["localhost"]);
    expect(received).toEqual([{ host: `localhost:${address.port}`, credential: "Bearer fixture-only" }]);
    await expect(transport(new URL(`https://wrong.example.test:${address.port}/endpoint`), init)).rejects.toThrow();
    expect(received).toHaveLength(1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
