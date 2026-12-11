import { BlockList, isIP } from "node:net"; // Bun has no native CIDR membership check.
import { checkServerIdentity } from "node:tls"; // Verify the certificate against the approved hostname, not the pinned IP.

export type BrokerFetch = (url: URL, init: BunFetchRequestInit) => Promise<Response>;
export type PublicResolver = (hostname: string, signal?: AbortSignal) => Promise<readonly { address: string }[]>;

// Special-purpose, non-public and multicast ranges. Check IPv6 separately so mapped or
// transition addresses cannot smuggle a private IPv4 destination into a public connection.
const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blocked.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) blocked.addSubnet(network, prefix, "ipv6");

const globalUnicast = new BlockList();
globalUnicast.addSubnet("2000::", 3, "ipv6");

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  return family === 6 && !address.includes("%") &&
    globalUnicast.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

/** The lookup takes no signal of its own, so the request's signal ends the wait for it. */
async function abortable<T>(work: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return work;
  void work.catch(() => {});
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Resolve once per call, then connect to the checked address without a second DNS lookup. */
export function publicHttps(
  resolve: PublicResolver = hostname => Bun.dns.lookup(hostname, { backend: "system" }),
  connect: BrokerFetch = fetch,
  refusal = "Secret broker destination must resolve to public addresses.",
): BrokerFetch {
  return async (url, init) => {
    init.signal?.throwIfAborted();
    const hostname = url.hostname;
    const addresses = await abortable(resolve(hostname, init.signal ?? undefined), init.signal);
    init.signal?.throwIfAborted();
    const first = addresses[0];
    if (!first || addresses.some(({ address }) => !isPublicAddress(address))) {
      throw new Error(refusal);
    }

    const pinnedUrl = new URL(url);
    pinnedUrl.hostname = isIP(first.address) === 6 ? `[${first.address}]` : first.address;
    const headers = new Headers(init.headers);
    headers.set("Host", url.host);
    return connect(pinnedUrl, {
      ...init,
      headers,
      redirect: "manual",
      proxy: false,
      verbose: false,
      tls: {
        ...init.tls,
        serverName: hostname,
        rejectUnauthorized: true,
        checkServerIdentity: (_address, certificate) => checkServerIdentity(hostname, certificate),
      },
    });
  };
}
