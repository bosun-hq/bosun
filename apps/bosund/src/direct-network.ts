import { isPrivateDirectAddress } from "@bosun/protocol";
import { CString, dlopen, ptr, read, type Pointer } from "bun:ffi";
import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

export type DirectAddress = { host: string; address: string; name: string; index: number };

const CODEC = new TextDecoder();
const interfaceLibc = (process.platform === "darwin" || process.platform === "linux")
  ? dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    if_nametoindex: { args: ["ptr"], returns: "u32" },
    getifaddrs: { args: ["ptr"], returns: "i32" },
    freeifaddrs: { args: ["ptr"], returns: "void" },
  }).symbols
  : undefined;

function indexOf(name: string): number {
  return interfaceLibc?.if_nametoindex(ptr(Buffer.from(name + "\0"))) ?? 0;
}

function upInterfaces(): Map<string, number> {
  const up = new Map<string, number>();
  if (!interfaceLibc || (process.arch !== "arm64" && process.arch !== "x64")) return up;
  const result = new BigUint64Array(1);
  if (interfaceLibc.getifaddrs(ptr(result)) !== 0) return up;
  const head = read.ptr(ptr(result));
  if (!head) return up;
  try {
    // The first fields of 64-bit Darwin and Linux ifaddrs are next, name and flags.
    for (let entry = head; entry; entry = read.ptr(entry)) {
      const flags = read.u32(entry, 16);
      if ((flags & 1) !== 0) up.set(new CString(read.ptr(entry, 8) as Pointer).toString(), flags);
    }
  } finally { interfaceLibc.freeifaddrs(head as Pointer); }
  return up;
}

export function privateAddress(address: string): string | undefined {
  if (!isPrivateDirectAddress(address)) return;
  return isIP(address) === 6 ? new URL(`wss://[${address}]`).hostname.slice(1, -1) : address;
}

export function isTailscaleIpv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const [prefix, subnet] = address.split(".").map(Number);
  return prefix === 100 && subnet! >= 64 && subnet! <= 127;
}

export function addressStillAssigned(entry: DirectAddress): boolean {
  return indexOf(entry.name) === entry.index && upInterfaces().has(entry.name) && networkInterfaces()[entry.name]?.some(row =>
    !row.internal && privateAddress(row.address) === entry.address) === true;
}

export function socketAddressMatches(actual: string | undefined, expected: DirectAddress): boolean {
  const [address, scope] = (actual ?? "").split("%");
  return (!scope || scope === expected.name || scope === String(expected.index)) &&
    privateAddress(address!) === expected.address && addressStillAssigned(expected);
}

function installed(paths: readonly string[]): string | undefined { return paths.find(path => existsSync(path)); }

async function run(argv: string[]): Promise<string | undefined> {
  try {
    const process = Bun.spawn(argv, { env: {}, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 2_000 });
    const reader = process.stdout.getReader();
    const output: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.byteLength;
        if (bytes > 64 * 1024) { process.kill(); return undefined; }
        output.push(next.value);
      }
      if (await process.exited === 0) return CODEC.decode(Buffer.concat(output, bytes));
    } finally { reader.releaseLock(); }
  } catch { /* Unsupported or unavailable local evidence grants no access. */ }
}

async function tailscaleAddresses(): Promise<Set<string>> {
  const binary = installed([
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/bin/tailscale", "/usr/local/bin/tailscale",
  ]);
  if (!binary) return new Set();
  try {
    const status = JSON.parse(await run([binary, "status", "--json", "--peers=false"]) ?? "null");
    if (status?.BackendState === "Running" && status.TUN === true && Array.isArray(status.Self?.TailscaleIPs)) {
      return new Set(status.Self.TailscaleIPs.filter((ip: unknown) => typeof ip === "string" && isTailscaleIpv4(ip)));
    }
  } catch { /* Incomplete status cannot certify the address. */ }
  return new Set();
}

function kernelTunnel(name: string, flags: number): boolean {
  if (process.platform === "darwin" && /^utun[0-9]+$/.test(name)) {
    return (flags & 0x10) !== 0; // Darwin IFF_POINTOPOINT.
  }
  if (process.platform === "linux" && /^[a-zA-Z0-9_.-]{1,15}$/.test(name)) {
    try { return (Number(readFileSync(`/sys/class/net/${name}/tun_flags`, "utf8")) & 0xf) === 1; }
    catch { return false; }
  }
  return false;
}

export async function directAddresses(): Promise<DirectAddress[]> {
  const up = upInterfaces();
  const rows = Object.entries(networkInterfaces()).flatMap(([name, addresses]) => addresses?.flatMap(row => {
    const index = indexOf(name);
    const address = !row.internal && privateAddress(row.address);
    if (!index || !address || !up.has(name)) return [];
    const linkLocal = isIP(address) === 6 && /^fe[89ab][0-9a-f]:/.test(address);
    return [{ address, host: linkLocal ? `${address}%${name}` : address, name, index }];
  }) ?? []);
  const tailscale = rows.some(row => isTailscaleIpv4(row.address)) ? await tailscaleAddresses() : new Set<string>();
  const selected: DirectAddress[] = [];
  for (const row of rows) {
    if (isTailscaleIpv4(row.address) && (!tailscale.has(row.address) ||
        rows.filter(other => other.address === row.address).length !== 1 || !kernelTunnel(row.name, up.get(row.name)!))) continue;
    if (!addressStillAssigned(row)) continue;
    selected.push(row);
  }
  return selected.sort((a, b) => a.index - b.index || a.address.localeCompare(b.address)).slice(0, 4);
}

export function watchDirectAddresses(changed: () => void, unavailable: () => void): (() => void) | undefined {
  const ip = process.platform === "linux" ? installed(["/usr/sbin/ip", "/usr/bin/ip", "/sbin/ip", "/bin/ip"]) : undefined;
  const argv = process.platform === "darwin" ? ["/sbin/route", "-n", "monitor"] : ip ? [ip, "monitor", "link", "address"] : null;
  if (!argv) return undefined;
  let stopped = false;
  let watcher: ReturnType<typeof Bun.spawn>;
  try {
    const process = Bun.spawn(argv, { env: {}, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    watcher = process;
    void (async () => {
      try {
        for await (const _ of process.stdout) if (!stopped) changed();
      } catch { /* Treat a lost interface monitor like an invalid address. */ }
      finally { if (!stopped) unavailable(); }
    })();
  } catch { return undefined; }
  return () => { stopped = true; watcher.kill(); };
}
