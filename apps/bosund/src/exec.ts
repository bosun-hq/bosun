import type { Env } from "./config.ts";
import { watchSynchronousPhase } from "./event-loop-watchdog.ts";
import { spawnProject, type ProjectSubprocess } from "./project-spawn.ts";

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  deferred?: true;
}

export interface ExecOptions {
  env?: Env;
  timeoutMs?: number;
  cwd?: string;
  stdin?: Uint8Array;
  background?: { root: string; log: (line: string) => void; queue?: boolean };
}

/** Signature shared by the real runner and the fakes used in tests. */
export type Runner = (argv: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

const MAX_OUTPUT = 256 * 1024;
// Four unreaped, kernel-blocked checkouts can retain their slots while an
// unrelated checkout still makes progress in the fifth.
const MAX_BACKGROUND_CHILDREN = 5;
const BACKGROUND_QUEUE_WAIT_MS = 2_000;
const backgroundChildren = new Set<string>();
type Release = () => void;
const backgroundQueue = new Map<string, (release: Release) => void>();
let timedOutBackground = 0;
let deferredBackground = 0;

function ownBackgroundChild(root: string): Release {
  backgroundChildren.add(root);
  return () => {
    backgroundChildren.delete(root);
    const next = backgroundQueue.entries().next().value;
    if (next) {
      const [waitingRoot, admit] = next;
      backgroundQueue.delete(waitingRoot);
      admit(ownBackgroundChild(waitingRoot));
    }
  };
}

async function reserveBackgroundChild(root: string, queue?: boolean): Promise<Release | undefined> {
  if (backgroundChildren.has(root) || backgroundQueue.has(root)) return;
  if (backgroundChildren.size < MAX_BACKGROUND_CHILDREN) return ownBackgroundChild(root);
  if (!queue) return;
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      backgroundQueue.delete(root);
      resolve(undefined);
    }, BACKGROUND_QUEUE_WAIT_MS);
    backgroundQueue.set(root, release => {
      clearTimeout(timer);
      resolve(release);
    });
  });
}

export class BackgroundExecDeferred extends Error {}

function killBackgroundChild(pid: number, log: (line: string) => void): void {
  try { process.kill(-pid, "SIGKILL"); }
  catch { /* The owned process group may have already exited. */ }
  log(`project child timed out active=${backgroundChildren.size} total=${++timedOutBackground}`);
}

/**
 * Run a program by argv (never through a shell). Output is captured and capped;
 * the child is killed after `timeoutMs`.
 */
export const runArgv: Runner = async (argv, options = {}) => {
  if (argv.length === 0) throw new TypeError("argv must not be empty");
  const env = Object.fromEntries(
    Object.entries(options.env ?? process.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  let proc: ProjectSubprocess<"ignore" | Uint8Array, "pipe", "pipe">;
  const background = options.background;
  const release = background && await reserveBackgroundChild(background.root, background.queue);
  if (background && !release) {
    background.log(`project child deferred active=${backgroundChildren.size} queued=${backgroundQueue.size} total=${++deferredBackground}`);
    return { exitCode: null, stdout: "", stderr: "", timedOut: false, deferred: true };
  }
  try {
    proc = watchSynchronousPhase("child_spawn", () => spawnProject({
      cmd: [...argv],
      env,
      stdin: options.stdin ?? "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...(background && { detached: true }),
      ...(options.cwd ? { cwd: options.cwd } : {}),
    }));
  } catch (error) {
    release?.();
    return { exitCode: null, stdout: "", stderr: String(error), timedOut: false };
  }
  // A timeout changes the caller's result, not the OS ownership of the slot.
  if (release) void proc.exited.then(release, release);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let drainDeadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    void output.catch(() => {});
    return await Promise.race([
      (async (): Promise<ExecResult> => {
        try {
          await proc.launched;
        } catch (error) {
          await proc.exited.catch(() => {});
          return { exitCode: null, stdout: "", stderr: String(error), timedOut: false };
        }
        const [exitCode, [stdout, stderr]] = await Promise.all([proc.exited, output]);
        return {
          exitCode: timedOut ? null : exitCode,
          stdout: stdout.slice(0, MAX_OUTPUT),
          stderr: stderr.slice(0, MAX_OUTPUT),
          timedOut,
        };
      })(),
      new Promise<ExecResult>(resolve => {
        timer = setTimeout(() => {
          timedOut = true;
          if (background) killBackgroundChild(proc.pid, background.log);
          else {
            try { proc.kill("SIGKILL"); }
            catch { /* The child may have already exited. */ }
          }
          // Keep any output from a normally killed child. A blocked child or
          // grandchild with an open pipe cannot keep the caller waiting.
          drainDeadline = setTimeout(() => resolve({ exitCode: null, stdout: "", stderr: "", timedOut: true }), 200);
        }, options.timeoutMs ?? 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    clearTimeout(drainDeadline);
  }
};
