import { dlopen } from "bun:ffi";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeJobShell(home: string): string {
  const shell = join(home, "job-shell");
  writeFileSync(shell, `#!/bin/bash
exec /bin/bash --noprofile --norc -i -- "$0.jobs"
`, { mode: 0o700 });
  writeFileSync(shell + ".jobs", `set -m
printf 'shell:%s\\n' "$$"
/bin/sh -c 'trap "" HUP TERM; printf "background:%s\\n" "$$"; exec /bin/sleep 20' &
/bin/sh -c 'trap "" HUP TERM; printf "foreground:%s\\n" "$$"; exec /bin/sleep 20'
`);
  return shell;
}

export function jobPids(output: string): [number, number, number] | undefined {
  const pids = ["shell", "background", "foreground"].map(name =>
    Number(output.match(new RegExp(`${name}:(\\d+)\\r?\\n`))?.[1]));
  if (pids.every(pid => pid > 1)) return [pids[0]!, pids[1]!, pids[2]!];
}

export function jobGroups(pids: number[]): number[] {
  const sys = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    getpgid: { args: ["i32"], returns: "i32" },
  });
  try { return pids.map(pid => sys.symbols.getpgid(pid)); }
  finally { sys.close(); }
}

export function isRunning(pid: number): boolean {
  try { return process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

export async function waitForShellExit(pid: number): Promise<void> {
  const deadline = performance.now() + 1500;
  while (isRunning(pid) && performance.now() < deadline) await Bun.sleep(20);
}
