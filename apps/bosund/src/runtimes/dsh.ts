// DSH: its descriptor, read-only login check and account identity. Its adapter opener is `dsh-open.ts`, loaded on first
// open; the adapter is `adapters/dsh/`. This module imports only leaf modules, so any module may import it.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { userHome, type Env } from "../config.ts";
import { bundle } from "../runtime-updates/sources.ts";
import { dshRuntimeLaunchEnv } from "../runtime-launch-env.ts";
import { accountId } from "../inventory/accounts.ts";
import type { LoginContext, LoginInfo, RuntimeDescriptor } from "./registry.ts";

/** Bosun's ACP launch policy, enforced by the final DSH patch and launch environment. */
export const DSH_PRIVACY = { sessionLogUpload: false, telemetry: false } as const;

export const DSH_APP_BINARY = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";

/** Read-only login check from the DSH home: a credentials file means signed in. */
async function dshLogin(ctx: LoginContext): Promise<LoginInfo> {
  const dshHome = ctx.env.DSH_HOME || join(ctx.home, ".dsh");
  const hasCredentials = existsSync(join(dshHome, ".credentials.yaml"));
  const hasSettings = existsSync(join(dshHome, "settings.yaml"));
  if (hasCredentials) return { state: "logged_in", method: "credentials file", detail: "credentials file present" };
  if (hasSettings) return { state: "logged_out", method: null, detail: "configured, no credentials file" };
  return { state: "logged_out", method: null, detail: "not configured" };
}

export const DSH = {
  id: "dsh",
  name: "DeepSeek Harness",
  binary: { command: "dsh", candidates: home => [DSH_APP_BINARY, join(home, DSH_APP_BINARY)] },
  update: { updates: [bundle(DSH_APP_BINARY)], version: {} },
  // DSH runs in the inherited environment, never the login shell's.
  loginShellEnv: false,
  versionEnv: { discovery: env => dshRuntimeLaunchEnv(env), probe: env => dshRuntimeLaunchEnv(env) },
  version: "parsed",
  login: dshLogin,
  // The upfront model probe: a prompt-free ACP discovery session, cached per version, as the managed-ACP runtimes do.
  probe: async ctx => {
    const [{ probeManagedAcpRow }, { probeCatalog }, { dshCatalog }] = await Promise.all([
      import("../inventory/runtimes-probe.ts"), import("../adapters/managed-acp/catalog-probe.ts"), import("../adapters/dsh/catalog.ts"),
    ]);
    const version = ctx.parsedVersion ?? null;
    return probeManagedAcpRow(ctx, {
      id: "dsh",
      login: dshLogin,
      probeModels: loginCtx => version
        ? probeCatalog(dshCatalog(loginCtx.env), version, loginCtx.binary, loginCtx.env, ctx.options.timeoutMs ?? 45_000)
        : Promise.resolve(undefined),
    });
  },
  catalog: "observed",
  privacy: DSH_PRIVACY,
  profile: "dsh_native_default",
  buildState: false,
  capabilities: {
    localRoute: true, switchEffort: false, liveSettings: false, taskTools: true, mcpTransport: "endpoint", taskToolTimeout: false,
    subtaskTarget: true, structuredResults: true, bosunMcp: true, projectMcp: false, permissionModes: false,
    nativeHistory: false, runtimeGate: false, legacyProfileException: true,
    elicitation: "reject",
  },
  open: async ctx => (await import("./dsh-open.ts")).openDsh(ctx),
} as const satisfies RuntimeDescriptor;

/** DSH exposes no account API. Record an opaque credential and configuration identity for the active route. */
export async function dshAccount(env: Env): Promise<string | null> {
  const directory = env.DSH_HOME ?? join(userHome(env), ".dsh");
  try {
    const credentials = await Bun.file(join(directory, ".credentials.yaml")).text();
    if (!credentials.trim()) return null;
    const settings = await Bun.file(join(directory, "settings.yaml")).text().catch(() => "");
    return accountId(DSH.id, JSON.stringify([credentials, settings]));
  } catch {
    return null;
  }
}
