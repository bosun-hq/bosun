// Whether this build's network capability (nsh.json `capabilities.network.hosts`, as the bundle was built with it) names
// an account endpoint's host. Packaging replaces the list with the one relay host it selects, so a packaged build answers
// for that host only. Pure apart from the manifest it reads: bun tests import it.
import manifest from "../../nsh.json";

const manifestHosts = ((manifest.capabilities as { network?: { hosts?: string[] } }).network?.hosts ?? [])
  .map((host) => host.toLowerCase());

const defaultPorts: Record<string, string> = { "ws:": "80", "http:": "80", "wss:": "443", "https:": "443" };

/** A host entry without a port grants the host on any port (`127.0.0.1` covers `ws://127.0.0.1:8787/ws`); an entry with one
 * grants that port only. */
export function grantsEndpoint(endpoint: URL, hosts: readonly string[] = manifestHosts): boolean {
  const name = endpoint.hostname.toLowerCase();
  const port = endpoint.port || defaultPorts[endpoint.protocol] || "";
  return hosts.some((entry) => {
    const grant = entry.toLowerCase();
    return grant === name || (port !== "" && grant === `${name}:${port}`);
  });
}
