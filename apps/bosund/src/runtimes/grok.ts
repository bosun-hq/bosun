// Grok Build CLI (`grok`): descriptor, install candidates, CLI-reported sign-in and ACP model probe.
import { join } from "node:path";
import { grokLaunchEnv } from "../adapters/grok/dialect.ts";
import { checkGrokLogin, probeGrokModels } from "../adapters/grok/login.ts";
import { npm } from "../runtime-updates/sources.ts";
import type { RuntimeDescriptor } from "./registry.ts";

const CAPABILITIES = {
  localRoute: false, switchEffort: false, liveSettings: true, taskTools: false, mcpTransport: "endpoint",
  taskToolTimeout: false, subtaskTarget: false, structuredResults: false, bosunMcp: false, projectMcp: false,
  permissionModes: false, nativeHistory: false, runtimeGate: false, legacyProfileException: false,
  elicitation: "reject",
} as const;

export const GROK = {
  id: "grok",
  name: "Grok",
  binary: {
    command: "grok",
    candidates: home => [join(home, ".grok", "bin", "grok")],
  },
  update: {
    updates: [npm("@xai-official/grok")],
    docs: "https://docs.x.ai",
    version: {},
  },
  loginShellEnv: true,
  versionEnv: { discovery: grokLaunchEnv, probe: grokLaunchEnv },
  version: "parsed",
  login: checkGrokLogin,
  probe: async ctx => (await import("../inventory/runtimes-probe.ts")).probeManagedAcpRow(ctx, {
    id: "grok",
    login: checkGrokLogin,
    probeModels: loginCtx => probeGrokModels(loginCtx.binary, loginCtx.env, loginCtx.timeoutMs),
  }),
  catalog: "observed",
  profile: "grok_native_default",
  buildState: false,
  capabilities: CAPABILITIES,
  open: async ctx => (await import("./grok-open.ts")).openGrok(ctx),
} as const satisfies RuntimeDescriptor;
