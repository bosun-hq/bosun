// Pi coding agent CLI (`pi`): descriptor and CLI-reported sign-in/model probe.
import { checkPiLogin } from "../adapters/pi/login.ts";
import { piLaunchEnv } from "../adapters/pi/rpc.ts";
import { npm } from "../runtime-updates/sources.ts";
import type { RuntimeDescriptor } from "./registry.ts";

const CAPABILITIES = {
  localRoute: false, switchEffort: false, liveSettings: true, taskTools: false, mcpTransport: "endpoint",
  taskToolTimeout: false, subtaskTarget: false, structuredResults: false, bosunMcp: false, projectMcp: false,
  permissionModes: false, nativeHistory: false, runtimeGate: false, legacyProfileException: false,
  elicitation: "reject",
} as const;

export const PI = {
  id: "pi",
  name: "Pi",
  binary: { command: "pi", candidates: () => [] },
  update: {
    updates: [npm("@mariozechner/pi-coding-agent")],
    docs: "https://github.com/badlogic/pi-mono",
    version: {},
  },
  loginShellEnv: true,
  versionEnv: { discovery: piLaunchEnv, probe: piLaunchEnv },
  version: "parsed",
  login: checkPiLogin,
  probe: async ctx => (await import("../inventory/runtimes-probe.ts")).probePiRow(ctx),
  catalog: "observed",
  profile: "pi_native_default",
  buildState: false,
  capabilities: CAPABILITIES,
  open: async ctx => (await import("./pi-open.ts")).openPi(ctx),
} as const satisfies RuntimeDescriptor;
