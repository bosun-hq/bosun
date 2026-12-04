import { dlopen, ptr, read } from "bun:ffi";

export interface TerminalAccount {
  homedir: string;
  username: string;
  shell: string;
}

const isDarwin = process.platform === "darwin";
const lookup = dlopen(isDarwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
  getpwuid_r: { args: ["u32", "ptr", "ptr", "usize", "ptr"], returns: "i32" },
}).symbols.getpwuid_r;

/** Read the OS account entry without trusting Bun's environment-backed os.userInfo(). */
export function terminalAccount(): TerminalAccount {
  const uid = process.geteuid?.();
  if (uid === undefined || (process.arch !== "arm64" && process.arch !== "x64")) {
    throw new Error("Daemon account is unavailable");
  }
  // 64-bit Darwin and glibc struct passwd layouts from <pwd.h>.
  const entry = new Uint8Array(isDarwin ? 72 : 48);
  const strings = Buffer.alloc(64 * 1024);
  const result = new BigUint64Array(1);
  const address = ptr(entry);
  const base = ptr(strings);
  if (lookup(uid, address, base, strings.length, ptr(result)) !== 0 || result[0] !== BigInt(address)) {
    throw new Error("Daemon account is unavailable");
  }
  const field = (offset: number): string => {
    const start = read.ptr(address, offset) - base;
    if (start < 0 || start >= strings.length) throw new Error("Daemon account is unavailable");
    const end = strings.indexOf(0, start);
    if (end < 0) throw new Error("Daemon account is unavailable");
    return strings.toString("utf8", start, end);
  };
  return { username: field(0), homedir: field(isDarwin ? 48 : 32), shell: field(isDarwin ? 56 : 40) };
}
