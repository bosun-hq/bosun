import { dlopen, ptr } from "bun:ffi";
import { readdirSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { isAbsolute } from "node:path";

export const TERMINAL_SESSION_ARG = "__terminal-session";
export const TERMINAL_SESSION_ENV = "BOSUN_INTERNAL_TERMINAL_ENV";
export const TERMINAL_SESSION_CWD = "BOSUN_INTERNAL_TERMINAL_CWD";

export type SessionEvent =
  | { kind: "ready" }
  | { kind: "closing" }
  | { kind: "exit"; code: number | null; signal: string | null };

const darwin = process.platform === "darwin";
const libc = darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
type Signal = "SIGHUP" | "SIGTERM" | "SIGKILL";
const signals: Signal[] = ["SIGHUP", "SIGTERM", "SIGKILL"];

function linuxSession() {
  const sys = dlopen(libc, {
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
    prctl: { args: ["i32", "usize", "usize", "usize", "usize"], returns: "i32" },
    waitid: { args: ["i32", "u32", "ptr", "i32"], returns: "i32" },
  }).symbols;
  // The session keeper adopts orphaned jobs and can reap them after signaling.
  if (sys.prctl(36 /* PR_SET_CHILD_SUBREAPER */, 1, 0, 0, 0) !== 0) throw new Error("Terminal subreaper unavailable");
  const self = sys.pidfd_open(process.pid, 0);
  if (self < 0) throw new Error("Terminal pidfds unavailable");
  try {
    if (sys.pidfd_send_signal(self, 0, null, 0) !== 0) throw new Error("Terminal pidfds unavailable");
  } finally {
    sys.close(self);
  }
  function pids(): number[] {
    return readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number);
  }
  pids();
  const status = new Uint8Array(128); // Linux siginfo_t.
  return {
    pids,
    visit(pid: number, shell: number, signal: Signal, sent: Set<string>): void {
      const fd = sys.pidfd_open(pid, 0);
      if (fd < 0) return; // Retry while a session member cannot be pinned.
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const [state, , , session] = fields;
        // fdinfo reports -1 after its original process is reaped. A reused
        // numeric /proc path cannot authenticate the pidfd for a different task.
        const info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
        if (Number(session) !== process.pid || !info.split("\n").includes(`Pid:\t${pid}`)) return;
        if (state === "Z" || state === "X") {
          // Bun waits for the login shell. Only reap adopted jobs here.
          if (pid !== shell) sys.waitid(3 /* P_PIDFD */, fd, ptr(status), 5 /* WEXITED | WNOHANG */);
        } else {
          const key = `${pid}:${fields[19]}`; // /proc/PID/stat field 22, starttime.
          if (!sent.has(key) && sys.pidfd_send_signal(fd, constants.signals[signal], null, 0) === 0) sent.add(key);
        }
      } finally {
        sys.close(fd);
      }
    },
  };
}

// macOS reparents orphaned jobs to launchd, which reaps them. Only the
// immediate shell can be waited on here.
function macSession(getsid: (pid: number) => number) {
  const sys = dlopen("/usr/lib/libproc.dylib", {
    proc_listpids: { args: ["u32", "u32", "ptr", "i32"], returns: "i32" },
    proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
    proc_signal_with_audittoken: { args: ["ptr", "i32"], returns: "i32" },
  }).symbols;
  // XNU struct proc_uniqidentifierinfo and audit_token_t. PID version is
  // checked by the kernel when delivering the signal, including across exec.
  const identity = new Uint32Array(14);
  const token = new Uint32Array(8);
  const version = (pid: number) =>
    sys.proc_pidinfo(pid, 17 /* PROC_PIDUNIQIDENTIFIERINFO */, 0n, ptr(identity), identity.byteLength) === identity.byteLength
      ? identity[8] : undefined;
  const ownVersion = version(process.pid);
  token[5] = process.pid;
  token[7] = ownVersion ?? 0;
  if (ownVersion === undefined || sys.proc_signal_with_audittoken(ptr(token), constants.signals.SIGCONT) !== 0) {
    throw new Error("Terminal audit-token signaling unavailable");
  }
  function pids(): Int32Array {
    const count = sys.proc_listpids(1 /* PROC_ALL_PIDS */, 0, null, 0);
    if (count <= 0) throw new Error("Terminal session enumeration unavailable");
    const pids = new Int32Array(count / 4 + 64);
    const size = sys.proc_listpids(1, 0, ptr(pids), pids.byteLength);
    if (size <= 0 || size >= pids.byteLength) throw new Error("Incomplete terminal session enumeration");
    return pids.subarray(0, size / 4);
  }
  pids();
  return {
    pids,
    visit(pid: number, _shell: number, signal: Signal, sent: Set<string>): void {
      const before = version(pid);
      if (before === undefined || getsid(pid) !== process.pid || version(pid) !== before) return;
      const key = `${pid}:${before}`;
      token[5] = pid;
      token[7] = before;
      if (!sent.has(key) && sys.proc_signal_with_audittoken(ptr(token), constants.signals[signal]) === 0) sent.add(key);
    },
  };
}

/** Keep the kernel session ID allocated until the shell and its job groups are gone. */
export async function runTerminalSession(argv: string[]): Promise<number> {
  if (!process.send || !process.connected || !argv.length) return 1;
  const { getsid } = dlopen(libc, { getsid: { args: ["i32"], returns: "i32" } }).symbols;
  if (getsid(0) !== process.pid) return 1;
  const shellEnv = JSON.parse(process.env[TERMINAL_SESSION_ENV] ?? "null") as Record<string, string> | null;
  if (!shellEnv) return 1;
  // The keeper owns Bun's IPC and enters an explicit cwd on this side of
  // spawn. The shell inherits the directory and only its original environment.
  const cwd = process.env[TERMINAL_SESSION_CWD];
  if (cwd !== undefined) {
    if (!isAbsolute(cwd)) return 1;
    try { process.chdir(cwd); }
    catch { return 1; }
  }
  const session = darwin ? macSession(getsid) : linuxSession();
  const close = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  process.once("message", close.resolve);
  process.once("disconnect", () => {
    close.resolve();
    disconnected.resolve();
  });
  process.on("SIGHUP", close.resolve);
  process.on("SIGTERM", close.resolve);
  // The initial foreground group can include the keeper until the login
  // shell enables job control. Line discipline signals must reach the shell
  // without killing or stopping the keeper.
  for (const signal of ["SIGINT", "SIGQUIT", "SIGTSTP", "SIGTTIN", "SIGTTOU"] as const) {
    process.on(signal, () => {});
  }

  // Forward only the supervisor's explicit environment. The shell inherits
  // the keeper's working directory without resolving the path again.
  if (!process.connected) return 0;
  const shell = Bun.spawn(argv, { env: shellEnv, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  try {
    if (process.connected) process.send({ kind: "ready" } satisfies SessionEvent);
    else close.resolve();
  } catch {
    close.resolve();
  }
  await Promise.race([shell.exited, close.promise]);

  // Cleanup belongs to the session, even after Bun has reaped the shell.
  // Jobs that deliberately create a different POSIX session can outlive this
  // one. Retry failures while keeping this session and the supervisor's lock.
  let empty = false;
  const start = performance.now();
  const sent = new Set<string>();
  let stage = -1;
  let notified = false;
  while (true) {
    const nextStage = Math.min(2, Math.floor((performance.now() - start) / 2000));
    if (stage !== nextStage) {
      stage = nextStage;
      sent.clear();
    }
    try {
      const signal = signals[stage]!;
      let occupied = false;
      for (const pid of session.pids()) {
        if (pid <= 1 || pid === process.pid || getsid(pid) !== process.pid) continue;
        occupied = true;
        session.visit(pid, shell.pid, signal, sent);
      }
      if (!notified) {
        notified = true;
        if (process.connected) process.send({ kind: "closing" } satisfies SessionEvent);
      }
      if (empty && !occupied) break;
      empty = !occupied;
    } catch {
      empty = false;
    }
    await Bun.sleep(50);
  }

  await shell.exited;
  if (process.connected) {
    const signal = shell.signalCode;
    const event: SessionEvent = {
      kind: "exit",
      code: shell.exitCode,
      signal: typeof signal === "number"
        ? Object.entries(constants.signals).find(([, number]) => number === signal)?.[0] ?? null
        : signal,
    };
    // Let the parent acknowledge the exit by disconnecting before this
    // process exits. Bun can otherwise drop the final IPC message.
    try {
      process.send(event);
      await disconnected.promise;
    } catch { /* The supervisor has gone. */ }
  }
  return 0;
}

if (import.meta.main) process.exit(await runTerminalSession(process.argv.slice(2)));
