// Cursor Agent CLI (`cursor-agent`): descriptor, install candidates, CLI-reported sign-in and model probe.
import { join } from "node:path";
import { cursorLaunchEnv } from "../adapters/cursor/dialect.ts";
import { checkCursorLogin, probeCursorModels } from "../adapters/cursor/login.ts";
import { native } from "../runtime-updates/sources.ts";
import type { RuntimeDescriptor } from "./registry.ts";

const CAPABILITIES = {
  localRoute: false, switchEffort: false, liveSettings: true, taskTools: false, mcpTransport: "endpoint",
  taskToolTimeout: false, subtaskTarget: false, structuredResults: false, bosunMcp: false, projectMcp: false,
  permissionModes: false, nativeHistory: false, runtimeGate: false, legacyProfileException: false,
  elicitation: "reject",
} as const;

export const CURSOR = {
  id: "cursor",
  name: "Cursor",
  binary: {
    // Prefer `cursor-agent` over generic `agent` to avoid PATH collisions with unrelated binaries.
    command: "cursor-agent",
    candidates: home => [
      join(home, ".local", "bin", "cursor-agent"),
      "/usr/local/bin/cursor-agent",
      "/opt/homebrew/bin/cursor-agent",
      join(home, ".local", "bin", "agent"),
    ],
  },
  update: {
    updates: [native({ launcher: ".local/bin/cursor-agent", versions: ".local/share/cursor-agent/versions" }, false)],
    docs: "https://cursor.com/docs/cli/overview",
    version: {},
  },
  loginShellEnv: true,
  versionEnv: { discovery: cursorLaunchEnv, probe: cursorLaunchEnv },
  version: "parsed",
  login: checkCursorLogin,
  probe: async ctx => (await import("../inventory/runtimes-probe.ts")).probeManagedAcpRow(ctx, {
    id: "cursor",
    login: checkCursorLogin,
    probeModels: loginCtx => probeCursorModels(loginCtx.binary, loginCtx.env, loginCtx.timeoutMs),
    normalizeVersion: version => version?.replace(/-[0-9a-f]{6,}$/i, "") ?? null,
  }),
  catalog: "observed",
  profile: "cursor_native_default",
  buildState: false,
  capabilities: CAPABILITIES,
  open: async ctx => (await import("./cursor-open.ts")).openCursor(ctx),
} as const satisfies RuntimeDescriptor;
