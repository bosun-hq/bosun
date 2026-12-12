// Muse Code CLI (`muse`): descriptor, CLI-reported sign-in check and optional upfront model probe.
import { museLaunchEnv } from "../adapters/muse/dialect.ts";
import { checkMuseLogin, probeMuseModels } from "../adapters/muse/login.ts";
import { native } from "../runtime-updates/sources.ts";
import type { RuntimeDescriptor } from "./registry.ts";

const CAPABILITIES = {
  localRoute: false, switchEffort: false, liveSettings: true, taskTools: false, mcpTransport: "endpoint",
  taskToolTimeout: false, subtaskTarget: false, structuredResults: false, bosunMcp: false, projectMcp: false,
  permissionModes: false, nativeHistory: false, runtimeGate: false, legacyProfileException: false,
  elicitation: "reject",
} as const;

export const MUSE = {
  id: "muse",
  name: "Muse Code",
  binary: { command: "muse", candidates: () => [] },
  update: {
    updates: [native({ launcher: ".local/bin/muse" }, false)],
    docs: "https://dev.meta.ai/docs/muse-code",
    version: {},
  },
  loginShellEnv: true,
  versionEnv: { discovery: museLaunchEnv, probe: museLaunchEnv },
  version: "parsed",
  login: checkMuseLogin,
  probe: async ctx => (await import("../inventory/runtimes-probe.ts")).probeManagedAcpRow(ctx, {
    id: "muse",
    login: checkMuseLogin,
    probeModels: probeMuseModels,
  }),
  catalog: "observed",
  profile: "muse_native_default",
  buildState: false,
  capabilities: CAPABILITIES,
  open: async ctx => (await import("./muse-open.ts")).openMuse(ctx),
} as const satisfies RuntimeDescriptor;
