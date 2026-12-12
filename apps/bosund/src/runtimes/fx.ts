// fx CLI (`fx`): descriptor, CLI-reported sign-in (`fx status --json`) and model probe (`fx models --json`).
import { fxLaunchEnv } from "../adapters/fx/dialect.ts";
import { checkFxLogin, probeFxModels, readFxStatus, type FxStatusInfo } from "../adapters/fx/login.ts";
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
  probe: async ctx => {
    const loginCtx = { env: ctx.env, home: (await import("../config.ts")).userHome(ctx.env), binary: ctx.binary, run: ctx.run, timeoutMs: ctx.timeoutMs };
    const status = await readFxStatus(loginCtx).catch((): FxStatusInfo => ({
      login: { state: "unknown", method: null, detail: "status check failed" },
    }));
    const probedModels = status.login.state !== "logged_out"
      ? await probeFxModels(loginCtx, status.defaultModel).catch(() => undefined)
      : undefined;
    const models = probedModels ?? ctx.options.managedAcp?.fx?.catalog.models(ctx.parsedVersion ?? null);
    return { login: status.login.state, accounts: [], ...(models && { models }) };
  },
  catalog: "observed",
  profile: "fx_native_default",
  buildState: false,
  capabilities: CAPABILITIES,
  open: async ctx => (await import("./fx-open.ts")).openFx(ctx),
} as const satisfies RuntimeDescriptor;
