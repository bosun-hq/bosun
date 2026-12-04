import { classifyEnrollmentError } from "./errors";
import { provisioningRelay } from "./provisioning-relay";

// Which relay this client talks to, and the two account-page operations that depend on it. Plain
// functions with injected effects, so they are covered by bun tests. Nothing here sends account data:
// the only request is the relay's public GET /health, and the address typed by the person is checked
// locally with the same rules as the built-in one (wss, or ws on loopback; no credentials, query or fragment).

const SETTING = "relay-endpoint-v0";

export interface RelayChoiceStorage {
  getSetting(account: null, key: string): Promise<unknown>;
  setSetting(account: null, key: string, value: string | null): Promise<void>;
}

/** `invalid`: not an address this client accepts. `same`: it is the relay already in use.
 * `unreachable`: the relay did not report ready, so nothing was changed. `blocked`: this build may not
 * contact that host, so no retry from here can work. */
export type RelayChangeError = "invalid" | "same" | "unreachable" | "blocked";

export class RelayChangeFailure extends Error {
  constructor(readonly code: RelayChangeError) { super(code); }
}

export const relayChangeMessages: Record<RelayChangeError, string> = {
  invalid: "这个地址无法使用，请输入服务器的域名，例如 relay.example.com。",
  same: "这已经是当前使用的服务器。",
  unreachable: "无法连接这个服务器，没有做任何更改。",
  // A custom relay is outside this build's fixed list of allowed hosts, so an update may not change it.
  blocked: "当前版本不允许连接这个服务器，没有做任何更改。",
};

/** The wording for a failure that is not one of the relay change's own: the same causes and words as sign-in. */
export function relayChangeFailureText(failure: unknown): string {
  if (failure instanceof RelayChangeFailure) return relayChangeMessages[failure.code];
  const problem = classifyEnrollmentError(failure);
  return problem.kind === "unknown" ? "更改未完成，请重试。" : problem.userMessage;
}

/** The WebSocket endpoint for what was typed (`relay.example.com`, `https://relay.example.com`), or null. */
export function relayEndpoint(input: string, allowInsecureLoopback = true): string | null {
  let text = input.trim();
  if (!text || /\s/.test(text)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `wss://${text}`;
  try {
    const url = new URL(text);
    if (url.protocol === "https:") url.protocol = "wss:";
    else if (url.protocol === "http:") url.protocol = "ws:";
    if (url.protocol !== "wss:" && !allowInsecureLoopback) return null;
    return provisioningRelay(url.toString()).socketUrl;
  } catch { return null; }
}

/** The relay this person chose on this device, if any. A value this build rejects is ignored. */
export async function readRelayChoice(storage: Pick<RelayChoiceStorage, "getSetting">, allowInsecureLoopback = true): Promise<string | null> {
  const saved = await storage.getSetting(null, SETTING);
  return typeof saved === "string" ? relayEndpoint(saved, allowInsecureLoopback) : null;
}

export function saveRelayChoice(storage: Pick<RelayChoiceStorage, "setSetting">, endpoint: string): Promise<void> {
  return storage.setSetting(null, SETTING, endpoint);
}

/**
 * Moves this client to another relay. A device identity belongs to the relay that holds its account, so
 * the change signs this device out (its keys are discarded) and the person signs in again on the new
 * relay. The caller asks for that confirmation before calling. Order matters:
 * 1. the address is validated and the new relay must report ready, before anything is touched;
 * 2. the sign-out runs; if it fails nothing else happens and the old relay stays selected;
 * 3. only then is the new relay remembered and selected.
 */
export async function changeRelay(input: {
  entered: string;
  current: string;
  allowInsecureLoopback?: boolean;
  check(endpoint: string): Promise<"ready" | "unavailable" | "unknown">;
  signOut(): Promise<void>;
  save(endpoint: string): Promise<void>;
  select(endpoint: string): void;
}): Promise<void> {
  const next = relayEndpoint(input.entered, input.allowInsecureLoopback);
  if (!next) throw new RelayChangeFailure("invalid");
  if (next === relayEndpoint(input.current, input.allowInsecureLoopback)) throw new RelayChangeFailure("same");
  let state: "ready" | "unavailable" | "unknown";
  try { state = await input.check(next); }
  catch (error) {
    if (classifyEnrollmentError(error).kind === "blocked") throw new RelayChangeFailure("blocked");
    state = "unknown";
  }
  if (state !== "ready") throw new RelayChangeFailure("unreachable");
  await input.signOut();
  // Signed out already: a failure to remember the choice must not leave the person on the old relay.
  try { await input.save(next); } catch { console.error("relay choice could not be saved"); }
  input.select(next);
}
