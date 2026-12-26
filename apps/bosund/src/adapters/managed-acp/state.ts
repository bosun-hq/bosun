// What every process of one managed ACP runtime this writer starts shares (protocol §10.5): the supported-version gate,
// the writer's persisted quarantine, the model catalog and the cached sign-in check. The runtime factory, the inventory
// and the writer gate read the same instance, so a quarantine reaches all of them at once.
import { join } from "node:path";
import type { RuntimeBuildState } from "@bosun/identity";
import type { Failure } from "../types.ts";
import { ManagedAcpCatalog } from "./catalog.ts";
import type { ManagedAcpDialect } from "./dialect.ts";
import { ManagedAcpQuarantine } from "./quarantine.ts";
import { versionSupport } from "./versions.ts";

export type ManagedAcpLogin = "logged_in" | "logged_out" | "unknown";

/** What the shared state takes from the runtime's dialect. */
export type StateDialect = Pick<ManagedAcpDialect, "displayName" | "logPrefix" | "versions" | "files" | "config" | "loginTtlMs" | "questions">;

export interface ManagedAcpStateOptions {
  /** `BOSUN_HOME/runtime-cache`; null keeps everything in memory. */
  cacheDirectory: string | null;
  now?: () => number;
  log?: (line: string) => void;
  /** Replaces the quarantine file write (tests of a failing save). */
  writeQuarantine?: (file: string, text: string) => void;
  /**
   * The operator's `config.json` switch for relaying questions, as read at startup. Absent or `true` relays them on the
   * dialect's listed versions; anything else turns the relay off.
   */
  questions?: unknown;
}

export interface VersionGate {
  /** Absent when the CLI reported no version Bosun can compare. */
  state?: RuntimeBuildState;
  failure: Failure;
}

export class ManagedAcpState {
  readonly quarantine: ManagedAcpQuarantine;
  readonly catalog: ManagedAcpCatalog;
  private readonly listeners = new Set<() => void>();
  private login: { key: string; at: number; state: ManagedAcpLogin } | undefined;
  readonly now: () => number;
  private readonly questionSwitch: boolean;

  constructor(private readonly dialect: StateDialect, options: ManagedAcpStateOptions) {
    this.now = options.now ?? Date.now;
    this.questionSwitch = options.questions === undefined || options.questions === true;
    const directory = options.cacheDirectory;
    this.quarantine = new ManagedAcpQuarantine({
      file: directory ? join(directory, dialect.files.quarantine) : null, clears: dialect.versions.clears, now: this.now,
      revision: dialect.versions.revision, logPrefix: dialect.logPrefix,
      stopped: () => this.changed(),
      ...(options.writeQuarantine && { write: options.writeQuarantine }), ...(options.log && { log: options.log }),
    });
    this.catalog = new ManagedAcpCatalog({
      file: directory ? join(directory, dialect.files.catalog) : null, now: this.now, ids: dialect.config,
      logPrefix: dialect.logPrefix, ...(options.log && { log: options.log }),
    });
  }

  /**
   * Why a reported version cannot run, or undefined when it may: not `x.y.z`, below the minimum, quarantined by this
   * writer, or quarantined in this process without a saved record.
   */
  versionGate(version: string | null | undefined): VersionGate | undefined {
    const { displayName: name, versions } = this.dialect;
    if (versions.acceptAny) {
      if (typeof version !== "string" || !version) return;
      const quarantine = this.quarantine.state(version);
      if (quarantine === "clear") return;
      return { state: quarantine, failure: {
        class: "runtime_unavailable", retryable: false,
        message: quarantine === "quarantined"
          ? `${name} ${version} is stopped on this writer because it reported an action that did not match Bosun's answer to its request`
          : `${name} ${version} is stopped on this writer, and the stop could not be saved`,
      } };
    }
    const support = versionSupport(version, versions.minimum);
    if (support === "unparsable") {
      return { failure: {
        class: "runtime_unavailable", retryable: false, message: `${name} did not report a version Bosun can check`,
      } };
    }
    if (support === "outdated") {
      return { state: "outdated", failure: {
        class: "runtime_unavailable", retryable: false,
        message: `${name} ${version} is older than ${versions.minimum}, the oldest version Bosun supports`,
      } };
    }
    const quarantine = this.quarantine.state(version!);
    if (quarantine === "clear") return;
    return { state: quarantine, failure: {
      class: "runtime_unavailable", retryable: false,
      message: quarantine === "quarantined"
        ? `${name} ${version} is stopped on this writer because it reported an action that did not match Bosun's answer to its request`
        : `${name} ${version} is stopped on this writer, and the stop could not be saved`,
    } };
  }

  /**
   * Whether this writer relays the questions of a reported version: the switch is on, the dialect lists exactly that
   * version, and it may run.
   */
  relaysQuestions(version: string | null | undefined): boolean {
    return this.questionSwitch && typeof version === "string" && !!this.dialect.questions?.versions.includes(version) &&
      !this.versionGate(version);
  }

  /** Before every process open: the saved quarantine records are read again, keeping every record already held. */
  beforeOpen(): void {
    this.quarantine.refresh();
  }

  /** A cached sign-in check for this binary and version, while it is fresh. */
  cachedLogin(binary: string, version: string): ManagedAcpLogin | undefined {
    const login = this.login;
    return login && login.key === `${binary}\0${version}` && this.now() - login.at < this.dialect.loginTtlMs ? login.state : undefined;
  }

  rememberLogin(binary: string, version: string, state: ManagedAcpLogin): void {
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
