import type { Env } from "./config.ts";

/** Environment for every runtime we spawn. DSH must never phone home (AGENTS.md rule 2). */
export function runtimeEnv(env: Env): Env {
  return { ...env, DSH_TELEMETRY_DISABLED: "1" };
}

const authOverrides = new Set([
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_CUSTOM_HEADERS_B64",
  "ANTHROPIC_BASE_URL", "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_VERTEX_BASE_URL", "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_UNIX_SOCKET", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE", "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_GATEWAY", "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "CLAUDE_CODE_HOST_CREDS_FILE", "CLAUDE_CODE_HOST_GATEWAY_LINEAGE",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN",
  "DEEPSEEK_API_KEY", "DSH_API_KEY", "DSH_AUTH_TOKEN", "BOSUN_RELAY_TOKEN",
]);

const parentSessionVariables = new Set([
  "CLAUDECODE", "CLAUDE_PID", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_DESKTOP_APP_VERSION", "CLAUDE_EFFORT",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "CODEX_SESSION_ID", "CODEX_THREAD_ID", "CODEX_TOOL_CALL_ID", "CODEX_TURN_ID",
  "CODEX_MANAGED_BY_T3CODE", "T3CODE_THREAD_ID", "BOSUN_THREAD_ID", "BOSUN_ARTIFACT_URL", "BOSUN_ARTIFACT_TOKEN",
  "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS",
]);

const claudeSessionVariable = /^CLAUDE_(?:CODE_)?(?:(?:HOST_|PARENT_)?SESSION|.*(?:SOCKET|MESSAGING))/u;

/** Preserve the user's home, PATH and native stores without inheriting auth or wrapper overrides. */
export function scrubRuntimeLaunchEnv(inherited: Env, allowedApiKey?: "ANTHROPIC_API_KEY"): Record<string, string> {
  const safe: [string, string][] = [];
  for (const [name, value] of Object.entries(inherited)) {
    if (value === undefined || parentSessionVariables.has(name) || claudeSessionVariable.test(name)) continue;
    if (authOverrides.has(name) && name !== allowedApiKey) continue;
    safe.push([name, value]);
  }
  return Object.fromEntries(safe);
}

const dshRuntimeVariables = [
  "HOME", "USER", "LOGNAME", "PATH", "SHELL", "TMPDIR", "TMP", "TEMP",
  "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TERM", "TZ",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  "DSH_HOME",
] as const;

/** The adapter uses DSH's native configuration, never arbitrary credential or route env vars. */
export function dshRuntimeLaunchEnv(inherited: Env): Record<string, string> {
  const env: Record<string, string> = { DSH_TELEMETRY_DISABLED: "1" };
  for (const key of dshRuntimeVariables) {
    const value = inherited[key];
    if (value !== undefined) env[key] = value;
  }
  if (inherited.DSH_PERMISSION_MODE === "read-only") env.DSH_PERMISSION_MODE = "read-only";
  return env;
}
