import { isRuntimeBillingMode, type RuntimeBillingMode, type RuntimeBillingRuntime } from "@bosun/protocol";
import { CommandError } from "../commands.ts";
import { accountId } from "../inventory/accounts.ts";
import { CLAUDE } from "../runtimes/claude.ts";

/** Persisted only in writer-local native session state. */
export interface SessionBillingBinding {
  mode: RuntimeBillingMode;
  account: string;
}

export interface PriorBillingSession {
  account: string | null;
  billing?: SessionBillingBinding;
}

export type LocalBillingCredential = {
  source: "anthropic_env" | "anthropic_user_settings" | "openai_env" | "codex_env" | "codex_auth_store";
  provider: string;
  endpoint: string;
  /** Opaque local provisioning generation. Never a credential or a client-provided value. */
  generation: string;
};

/** Evidence from the initialized process about the specific request about to be submitted. */
export type RuntimeBillingEvidence =
  | { mode: "subscription"; account: string; provider: string; endpoint: string }
  | ({ mode: "api_key" } & LocalBillingCredential);

export type AuthorizeBilling = (evidence: RuntimeBillingEvidence | undefined) => boolean;

export class RuntimeBillingUnavailable extends CommandError {
  constructor() { super("runtime_unavailable"); }
}

export const billingFailure = {
  class: "runtime_unavailable",
  retryable: false,
  message: "The session billing account could not be verified. Restore the previous billing preference or start a new session.",
} as const;

const opaqueAccount = /^acct_[a-z2-7]{26}$/;
const generationId = /^[a-zA-Z0-9_-]{16,128}$/;

const subscriptionRoutes = {
  claude: { provider: "firstParty", endpoint: "https://api.anthropic.com" },
  codex: { provider: "openai", endpoint: "https://chatgpt.com/backend-api/codex" },
} as const;

export function eligibleCredential(runtime: RuntimeBillingRuntime, credential: LocalBillingCredential | undefined): credential is LocalBillingCredential {
  if (!credential || !generationId.test(credential.generation) || !/^[a-zA-Z0-9_.-]{1,100}$/.test(credential.provider)) return false;
  const { source, endpoint } = credential;
  if (runtime === CLAUDE.id ? source !== "anthropic_env" && source !== "anthropic_user_settings"
    : source !== "openai_env" && source !== "codex_env" && source !== "codex_auth_store") return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
      endpoint === url.href.replace(/\/$/, "");
  } catch {
    return false;
  }
}

export function resolveBillingBinding(runtime: RuntimeBillingRuntime, mode: RuntimeBillingMode, enrollment: string,
  evidence: RuntimeBillingEvidence | undefined, local: LocalBillingCredential | undefined,
  previous: PriorBillingSession | undefined): SessionBillingBinding | undefined {
  if (!evidence || evidence.mode !== mode) return;
  let account: string;
  if (evidence.mode === "subscription") {
    const route = subscriptionRoutes[runtime];
    if (evidence.provider !== route.provider || evidence.endpoint !== route.endpoint || !opaqueAccount.test(evidence.account)) return;
    account = evidence.account;
  } else {
    if (!eligibleCredential(runtime, local) ||
        evidence.source !== local.source || evidence.provider !== local.provider ||
        evidence.endpoint !== local.endpoint || evidence.generation !== local.generation) return;
    account = accountId(runtime, JSON.stringify(["runtime-billing-v1", enrollment, local.source, local.provider, local.endpoint, local.generation]));
  }
  if (previous) {
    if (Object.hasOwn(previous, "billing")) {
      const saved = previous.billing;
      if (!saved || Object.keys(saved).length !== 2 || !isRuntimeBillingMode(saved.mode) ||
          !opaqueAccount.test(saved.account) || saved.mode !== mode || saved.account !== account) return;
    } else if (mode !== "subscription" || previous.account !== account) return;
  }
  return { mode, account };
}
