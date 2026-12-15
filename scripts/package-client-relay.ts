// NSH 0.6.1 resolves capabilities, assets and native modules relative to its entry.
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isRelayLoopback } from "@bosun/protocol";
import { defaultStagingRelayUrl } from "../packages/identity/src/staging-relay-default";

export function productionRelayEndpoint(value = process.env.BOSUN_PRODUCTION_RELAY_URL): URL {
  const url = value && URL.parse(value);
  if (!url || url.protocol !== "wss:" || url.origin + "/ws" !== value ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(url.hostname) ||
      url.hostname === new URL(defaultStagingRelayUrl).hostname) {
    throw new Error("Set BOSUN_PRODUCTION_RELAY_URL to a canonical wss://hostname/ws release endpoint.");
  }
  return url;
}

/** Accept only a canonical HTTPS DNS origin for the host-scoped package grant. */
export function stagingBlobEndpoint(value: string): URL {
  const url = URL.parse(value);
  const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!url || url.protocol !== "https:" || url.origin !== value || url.port ||
      url.hostname.length > 253 || !dnsName.test(url.hostname) || url.hostname.endsWith(".localhost")) {
    throw new Error("--blob-origin requires a canonical HTTPS DNS origin with no port, path or credentials.");
  }
  return url;
}

const buildDirectories = new Set([".nsh", "dist", "node_modules", "screenshots", "target"]);

/** The development manifest's network hosts without the loopback entries it carries for local account services
 * (`BOSUN_CLIENT_ACCOUNT_URL=ws://127.0.0.1:…/ws`): what a packaged build that keeps the development hosts may reach. */
export function packagedNetworkHosts(hosts: readonly string[]): string[] {
  return hosts.filter(host => !isRelayLoopback(host.replace(/:\d+$/, "").toLowerCase()));
}

/** Give NSH a private copy of the client with its manifest's network hosts replaced (and, given `endpoint`, the
 * entry fixed to it) for this invocation. */
async function withScopedClient<T>(
  client: string,
  scope: { hosts: (hosts: readonly string[]) => string[]; endpoint?: URL },
  build: (directory: string) => T | Promise<T>,
): Promise<T> {
  // A sibling of apps/client preserves workspace import resolution. The directory
  // starts with mode 0700 and is ignored by Git while NSH builds inside it.
  const directory = mkdtempSync(join(dirname(client), ".bosun-release-client-"));
  try {
    cpSync(client, directory, { recursive: true, filter: path => !buildDirectories.has(basename(path)) });
    const manifestPath = join(directory, "nsh.json");
    const manifest = await Bun.file(manifestPath).json();
    manifest.capabilities.network = { hosts: scope.hosts(manifest.capabilities.network?.hosts ?? []) };
    await Bun.write(manifestPath, JSON.stringify(manifest));
    if (scope.endpoint) {
      await Bun.write(join(directory, "App.tsx"),
        `import { mountClient } from "./ClientApp";\nmountClient(${JSON.stringify(scope.endpoint.href)});\n`);
    }
    return await build(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Give NSH a private copy of the entry and manifest for this invocation: the release relay is the only host. */
export function withProductionClient<T>(
  client: string,
  endpoint: URL,
  build: (directory: string) => T | Promise<T>,
): Promise<T> {
  return withScopedClient(client, { hosts: () => [endpoint.hostname], endpoint }, build);
}

/** Give NSH a private copy of the development client for a staging package built from it (the Linux staging package):
 * the development entry and hosts, without the loopback hosts only local development uses. */
export function withStagingClient<T>(client: string, build: (directory: string) => T | Promise<T>): Promise<T> {
  return withScopedClient(client, { hosts: packagedNetworkHosts }, build);
}

if (import.meta.main) {
  const [operation, client, ...args] = process.argv.slice(2);
  if (operation === "check" && client === undefined) {
    productionRelayEndpoint();
  } else if (operation === "nsh" && client && (args[0] === "build" || args[0] === "package")) {
    await withProductionClient(resolve(client), productionRelayEndpoint(), async cwd => {
      const result = Bun.spawn(["nsh", ...args], { cwd, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
      const exit = await result.exited;
      if (exit !== 0) throw new Error(`nsh ${args[0]} failed (exit ${exit}).`);
    });
  } else {
    throw new Error("Usage: bun scripts/package-client-relay.ts check | nsh <client-directory> <build|package> [options]");
  }
}
