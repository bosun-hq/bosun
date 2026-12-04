import { b64u, fromB64u } from "./b64.ts";

const isObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const DIRECT_FLOW_REQUEST = { v: 0, t: "direct_flow", version: 1 } as const;
export const DIRECT_FLOW_READY = { v: 0, t: "direct_flow_ready", version: 1 } as const;

export type DirectLanEndpoint = { origin: string; spkiSha256: string };
export type DirectLanInventory = { v: 1; enabled: boolean; endpoints: DirectLanEndpoint[] };

/** The transport supplies scope IDs separately, never as part of a sealed origin. */
export function isPrivateDirectAddress(address: string): boolean {
  if (address.includes(":")) {
    if (!/^[0-9a-f:.]+$/i.test(address)) return false;
    try {
      const host = new URL(`wss://[${address}]`).hostname;
      const prefix = Number.parseInt(host.slice(1).split(":", 1)[0]!, 16);
      return (prefix >= 0xfe80 && prefix <= 0xfebf) || (prefix >= 0xfc00 && prefix <= 0xfdff);
    } catch { return false; }
  }
  const fields = address.split(".");
  if (fields.length !== 4 || fields.some(field => !/^(0|[1-9]\d{0,2})$/.test(field) || Number(field) > 255)) return false;
  const first = Number(fields[0]);
  const second = Number(fields[1]);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) || (first === 169 && second === 254) ||
    (first === 100 && second >= 64 && second <= 127);
}

export function readDirectLanInventory(value: unknown): DirectLanInventory | undefined {
  if (!isObj(value) || Object.keys(value).length !== 3 || value.v !== 1 || typeof value.enabled !== "boolean" ||
      !Array.isArray(value.endpoints) || value.endpoints.length > 4 || (!value.enabled && value.endpoints.length)) return;
  const endpoints: DirectLanEndpoint[] = [];
  for (const endpoint of value.endpoints as unknown[]) {
    if (!isObj(endpoint) || Object.keys(endpoint).length !== 2 || typeof endpoint.origin !== "string" ||
        typeof endpoint.spkiSha256 !== "string" || endpoint.spkiSha256.length !== 43) return;
    try {
      const url = new URL(endpoint.origin);
      const address = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
      const pin = fromB64u(endpoint.spkiSha256);
      if (url.protocol !== "wss:" || url.origin !== endpoint.origin || !url.port || !isPrivateDirectAddress(address) ||
          pin.length !== 32 || b64u(pin) !== endpoint.spkiSha256 || endpoints.some(entry => entry.origin === endpoint.origin)) return;
    } catch { return; }
    endpoints.push({ origin: endpoint.origin, spkiSha256: endpoint.spkiSha256 });
  }
  return { v: 1, enabled: value.enabled, endpoints };
}
