// Kiro CLI (`kiro-cli`): descriptor, install candidates, CLI-reported sign-in and upfront model probe.
import { join } from "node:path";
import { kiroLaunchEnv } from "../adapters/kiro/dialect.ts";
import { checkKiroLogin, probeKiroModels } from "../adapters/kiro/login.ts";
import { bundle, native } from "../runtime-updates/sources.ts";
import type { RuntimeDescriptor } from "./registry.ts";

export const KIRO_APP_BINARY = "/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli";

const CAPABILITIES = {
  localRoute: false, switchEffort: false, liveSettings: true, taskTools: false, mcpTransport: "endpoint",
  taskToolTimeout: false, subtaskTarget: false, structuredResults: false, bosunMcp: false, projectMcp: false,
  permissionModes: false, nativeHistory: false, runtimeGate: false, legacyProfileException: false,
  elicitation: "reject",
} as const;

export const KIRO = {
  id: "kiro",
  name: "Kiro",
  binary: {
    command: "kiro-cli",
    candidates: home => [KIRO_APP_BINARY, join(home, "Applications", "Kiro CLI.app", "Contents", "MacOS", "kiro-cli")],
  },
  update: {
    updates: [native({ launcher: ".local/bin/kiro-cli" }, false), bundle(KIRO_APP_BINARY)],
    docs: "https://kiro.dev/docs/cli/installation",
    version: {},
  },
  loginShellEnv: true,
  versionEnv: { discovery: kiroLaunchEnv, probe: kiroLaunchEnv },
  version: "parsed",
  login: checkKiroLogin,
  probe: async ctx => (await import("../inventory/runtimes-probe.ts")).probeManagedAcpRow(ctx, {
    id: "kiro",
    login: checkKiroLogin,
    probeModels: probeKiroModels,
  }),
  catalog: "observed",
  profile: "kiro_native_default",
  buildState: false,
  capabilities: CAPABILITIES,
  open: async ctx => (await import("./kiro-open.ts")).openKiro(ctx),
} as const satisfies RuntimeDescriptor;
