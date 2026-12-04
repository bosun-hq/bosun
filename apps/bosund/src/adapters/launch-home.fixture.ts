// Run the production factory in a separate process with an isolated HOME and fixture binaries.
import { join } from "node:path";
import { withLoginShellPath } from "../login-shell-path.ts";
import { discoverRuntimes, runtimeEnv } from "../runtimes.ts";
import { runtimeAdapterFactory } from "./factory.ts";

if (import.meta.main) {
  const [shell, cwd] = process.argv.slice(2);
  const env = process.env;
  const home = env.HOME;
  if (!shell || !cwd || !home) throw new Error("Missing launch fixture paths");
  const nativeEnv = await withLoginShellPath(env, () => ({ shell, homedir: home, username: "fixture" }));
  const runtimes = ["claude", "codex"] as const;
  const factory = runtimeAdapterFactory({
    claude: { developmentPorts: true, env: nativeEnv },
    codex: { env: runtimeEnv(nativeEnv) },
    discover: () => discoverRuntimes({ env, nativeEnv, extraDirs: [], extraCandidates: {} }),
  });
  const fork = await factory.codexNativeFork?.();
  if (fork?.executable !== join(home, "login bin", "codex") ||
      fork.env?.PATH !== nativeEnv.PATH || fork.env?.CODEX_HOME !== env.CODEX_HOME) {
    throw new Error("Codex fork lookup differs from the launch environment");
  }
  const outcomes = [];
  for (const runtime of runtimes) {
    const thread = "fixture-thread-" + runtime;
    const adapter = await factory({
      thread, runtime, project: "prj_fixture", cwd, model: null,
      mode: "approval_required", nativeThread: null, createdAt: 1,
    }, {
      thread, cwd, runtimeGen: "fixture-gen",
      sink: { record: () => {}, frame: () => {} },
    });
    try {
      const result = await adapter.startRun({
        run: "fixture-run-" + runtime, trigger: "user", delivery: "new",
        message: { item: "fixture-message", text: "fixture", origin: "user", from: "fixture-device" },
      });
      if (!result.ok) throw new Error(runtime + " fixture could not start: " + result.code);
      if (runtime === "claude" && ["darwin", "linux"].includes(process.platform) && !adapter.portLaunch) {
        throw new Error("Claude fixture did not register its launch");
      }
      const { status, failure } = await result.done;
      if (adapter.portLaunch) throw new Error("Completed run retained a port launch");
      outcomes.push({ runtime, status, failure: failure?.class,
        nativeThread: adapter.nativeThreadId, state: adapter.nativeStateKey });
    } finally {
      await adapter.close();
    }
  }
  console.log(JSON.stringify(outcomes));
}
