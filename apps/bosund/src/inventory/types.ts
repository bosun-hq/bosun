// Machine inventory and usage snapshot (BOS-303 / BOS-701).
//
// PENDING CONTRACT #116: these shapes are what bosund puts into the machine's *encrypted* inventory
// (protocol §3 "Account-level quota snapshots ... travel in the machine's encrypted inventory").
// They are not part of `packages/protocol` yet; field names may change when the #116 contract PR
// lands, and only then may clients depend on them. Until then they live here, next to the code that
// fills them.
//
// Privacy: nothing in these types carries an email, an account display name or a credential. Accounts
// are referenced by an opaque local id (`acct_…`, a hash); the human label stays in a 0600 file on the
// machine (see ./accounts.ts). Paths (`project`) only ever leave the machine end-to-end encrypted.
import type { FailureClass } from "../adapters/types.ts";
import type { RuntimeId } from "../runtimes.ts";

export type { FailureClass, RuntimeId };

/** Snapshot schema version, bumped on any incompatible change before #116 freezes it. */
export const INVENTORY_SNAPSHOT_VERSION = 0;

/** Limit window as proposed in #116 §1. `native` keeps the runtime's own label. */
export type LimitWindow = "five_hour" | "weekly" | "primary" | "secondary" | "unknown";

/** Outcome of a runtime health check; failure classes are those of protocol §3 (`run.failure`). */
export interface HealthCheck {
  ok: boolean;
  checkedAt: number;
  failure: { class: FailureClass; retryable: boolean; message: string; resetAt?: number } | null;
}

export interface AccountRef {
  /** Opaque local account id: `acct_` + base32(sha256(runtime, native account key))[0:26]. */
  id: string;
  runtime: RuntimeId;
  /** Subscription label from the runtime ("max", "pro", …) when it reports one. Never an email. */
  plan: string | null;
  /** How the runtime authenticates ("claude.ai", "chatgpt", "apiKey", …). Short, non-secret. */
  method: string | null;
}

export const MODEL_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ModelEffort = (typeof MODEL_EFFORTS)[number];

export interface RuntimeModel {
  id: string;
  label: string;
  description?: string;
  default?: boolean;
  efforts?: ModelEffort[];
  defaultEffort?: ModelEffort;
  fast?: boolean;
}

/** Machine-local diagnostic. Discovery still carries only the optional model list. */
export type ModelCatalogProblem = "timeout" | "rpc_error" | "transport" | "invalid_response" | "account_changed" | "empty";

export interface RuntimeInventory {
  id: RuntimeId;
  name: string;
  installed: boolean;
  /** Absolute path resolved like the adapters do (runtimes.ts `findBinary`). Local only, encrypted. */
  path: string | null;
  version: string | null;
  login: "logged_in" | "logged_out" | "unknown";
  /** The Codex app server explicitly reported API-key auth, not a subscription. */
  apiKeyAuth?: true;
  /** Accounts this runtime can use on this machine (today at most one: the logged-in one). */
  accounts: AccountRef[];
  models?: RuntimeModel[];
  catalogProblem?: ModelCatalogProblem;
  health: HealthCheck;
  /** Why an installed Antigravity CLI cannot run: an outdated or quarantined reported version. */
  buildState?: "outdated" | "quarantined" | "quarantine_unsaved";
  /** The writer relays this CLI's questions (§10.5, Questions); absent when it does not. */
  relaysQuestions?: true;
}

/** Latest known state of one account's limit window (#116 §6 "account snapshot"). */
export interface RateLimitState {
  account: string;
  runtime: RuntimeId;
  window: LimitWindow;
  /** Runtime's own window label (`five_hour`, `seven_day_opus`, `codex:primary`, …). */
  native: string;
  status: "allowed" | "allowed_warning" | "rejected";
  /** 0..1, null when unknown (e.g. only an error text was seen). */
  utilization: number | null;
  /** Epoch ms, null when unknown. */
  resetAt: number | null;
  /** Window length when the runtime reports it. */
  windowMinutes: number | null;
  /** True while the window is rejected and not yet reset. */
  limited: boolean;
  /** Where the value came from. `error_text` is only ever used for the reset time. */
  source: "event" | "probe" | "session_log" | "error_text";
  /** Epoch ms of the observation. */
  at: number;
}

/** #116 §6: `limited: { window, resetAt }` per account. */
export interface AccountLimit {
  account: string;
  runtime: RuntimeId;
  limited: { window: LimitWindow; resetAt: number | null } | null;
}

export interface TokenCounts {
  /** Uncached input tokens. */
  input: number;
  /** Input tokens served from the prompt cache. */
  cacheRead: number;
  /** Input tokens written to the prompt cache, when reported. */
  cacheWrite: number;
  /** Output tokens, reasoning included. */
  output: number;
  /** Reasoning share of `output` when the runtime reports it. */
  reasoning: number;
}

/** One aggregate row: per local day, runtime, model, project directory and account. */
export interface UsageRow extends TokenCounts {
  /** Local calendar day `YYYY-MM-DD` in the machine's time zone. */
  day: string;
  runtime: RuntimeId;
  /** Normalized model id, or "unknown". */
  model: string;
  /** Working directory of the session, or "unknown". */
  project: string;
  /** Opaque account id, or "unknown" when the log predates account attribution. */
  account: string;
  /** Model requests (API responses) counted. */
  requests: number;
  /** Estimated USD from ./pricing.ts; requests of unpriced models add nothing. */
  costUsd: number;
  /** Unrounded observed premium, absent without eligible speed evidence. */
  fastExtraUsd?: number;
  /** Requests without an applicable published rate. */
  unpricedRequests: number;
}

/** Machine-local usage per UTC hour and native thread. */
export interface UsageHourRow extends Omit<UsageRow, "day"> {
  /** UTC epoch milliseconds at the start of the hour. */
  hour: number;
  thread: string | null;
}

export interface UsageSnapshot {
  /** Pricing table date (./pricing.ts `PRICING_AS_OF`). */
  pricingAsOf: string;
  timeZone: string;
  rows: UsageRow[];
}

export interface InventorySnapshot {
  kind: "inventory";
  v: typeof INVENTORY_SNAPSHOT_VERSION;
  updatedAt: number;
  bosunVersion: string;
  runtimes: RuntimeInventory[];
  rateLimits: RateLimitState[];
  accountLimits: AccountLimit[];
  usage: UsageSnapshot | null;
}
