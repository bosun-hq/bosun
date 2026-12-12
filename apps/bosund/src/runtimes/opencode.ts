// OpenCode CLI (`opencode`): descriptor, install candidates, CLI-reported sign-in check and upfront model probe.
import { opencodeUsageReadings } from "../adapters/opencode/usage.ts";
import { join } from "node:path";
import { checkOpencodeLogin } from "../adapters/opencode/login.ts";
import { opencodeLaunchEnv } from "../adapters/opencode/server.ts";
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
    discovery: opencodeLaunchEnv,
    probe: opencodeLaunchEnv,
  },
  version: "parsed",
  login: checkOpencodeLogin,
  probe: async ctx => (await import("../inventory/runtimes-probe.ts")).probeOpencodeRow(ctx),
  catalog: "observed",
  usageCommand: { args: ["stats", "--days", "0", "--json"], parse: opencodeUsageReadings },
  profile: "opencode_native_default",
  buildState: false,
  capabilities: CAPABILITIES,
  open: async ctx => (await import("./opencode-open.ts")).openOpencode(ctx),
} as const satisfies RuntimeDescriptor;
