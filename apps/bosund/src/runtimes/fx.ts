// fx CLI (`fx`): descriptor and CLI-reported sign-in check.
import { fxLaunchEnv } from "../adapters/fx/dialect.ts";
import { checkFxLogin } from "../adapters/fx/login.ts";
import { native } from "../runtime-updates/sources.ts";
import type { RuntimeDescriptor } from "./registry.ts";

const CAPABILITIES = {
  localRoute: false, switchEffort: false, liveSettings: true, taskTools: false, mcpTransport: "endpoint",
  taskToolTimeout: false, subtaskTarget: false, structuredResults: false, bosunMcp: false, projectMcp: false,
  permissionModes: false, nativeHistory: false, runtimeGate: false, legacyProfileException: false,
  elicitation: "reject",
} as const;

export const FX = {
  id: "fx",
  name: "fx",
  binary: { command: "fx", candidates: () => [] },
  update: {
    updates: [native({ launcher: ".local/bin/fx" }, false)],
    docs: "https://fx.sh/docs",
    version: {},
  },
  loginShellEnv: true,
  versionEnv: { discovery: fxLaunchEnv, probe: fxLaunchEnv },
  version: "parsed",
  login: checkFxLogin,
  probe: async ctx => (await import("../inventory/runtimes-probe.ts")).probeManagedAcpRow(ctx, {
    id: "fx",
    login: checkFxLogin,
  }),
  catalog: "observed",
  profile: "fx_native_default",
  buildState: false,
  capabilities: CAPABILITIES,
  open: async ctx => (await import("./fx-open.ts")).openFx(ctx),
} as const satisfies RuntimeDescriptor;
