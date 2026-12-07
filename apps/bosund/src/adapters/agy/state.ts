// What every Antigravity CLI process this writer starts shares (protocol §10.5): the supported-version gate, the
// writer's persisted quarantine, the model catalog and the cached sign-in check. The runtime factory, the inventory and the
// writer gate read the same instance, so a quarantine reaches all of them at once.
import { join } from "node:path";
import type { AgyBuildState } from "@bosun/identity";
import type { Failure } from "../types.ts";
import { AgyCatalog } from "./catalog.ts";
import { AgyQuarantine } from "./quarantine.ts";
import { AGY_MINIMUM_VERSION, AGY_QUARANTINE_CLEARS, versionSupport } from "./versions.ts";

export type AgyLogin = "logged_in" | "logged_out" | "unknown";

/** How long a sign-in check is reused. Each check starts an `agy acp` process of about 160 MiB for a few seconds. */
export const AGY_LOGIN_TTL_MS = 10 * 60_000;

export interface AgyStateOptions {
  /** `BOSUN_HOME/runtime-cache`; null keeps everything in memory. */
  cacheDirectory: string | null;
  now?: () => number;
  log?: (line: string) => void;
  /** Replaces the quarantine file write (tests of a failing save). */
  writeQuarantine?: (file: string, text: string) => void;
}

export interface AgyVersionGate {
  /** Absent when the CLI reported no version Bosun can compare. */
  state?: AgyBuildState;
  failure: Failure;
}

export class AgyState {
  readonly quarantine: AgyQuarantine;
  readonly catalog: AgyCatalog;
  private readonly listeners = new Set<() => void>();
  private login: { key: string; at: number; state: AgyLogin } | undefined;
  readonly now: () => number;

  constructor(options: AgyStateOptions) {
    this.now = options.now ?? Date.now;
    const directory = options.cacheDirectory;
    this.quarantine = new AgyQuarantine({
      file: directory ? join(directory, "agy-quarantine.json") : null, clears: AGY_QUARANTINE_CLEARS, now: this.now,
      stopped: () => this.changed(),
      ...(options.writeQuarantine && { write: options.writeQuarantine }), ...(options.log && { log: options.log }),
    });
    this.catalog = new AgyCatalog({
      file: directory ? join(directory, "agy-catalog.json") : null, now: this.now, ...(options.log && { log: options.log }),
    });
  }

  /**
   * Why a reported version cannot run, or undefined when it may: not `x.y.z`, below the minimum, quarantined by this
   * writer, or quarantined in this process without a saved record.
   */
  versionGate(version: string | null | undefined): AgyVersionGate | undefined {
    const support = versionSupport(version);
    if (support === "unparsable") {
      return { failure: {
        class: "runtime_unavailable", retryable: false, message: "Antigravity did not report a version Bosun can check",
      } };
    }
    if (support === "outdated") {
      return { state: "outdated", failure: {
        class: "runtime_unavailable", retryable: false,
        message: `Antigravity ${version} is older than ${AGY_MINIMUM_VERSION}, the oldest version Bosun supports`,
      } };
    }
    const quarantine = this.quarantine.state(version!);
    if (quarantine === "clear") return;
    return { state: quarantine, failure: {
      class: "runtime_unavailable", retryable: false,
      message: quarantine === "quarantined"
        ? `Antigravity ${version} is stopped on this writer because it reported an action that did not match Bosun's answer to its request`
        : `Antigravity ${version} is stopped on this writer, and the stop could not be saved`,
    } };
  }

  /** Before every process open: the saved quarantine records are read again, keeping every record already held. */
  beforeOpen(): void {
    this.quarantine.refresh();
  }

  /** A cached sign-in check for this binary and version, while it is fresh. */
  cachedLogin(binary: string, version: string): AgyLogin | undefined {
    const login = this.login;
    return login && login.key === `${binary}\0${version}` && this.now() - login.at < AGY_LOGIN_TTL_MS ? login.state : undefined;
  }

  rememberLogin(binary: string, version: string, state: AgyLogin): void {
    this.login = { key: `${binary}\0${version}`, at: this.now(), state };
  }

  /** An open reported the CLI signed out, or reported another version than discovery: check again next time. */
  forgetLogin(): void {
    this.login = undefined;
    this.changed();
  }

  /** Called when the inventory row may have changed: a quarantine, or a reason to check sign-in again. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* Every listener runs. */ }
    }
  }

  close(): void {
    this.quarantine.close();
  }
}

/** The state a daemon opens at startup. */
export function openAgyState(options: AgyStateOptions): AgyState {
  return new AgyState(options);
}
