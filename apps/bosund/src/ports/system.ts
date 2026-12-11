// Bun has no APIs for listing procfs entries, reading fd symlinks, or querying libproc.
import { readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { dlopen, ptr } from "bun:ffi";
import { runArgv } from "../exec.ts";

const MAX_PROCESSES = 4096;
const MAX_FDS = 4096;
const MAX_TCP_TABLE = 2 * 1024 * 1024;

export type Loopback = "127.0.0.1" | "::1";
export type PortLaunch = { pid: number; generation: string; start: string };
type Process = { pid: number; parent: number; group: number; start: string };
type SocketRow = { key: string; address: Loopback; port: number; peer: number };
export type Listener = SocketRow & { owner: Process; root: Process };
type Parents = Map<number, number>;

function linuxNames(path: string, limit: number): string[] {
  const names = readdirSync(path);
  if (names.length > limit) throw new Error("procfs enumeration limit");
  return names;
}

function linuxProcess(pid: number): Process | null {
  const directory = `/proc/${pid}`;
  try {
    if (statSync(directory).uid !== process.getuid!()) return null;
    const info = linuxStat(pid, directory);
    return info.state === "Z" ? null : info.process;
  } catch {
    return null;
  }
}

function linuxStat(pid: number, directory: string): { process: Process; state: string } {
  const value = readFileSync(`${directory}/stat`, "utf8");
  const end = value.lastIndexOf(")");
  const fields = value.slice(end + 2).trimEnd().split(" ");
  const [state, parent, group] = fields;
  const start = fields[19];
  if (!value.startsWith(`${pid} (`) || end < 0 || !state || !/^[A-Z]$/.test(state) ||
      !parent || !/^\d+$/.test(parent) || !group || !/^\d+$/.test(group) ||
      !start || !/^\d+$/.test(start)) throw new Error("invalid procfs stat");
  return { process: { pid, parent: Number(parent), group: Number(group), start }, state };
}

/**
 * A restricted procfs can omit other users entirely. True only for the procfs of our PID namespace with unrestricted
 * visibility, on which a missing entry means that there is no such process.
 */
export function linuxProcVisible(proc: string, self: number): boolean {
  if (readlinkSync(`${proc}/self`) !== String(self)) return false;
  const selfStatus = readFileSync(`${proc}/self/status`, "utf8");
  if (!new RegExp(`^NSpid:[ \t]+${self}[ \t]*$`, "m").test(selfStatus)) return false;
  const mounts = readFileSync(`${proc}/self/mountinfo`, "utf8").split("\n")
    .map(line => line.split(" "))
    .filter(fields => fields[4] === "/proc" || fields[4]?.startsWith("/proc/"));
  const main = mounts.filter(fields => fields[4] === "/proc");
  if (main.length !== 1) return false;
  const mount = main[0]!;
  const separator = mount.indexOf("-");
  return !(mount[3] !== "/" || separator < 6 || mount[separator + 1] !== "proc" ||
      !mount[separator + 3] ||
      mount[separator + 3]!.split(",").some(option => option.startsWith("hidepid=") && option !== "hidepid=0") ||
      mounts.some(fields => /^\/proc\/(?:\d+|self|thread-self)(?:\/|$)/.test(fields[4]!)));
}

export function linuxGroupMembers(group: number, uid: number, proc = "/proc", self = process.pid): Process[] | null {
  try {
    // Require unrestricted visibility before scanning.
    if (!linuxProcVisible(proc, self)) return null;

    const members: Process[] = [];
    for (const name of linuxNames(proc, MAX_PROCESSES)) {
      if (!/^\d+$/.test(name)) continue;
      const directory = `${proc}/${name}`;
      let snapshot: ReturnType<typeof linuxStat>;
      try {
        snapshot = linuxStat(Number(name), directory);
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if ((code === "ENOENT" || code === "ESRCH") &&
            !statSync(directory, { throwIfNoEntry: false })) continue;
        return null;
      }
      const { process: member, state } = snapshot;
      if (member.group !== group) continue;
      const status = readFileSync(`${directory}/status`, "utf8");
      const uids = /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]*$/m.exec(status);
      if (state === "Z" || members.length === 32 || !uids ||
          uids.slice(1).some(value => Number(value) !== uid)) return null;
      members.push(member);
    }
    return members;
  } catch {
    return null;
  }
}

const linuxLoopbacks = new Map<string, Loopback>([
  ["0100007F", "127.0.0.1"],
  ["00000000000000000000000001000000", "::1"],
]);
const linuxLiveTcp = new Set(["0A", "01", "04", "05", "08", "09", "0B"]);

export async function linuxTable(read = (file: string) => Bun.file(file).text()): Promise<Map<string, SocketRow>> {
  const rows = new Map<string, SocketRow>();
  for (const file of ["/proc/self/net/tcp", "/proc/self/net/tcp6"]) {
    let text: string;
    try {
      text = await read(file);
    } catch (error) {
      if (file.endsWith("/tcp6") && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (text.length > MAX_TCP_TABLE) throw new Error("TCP table limit");
    for (const line of text.split("\n").slice(1)) {
      const [, local, remote, state, , , , , , key] = line.trim().split(/\s+/);
      if (!local || !remote || !state || !key || key === "0" || !linuxLiveTcp.has(state)) continue;
      const [host, localPort] = local.split(":");
      const [remoteHost, remotePort] = remote.split(":");
      const address = linuxLoopbacks.get(host ?? "");
      if (!address || (state !== "0A" && address !== linuxLoopbacks.get(remoteHost ?? ""))) continue;
      rows.set(key, { key, address, port: parseInt(localPort!, 16), peer: state === "0A" ? 0 : parseInt(remotePort!, 16) });
    }
  }
  return rows;
}

function linuxSockets(pid: number, rows: Map<string, SocketRow>): SocketRow[] {
  try {
    const root = `/proc/${pid}`;
    if (readlinkSync(`${root}/ns/net`) !== readlinkSync("/proc/self/ns/net")) return [];
    const sockets = new Map<string, SocketRow>();
    for (const fd of linuxNames(`${root}/fd`, MAX_FDS)) {
      try {
        const key = /^socket:\[(\d+)\]$/.exec(readlinkSync(`${root}/fd/${fd}`))?.[1];
        const row = key && rows.get(key);
        if (row) sockets.set(row.key, row);
      } catch { /* the process already closed this descriptor */ }
    }
    return [...sockets.values()];
  } catch {
    return [];
  }
}

function loadDarwin() {
  const lib = dlopen("/usr/lib/libproc.dylib", {
    proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
    proc_pidfdinfo: { args: ["i32", "i32", "i32", "ptr", "i32"], returns: "i32" },
  });
  return lib.symbols;
}

let darwin: ReturnType<typeof loadDarwin> | undefined;

function darwinProcess(pid: number): Process | null {
  // macOS 64-bit struct proc_bsdinfo (sys/proc_info.h), PROC_PIDTBSDINFO.
  const bytes = new Uint8Array(136);
  const info = new DataView(bytes.buffer);
  if ((darwin ??= loadDarwin()).proc_pidinfo(pid, 3, 0n, ptr(bytes), bytes.length) !== bytes.length ||
      info.getUint32(20, true) !== process.getuid!() || info.getUint32(12, true) !== pid) return null;
  return {
    pid, parent: info.getUint32(16, true), group: info.getUint32(100, true),
    start: `${info.getBigUint64(120, true)}:${info.getBigUint64(128, true)}`,
  };
}

function darwinSocket(pid: number, fd: number): SocketRow | undefined {
  // struct socket_fdinfo, PROC_PIDFDSOCKETINFO. Read address, state and socket identity in the same kernel call.
  const bytes = new Uint8Array(792);
  const info = new DataView(bytes.buffer);
  if ((darwin ??= loadDarwin()).proc_pidfdinfo(pid, fd, 3, ptr(bytes), bytes.length) !== bytes.length ||
      info.getInt32(256, true) !== 2 /* SOCKINFO_TCP */) return;
  const state = info.getInt32(344, true);
  if (state !== 1 && (state < 4 || state > 9)) return;
  const family = info.getInt32(184, true);
  const loopback = (offset: number): Loopback | undefined => {
    if (family === 2 && info.getUint32(offset + 12) === 0x7f000001) return "127.0.0.1";
    if (family === 30 && info.getBigUint64(offset) === 0n && info.getBigUint64(offset + 8) === 1n) return "::1";
  };
  const address = loopback(312);
  if (!address || (state !== 1 && address !== loopback(296))) return;
  const handle = info.getBigUint64(160, true);
  const generation = info.getBigUint64(272, true);
  const tcp = info.getBigUint64(376, true);
  if (!handle || !tcp) return;
  return {
    key: `${handle}:${generation}:${tcp}`, address,
    port: info.getUint16(268), peer: state === 1 ? 0 : info.getUint16(264),
  };
}

const toolEnv = { PATH: "/bin:/usr/bin:/usr/sbin", LC_ALL: "C" };

async function darwinSockets(pids: number[]): Promise<Map<number, SocketRow[]>> {
  const rows = new Map<number, SocketRow[]>();
  if (!pids.length) return rows;
  const result = await runArgv(["/usr/sbin/lsof", "-nP", "-a", "-p", pids.join(","), "-iTCP", "-Fpf"], { env: toolEnv, timeoutMs: 1500 });
  if (result.exitCode !== 0 || result.stdout.length >= 256 * 1024) return rows;
  const selected = new Set(pids);
  let pid = 0;
  for (const line of result.stdout.split("\n")) {
    if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
    if (!selected.has(pid) || !/^f\d+$/.test(line)) continue;
    const row = darwinSocket(pid, Number(line.slice(1)));
    if (!row) continue;
    const sockets = rows.get(pid) ?? [];
    sockets.push(row);
    rows.set(pid, sockets);
  }
  return rows;
}

async function processes(): Promise<Parents> {
  const parents: Parents = new Map();
  if (process.platform === "linux") {
    for (const name of linuxNames("/proc", MAX_PROCESSES)) {
      if (!/^\d+$/.test(name)) continue;
      const info = await linuxProcess(Number(name));
      if (info) parents.set(info.pid, info.parent);
    }
  } else if (process.platform === "darwin") {
    const result = await runArgv(["/bin/ps", "-axo", "pid=,ppid=,uid="], { env: toolEnv, timeoutMs: 1000 });
    const lines = result.stdout.trim().split("\n");
    if (result.exitCode !== 0 || result.stdout.length >= 256 * 1024 || lines.length > MAX_PROCESSES) return parents;
    for (const line of lines) {
      const [pid, parent, uid] = line.trim().split(/\s+/).map(Number);
      if (pid && parent && uid === process.getuid!()) parents.set(pid, parent);
    }
  }
  return parents;
}

function lookup(pid: number): Process | null {
  if (process.platform === "linux") return linuxProcess(pid);
  return process.platform === "darwin" ? darwinProcess(pid) : null;
}

export function capturePortLaunch(pid: number, generation: string): PortLaunch | undefined {
  try {
    const root = lookup(pid);
    if (root?.parent === process.pid) return { pid, generation, start: root.start };
  } catch { /* unsupported process inspection leaves discovery disabled */ }
}

function owns(root: Process, owner: Process): boolean {
  let next = lookup(owner.pid);
  if (next?.start !== owner.start) return false;
  for (let depth = 0; next && depth < 64; depth++) {
    if (next.pid === root.pid) return next.start === root.start && next.parent === process.pid;
    if (next.parent <= 1 || next.parent === process.pid) return false;
    next = lookup(next.parent);
  }
  return false;
}

export async function discoverPorts(launches: Map<string, PortLaunch>): Promise<Map<string, Listener[]>> {
  const result = new Map<string, Listener[]>();
  if (!launches.size) return result;
  const parents = await processes();
  const roots = new Map([...launches].map(([thread, launch]) => [launch.pid, thread]));
  const selected = new Map<number, string>();
  for (const pid of parents.keys()) {
    let cursor = parents.get(pid);
    for (let depth = 0; cursor && cursor !== process.pid && depth < 64; depth++) {
      const thread = roots.get(cursor);
      if (thread) { selected.set(pid, thread); break; }
      cursor = parents.get(cursor);
    }
  }
  if (selected.size > 128) return result;
  const linux = process.platform === "linux" ? await linuxTable() : null;
  const mac = linux ? null : await darwinSockets([...selected.keys()]);
  for (const [pid, thread] of selected) {
    const rows = linux ? linuxSockets(pid, linux) : mac?.get(pid) ?? [];
    const listening = rows.filter(row => !row.peer && row.port);
    if (!listening.length) continue;
    const launch = launches.get(thread)!;
    const root = lookup(launch.pid);
    const owner = lookup(pid);
    if (!root || root.start !== launch.start || !owner || !owns(root, owner)) continue;
    const listeners = result.get(thread) ?? [];
    for (const row of listening) listeners.push({ ...row, owner, root });
    result.set(thread, listeners);
  }
  return result;
}

export async function verifyPort(listener: Listener, peer?: number): Promise<boolean> {
  const { owner, address, port, key, root } = listener;
  if (!owns(root, owner)) return false;
  const rows = process.platform === "linux" ? linuxSockets(owner.pid, await linuxTable())
    : (await darwinSockets([owner.pid])).get(owner.pid) ?? [];
  const selected = rows.filter(row => row.address === address && row.port === port && !row.peer);
  return selected.length === 1 && selected[0]?.key === key &&
    (peer === undefined || rows.some(row => row.address === address && row.port === port && row.peer === peer)) &&
    owns(root, owner);
}

function loadPidfd() {
  return dlopen("libc.so.6", {
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
  }).symbols;
}

let pidfd: ReturnType<typeof loadPidfd> | undefined;

/** Stop only an isolated group whose verified members can each be pinned to a process instance. */
export async function stopPortGroup(listener: Listener, authorized: () => boolean, verify = verifyPort): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const { owner, root } = listener;
  const group = owner.group;
  if (group <= 1 || group === root.group || group === root.pid || !await verify(listener)) return false;
  const sys = pidfd ??= loadPidfd();
  const pinned: { process: Process; fd: number }[] = [];
  try {
    const uid = process.getuid!();
    const members = linuxGroupMembers(group, uid);
    if (!members) return false;
    for (const member of members) {
      if (member.pid === root.pid || !owns(root, member)) return false;
      const fd = sys.pidfd_open(member.pid, 0);
      if (fd < 0) return false;
      pinned.push({ process: member, fd });
    }
    if (!pinned.some(member => member.process.pid === owner.pid && member.process.start === owner.start) ||
        !pinned.some(member => member.process.pid === group)) return false;
    if (!await verify(listener)) return false;
    const current = linuxGroupMembers(group, uid);
    if (!current || current.length !== pinned.length ||
        !current.every(member => pinned.some(({ process: pinnedMember }) =>
          member.pid === pinnedMember.pid && member.start === pinnedMember.start &&
          owns(root, member))) || !authorized()) return false;
    // Use only pidfds. A member's exit or group/PID reuse can never redirect a signal.
    let sent = true;
    for (const member of pinned) if (sys.pidfd_send_signal(member.fd, 15 /* SIGTERM */, null, 0) !== 0) sent = false;
    return sent;
  } finally {
    for (const member of pinned) sys.close(member.fd);
  }
}
