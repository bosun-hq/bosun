import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeLaunchEnv } from "../adapters/claude/launch.ts";
import { type Env, userHome } from "../config.ts";
import { extractRateLimitWait } from "./runtime-quota-cadence.ts";
import type { RateLimitObservation } from "./ratelimits.ts";

export type ClaudeUsageReader = (binary: string, env: Env, timeoutMs: number, email: string) => Promise<unknown>;

const windows = [
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
  "seven_day_fable",
  "seven_day_mythos",
  "seven_day_haiku",
] as const;
const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;

/** Same metadata-only SDK request as T3 Code. No user message, tools, or transcript scan. */
export const readClaudeUsage: ClaudeUsageReader = async (binary, env, timeoutMs, email) => {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  async function* noPrompt(): AsyncGenerator<SDKUserMessage> {
    if (!abort.signal.aborted) await new Promise<void>(resolve => abort.signal.addEventListener("abort", () => resolve(), { once: true }));
  }
  let session: ReturnType<typeof query> | undefined;
  try {
    session = query({ prompt: noPrompt(), options: {
      abortController: abort, pathToClaudeCodeExecutable: binary, cwd: userHome(env), persistSession: false,
      env: { ...claudeLaunchEnv(env), ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_AUTO_CONNECT_IDE: "0", CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1" },
      settings: { disableAllHooks: true }, settingSources: [], tools: [], strictMcpConfig: true, mcpServers: {}, stderr: () => {},
    } });
    const { account } = await session.initializationResult();
    if (account?.email?.toLowerCase() !== email.toLowerCase() || (account.apiProvider && account.apiProvider !== "firstParty")) return;
    const usage = await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }).catch((error: unknown) => {
      if (extractRateLimitWait(error, Date.now()).rateLimited) throw error;
      return undefined;
    });
    return { ...usage, initializationPlan: account.subscriptionType };
  } finally {
    clearTimeout(timer);
    abort.abort();
    session?.close();
  }
};

export function claudeUsageObservations(account: string, raw: unknown, at: number): RateLimitObservation[] {
  const response = object(raw);
  const limits = object(response?.rate_limits);
  if (response?.rate_limits_available !== true || !limits) return [];
  return windows.flatMap(native => {
    const data = object(limits[native]);
    if (!data) return [];
    const used = typeof data.utilization === "number" && Number.isFinite(data.utilization) && data.utilization >= 0
      ? data.utilization
      : null;
    const rejected = data.status === "rejected" || data.blocked === true || (used !== null && used >= 100);
    if (used === null && !rejected) return [];
    const status: RateLimitObservation["status"] = rejected
      ? "rejected"
      : data.status === "allowed_warning" || (used !== null && used >= 85)
        ? "allowed_warning"
        : "allowed";
    const parsed = typeof data.resets_at === "string" ? Date.parse(data.resets_at) : NaN;
    return [{
      account,
      runtime: "claude",
      native,
      status,
      utilization: used !== null ? Math.min(used / 100, 1) : null,
      resetAt: Number.isFinite(parsed) && parsed > 0 ? parsed : null,
      source: "probe",
      at,
    }];
  });
}
