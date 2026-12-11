import { isRelayLoopback } from "@bosun/protocol";
import { defaultStagingRelayUrl } from "./staging-relay-default";

const production = /(?:^|[.-])(?:prod|production)(?:[.-]|$)/i;
const staging = /(?:^|[.-])(?:staging|preview)(?:[.-]|$)/;
/** The one staging host without a staging or preview label: the default every staging build pins. */
const pinnedStagingHost = new URL(defaultStagingRelayUrl).hostname;

export function isStagingAccountOrigin(value: string | undefined): boolean {
  const url = value && URL.parse(value);
  if (!url || url.origin !== value || production.test(url.hostname)) return false;
  if (isRelayLoopback(url.hostname)) return url.protocol === "http:" || url.protocol === "https:";
  return url.protocol === "https:" && (staging.test(url.hostname) || url.hostname === pinnedStagingHost);
}

export function stagingAccountEndpoint(value: string | undefined): URL {
  const url = value && URL.parse(value);
  if (!url || (url.protocol !== "wss:" && url.protocol !== "ws:") ||
      url.pathname !== "/ws" || url.href !== value || value !== url.origin + "/ws" ||
      !isStagingAccountOrigin(url.origin.replace(/^ws/, "http"))) {
    throw new Error("Use a canonical staging wss://…/ws URL or a loopback ws://…/ws URL.");
  }
  return url;
}

/** Routes pinned by the signed Staging app and its launchd service. */
export function stagingRelayEndpoints(account = defaultStagingRelayUrl, live?: string): { account: URL; live?: string } {
  const endpoint = stagingAccountEndpoint(account);
  if (endpoint.protocol !== "wss:" || isRelayLoopback(endpoint.hostname)) {
    throw new Error("Staging requires a remote WSS account endpoint.");
  }
  if (live === undefined) return { account: endpoint };
  const relay = URL.parse(live);
  if (!relay || relay.protocol !== "wss:" || relay.origin !== live ||
      relay.hostname !== endpoint.hostname || relay.port === endpoint.port) {
    throw new Error("The staging live relay must use a distinct WSS port on the staging account host.");
  }
  return { account: endpoint, live: relay.origin };
}
