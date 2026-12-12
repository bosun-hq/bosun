// OpenCode CLI (`opencode`): descriptor, install candidates, and CLI-reported sign-in check.
import { join } from "node:path";
import { checkOpencodeLogin } from "../adapters/opencode/login.ts";
import { runtimeEnv, scrubRuntimeLaunchEnv } from "../runtime-launch-env.ts";
import { cask, npm } from "../runtime-updates/sources.ts";
import type { RuntimeDescriptor } from "./registry.ts";

const CAPABILITIES = {
  localRoute: false, switchEffort: false, liveSettings: true, taskTools: false, mcpTransport: "endpoint",
  taskToolTimeout: false, subtaskTarget: false, structuredResults: false, bosunMcp: false, projectMcp: false,
  permissionModes: false, nativeHistory: false, runtimeGate: false, legacyProfileException: false,
  elicitation: "reject",
} as const;

export const OPENCODE = {
  id: "opencode",
  name: "OpenCode",
  binary: {
    command: "opencode",
    candidates: home => [join(home, ".opencode", "bin", "opencode")],
  },
  update: {
    updates: [npm("opencode-ai"), cask("opencode", "latest")],
    docs: "https://opencode.ai/docs",
    version: {},
  },
  loginShellEnv: true,
  versionEnv: {
    discovery: env => runtimeEnv(scrubRuntimeLaunchEnv(env)),
    probe: env => runtimeEnv(scrubRuntimeLaunchEnv(env)),
  },
  version: "parsed",
  login: checkOpencodeLogin,
  probe: async ctx => (await import("../inventory/runtimes-probe.ts")).probeManagedAcpRow(ctx, {
    id: "opencode",
    login: checkOpencodeLogin,
  }),
  catalog: "observed",
  profile: "opencode_native_default",
  buildState: false,
  capabilities: CAPABILITIES,
  open: async ctx => (await import("./opencode-open.ts")).openOpencode(ctx),
} as const satisfies RuntimeDescriptor;
