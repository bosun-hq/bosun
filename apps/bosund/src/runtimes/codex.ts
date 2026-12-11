// Codex: its descriptor, read-only login check and native approval knobs. Its adapter opener is `codex-open.ts`, loaded
// on first open; the adapter is `adapters/codex/`. This module imports no other daemon module, so any module may import it.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CodexOptions } from "../adapters/codex/index.ts";
import type { BosunMode } from "../adapters/types.ts";
import type { LoginInfo, RuntimeDescriptor } from "./registry.ts";

/** Codex CLI bundled with the ChatGPT desktop app (macOS), used when no `codex` is on PATH. */
export const CODEX_APP_BINARY = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";

export const CODEX = {
  id: "codex",
  name: "Codex",
  binary: { command: "codex", candidates: home => [CODEX_APP_BINARY, join(home, CODEX_APP_BINARY)] },
  loginShellEnv: true,
  versionEnv: { discovery: env => env, probe: env => env },
  version: "parsed",
  async login(ctx): Promise<LoginInfo> {
    const codexHome = ctx.env.CODEX_HOME || join(ctx.home, ".codex");
    if (existsSync(join(codexHome, "auth.json"))) {
      return { state: "logged_in", method: "auth.json", detail: "auth.json present" };
    }
    return { state: "logged_out", method: null, detail: "no auth.json (keyring storage not inspected)" };
  },
  probe: async ctx => (await import("../inventory/runtimes-probe.ts")).probeCodexRow(ctx),
  catalog: "app_server_list",
  buildState: false,
  capabilities: {
    localRoute: true, switchEffort: true, liveSettings: true, taskTools: true, mcpTransport: "endpoint", taskToolTimeout: true,
    subtaskTarget: true, structuredResults: true, bosunMcp: true, projectMcp: true, permissionModes: false,
    nativeHistory: true, runtimeGate: false, legacyProfileException: false,
    elicitation: "reject",
  },
  open: async ctx => (await import("./codex-open.ts")).openCodex(ctx),
} as const satisfies RuntimeDescriptor;

/** Native Codex approval knobs. An untrusted command is routed to Bosun for a single decision. */
export function codexPolicy(mode: BosunMode): Pick<CodexOptions, "sandbox" | "approvalPolicy"> {
  switch (mode) {
    case "read_only":
      return { sandbox: "read-only", approvalPolicy: "never" };
    case "approval_required":
      return { sandbox: "read-only", approvalPolicy: "untrusted" };
    case "auto":
    case "auto_edit":
      return { sandbox: "workspace-write", approvalPolicy: "untrusted" };
    case "full_access":
      return { sandbox: "danger-full-access", approvalPolicy: "never" };
  }
}
