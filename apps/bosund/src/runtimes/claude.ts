// Claude Code: its descriptor and read-only login check. Its adapter opener is `claude-open.ts`, loaded on first open;
// the adapter itself is `adapters/claude/`. This module imports only leaf modules, so any module may import it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeConfigFile, claudeLaunchEnv, claudeStateHome } from "../adapters/claude/launch.ts";
import { cask, native, npm } from "../runtime-updates/sources.ts";
import { runtimeEnv, scrubRuntimeLaunchEnv } from "../runtime-launch-env.ts";
import type { LoginInfo, RuntimeDescriptor } from "./registry.ts";

export const CLAUDE = {
  id: "claude",
  name: "Claude Code",
  binary: { command: "claude", candidates: home => [join(home, ".claude", "local", "claude")] },
  update: {
    updates: [
      native({ launcher: ".local/bin/claude", versions: ".local/share/claude/versions" }, false),
      npm("@anthropic-ai/claude-code"),
      cask("claude-code", "stable"),
      cask("claude-code@latest", "latest"),
    ],
    updatesDisabledEnv: ["DISABLE_UPDATES"],
    docs: "https://code.claude.com/docs/en/setup",
    version: {},
  },
  loginShellEnv: true,
  versionEnv: {
    discovery: env => runtimeEnv(scrubRuntimeLaunchEnv(env)),
    probe: env => scrubRuntimeLaunchEnv(runtimeEnv(env)),
  },
  version: "parsed",
  async login(ctx): Promise<LoginInfo> {
    // Read-only: Bosun never runs `claude auth status` or any other login command (#126).
    // Claude Code records its claude.ai sign-in as `oauthAccount` in its global config; only presence is read.
    // Exactly one home is read, the one the launch uses: another home's account says nothing about this launch.
    const launch = claudeLaunchEnv(ctx.env, ctx.claudeLaunchPolicy);
    try {
      const config = JSON.parse(readFileSync(claudeConfigFile(launch), "utf8")) as { oauthAccount?: unknown };
      if (config.oauthAccount && typeof config.oauthAccount === "object") {
        return { state: "logged_in", method: "claude.ai", detail: "Claude Code global config" };
      }
    } catch {
      // No readable global config: fall through to the credentials file.
    }
    if (existsSync(join(claudeStateHome(launch), ".credentials.json"))) {
      return { state: "logged_in", method: "credentials file", detail: "credentials file present" };
    }
    return {
      state: "unknown",
      method: null,
      detail: "no credentials file; keychain not inspected",
    };
  },
  probe: async ctx => (await import("../inventory/runtimes-probe.ts")).probeClaudeRow(ctx),
  catalog: "sdk_init",
  sessionHistoryUsage: true,
  buildState: false,
  capabilities: {
    localRoute: true, switchEffort: true, liveSettings: true, taskTools: true, mcpTransport: "in_process", taskToolTimeout: true,
    subtaskTarget: true, structuredResults: true, bosunMcp: true, projectMcp: true, permissionModes: true,
    nativeHistory: true, runtimeGate: false, legacyProfileException: false,
    elicitation: "reject",
  },
  open: async ctx => (await import("./claude-open.ts")).openClaude(ctx),
} as const satisfies RuntimeDescriptor;
