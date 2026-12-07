import { errorCodes, stopReasons, type AcpOutcomeProfile } from "../acp/outcome.ts";

/** DSH's turn outcomes: failures name DSH, and a provider 429 is a usage limit. */
export const DSH_OUTCOMES: AcpOutcomeProfile = { displayName: "DSH", http429UsageLimit: true };

export const STOP_REASONS = stopReasons(DSH_OUTCOMES);
export const ERROR_CODES = errorCodes(DSH_OUTCOMES);
