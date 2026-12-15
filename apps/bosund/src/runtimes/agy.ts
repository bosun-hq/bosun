// The Antigravity CLI: its descriptor and launch environment. Its adapter opener is `agy-open.ts`, loaded on first open;
// the adapter is its dialect (`adapters/agy/`) of the generic managed-ACP adapter. Its sign-in is checked over ACP by the
// inventory probe, never from its files. This module imports only leaf modules, so any module may import it.
import { agyQuotaGroups, agyUsageReadings, agyUsageTurned } from "../adapters/agy/usage.ts";
import { AGY_MINIMUM_VERSION } from "../adapters/agy/versions.ts";
import type { Env } from "../config.ts";
import { cask, native } from "../runtime-updates/sources.ts";
import { runtimeEnv, scrubRuntimeLaunchEnv } from "../runtime-launch-env.ts";
import type { LoginInfo, RuntimeDescriptor } from "./registry.ts";

/**
 * The environment of `agy` probe and adapter launches: the writer's login environment without inherited credentials of
 * other runtimes or wrapper variables, with the CLI's self-update turned off so the version checked at open is the one
 * that keeps running. (`versionEnv.discovery` keeps `discoverRuntimes`'s scrubbed environment.)
 */
export function agyLaunchEnv(env: Env): Record<string, string> {
  return { ...runtimeEnv(scrubRuntimeLaunchEnv(env)) as Record<string, string>, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
}

export const AGY_USAGE_TIMEOUT_MS = 30_000;

const AGY_USAGE_COMMAND = {
  args: ["usage", "--json"] as const,
  minimumVersion: "1.5.22",
  env: agyLaunchEnv,
  timeoutMs: AGY_USAGE_TIMEOUT_MS,
  parse: agyUsageReadings,
  parseQuotaGroups: agyQuotaGroups,
  checkTurned: agyUsageTurned,
};

export const AGY = {
  id: "agy",
  name: "Antigravity",
  binary: { command: "agy", candidates: () => [] },
  update: {
    updates: [native({ launcher: ".local/bin/agy" }, false), cask("antigravity-cli", "latest")],
    selfUpdateOff: { env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } },
    docs: "https://antigravity.google/docs/cli/install",
    version: { minimum: AGY_MINIMUM_VERSION },
    quarantines: true,
  },
  loginShellEnv: true,
  versionEnv: { discovery: env => runtimeEnv(scrubRuntimeLaunchEnv(env)), probe: env => agyLaunchEnv(env) },
  version: "first_line",
  async login(): Promise<LoginInfo> {
    // Bosun never reads the Antigravity CLI's credential files. The inventory asks the CLI itself over ACP, and only
    // when its reported version is one this writer supports and has not quarantined.
    return { state: "unknown", method: null, detail: "checked over ACP by the runtime inventory" };
  },
  probe: async ctx => (await import("../inventory/runtimes-probe.ts")).probeAgyRow(ctx),
  catalog: "observed",
  usageCommand: AGY_USAGE_COMMAND,
  profile: "agy_native_default",
  buildState: true,
  capabilities: {
    localRoute: false, switchEffort: true, liveSettings: true, taskTools: false, mcpTransport: "endpoint", taskToolTimeout: false,
    subtaskTarget: true, structuredResults: false, bosunMcp: false, projectMcp: false, permissionModes: false,
    nativeHistory: false, runtimeGate: true, legacyProfileException: false,
    elicitation: "form",
  },
  open: async ctx => (await import("./agy-open.ts")).openAgy(ctx),
} as const satisfies RuntimeDescriptor;
