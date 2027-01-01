import { isAccountId } from "@bosun/identity";
import { berthOrigin, isBerthId, type BerthConnection, type BerthFetch } from "./berth.ts";

/** The key of the project's Config in Berth, or of the local file. */
export const CLOUD_CONFIG_KEY = "cloudMachines";

const CHECK_MS = 15_000;
const TIMEOUT_MS = 5_000;
const MAX_CONFIG_BYTES = 1024 * 1024;

export interface CloudConnection extends BerthConnection {
  id: string;
  allowed: ReadonlySet<string>;
  /** How many machines all accounts together can have. */
  maxMachines: number;
  memoryMb: number;
}
/** Secrets of the connections, by id, each with the address it was made for. */
export type CloudTokens = ReadonlyMap<string, { url: string; token: string }>;
export type CloudConfigSource = { url: string; token: string } | { file: string };

const isObj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `{"main": {"url": "https://berth.example.com", "token": "bmt_…"}}` */
export function parseCloudTokens(text: string): CloudTokens {
  const invalid = () => new Error('BOSUN_API_BERTH_TOKENS must look like {"main": {"url": "https://berth.example.com", "token": "bmt_..."}}');
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw invalid(); }
  if (!isObj(raw)) throw invalid();
  const tokens = new Map<string, { url: string; token: string }>();
  for (const [id, entry] of Object.entries(raw)) {
    const url = isObj(entry) ? berthOrigin(entry.url) : null;
    if (!isBerthId(id) || !url || !isObj(entry) || typeof entry.token !== "string" || !/^[\x21-\x7e]{16,512}$/.test(entry.token)) throw invalid();
    tokens.set(id, { url, token: entry.token });
  }
  return tokens;
}

/**
 * Reads who can have machines, and where. One bad connection does not take the others with it. Config can be read by everyone in
 * the Berth organization and has no secrets, so an address counts only together with the token that was stored for it.
 */
export function parseCloudConfig(raw: unknown, tokens: CloudTokens, warn: (problem: string) => void = () => {}): CloudConnection[] {
  if (raw === undefined || raw === null) return [];
  if (!isObj(raw)) { warn("not_an_object"); return []; }
  if (raw.enabled !== true || !isObj(raw.connections)) return [];
  const connections: CloudConnection[] = [];
  for (const [id, entry] of Object.entries(raw.connections)) {
    const secret = tokens.get(id);
    if (!isObj(entry) || !isBerthId(id)) { warn("invalid_connection"); continue; }
    const url = berthOrigin(entry.url);
    const { org, project, allowedAccounts, maxMachines = 10, memoryMb = 2048 } = entry;
    if (!url || !isBerthId(org) || !isBerthId(project) || !Array.isArray(allowedAccounts) ||
        typeof maxMachines !== "number" || !Number.isSafeInteger(maxMachines) || maxMachines < 0 ||
        typeof memoryMb !== "number" || !Number.isSafeInteger(memoryMb) || memoryMb < 512 || memoryMb > 65_536) {
      warn("invalid_connection");
      continue;
    }
    if (!secret) { warn("no_token"); continue; }
    if (secret.url !== url) { warn("token_for_another_address"); continue; }
    const allowed = new Set(allowedAccounts.filter(isAccountId));
    if (allowed.size !== allowedAccounts.length) warn("invalid_account");
    connections.push({ id, url, org, project, token: secret.token, allowed, maxMachines, memoryMb });
  }
  return connections;
}

/** Keeps the connections for a few seconds, and through a failure for as long as it lasts. */
export class CloudConfig {
  private connections: CloudConnection[] | undefined;
  private etag: string | undefined;
  private checkedAt = -Infinity;
  private reading: Promise<void> | undefined;
  private lastProblem = "";

  constructor(
    private readonly source: CloudConfigSource, private readonly tokens: CloudTokens, private readonly fetcher: BerthFetch,
    private readonly log: (entry: Record<string, unknown>) => void = () => {},
  ) {}

  /** `undefined` while the settings could never be read. Nobody has access then, and no machine is touched. */
  async read(): Promise<CloudConnection[] | undefined> {
    if (performance.now() - this.checkedAt >= CHECK_MS) {
      this.reading ??= this.refresh().finally(() => { this.checkedAt = performance.now(); this.reading = undefined; });
      await this.reading;
    }
    return this.connections;
  }

  private report(problem: string) {
    if (problem && problem !== this.lastProblem) this.log({ ev: "cloud_config", problem });
    this.lastProblem = problem;
  }

  private async refresh(): Promise<void> {
    const problems = new Set<string>();
    try {
      const value = "file" in this.source ? await this.fromFile(this.source.file) : await this.fromBerth(this.source);
      if (value !== "unchanged") this.connections = parseCloudConfig(value.value, this.tokens, problem => problems.add(problem));
      else return;
    } catch (error) { problems.add(error instanceof Error ? error.message : "unreadable"); }
    this.report([...problems].join(","));
  }

  private async fromFile(path: string): Promise<{ value: unknown }> {
    let raw: unknown;
    try { raw = await Bun.file(path).json(); } catch { throw new Error("unreadable_file"); }
    if (!isObj(raw)) throw new Error("unreadable_file");
    return { value: raw[CLOUD_CONFIG_KEY] };
  }

  private async fromBerth({ url, token }: { url: string; token: string }): Promise<{ value: unknown } | "unchanged"> {
    let response: Response, text = "";
    try {
      response = await this.fetcher(`${url.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1/config/${CLOUD_CONFIG_KEY}`, {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${token}`, ...(this.etag && { "If-None-Match": this.etag }) },
      });
      text = await response.text();
    } catch { throw new Error("unreachable"); }
    if (response.status === 304) return "unchanged";
    if ((!response.ok && response.status !== 404) || text.length > MAX_CONFIG_BYTES) throw new Error(`http_${response.status}`);
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new Error("not_json"); }
    if (response.status === 404) {
      // The key was removed, which takes the permission away from everybody. A 404 of a proxy does not.
      if (!isObj(value) || !isObj(value.error) || value.error.code !== "not_found") throw new Error("http_404");
      this.etag = undefined;
      return { value: undefined };
    }
    this.etag = response.headers.get("ETag") ?? undefined;
    return { value };
  }
}
