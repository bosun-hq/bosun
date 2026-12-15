// Runtime CLI update checks (protocol §5.16): the setting, the lookups and what discovery publishes. Nothing here starts a
// program, writes to a terminal or installs anything.
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { runtimeVersion, type RuntimeUpdate } from "@bosun/identity";
import { ProtocolError, type RuntimeUpdateChecksSnapshot } from "@bosun/protocol";
import type { QuarantineState } from "../adapters/agy/quarantine.ts";
import { type BosunPaths, type Env, userHome } from "../config.ts";
import { defaultExtraCandidates, defaultExtraDirs } from "../runtimes.ts";
import { descriptor, descriptors, isActiveRuntime, type RuntimeId } from "../runtimes/registry.ts";
import type { BrokerFetch } from "../secrets/public-https.ts";
import { type ArtifactKey, UpdateChecks } from "./checks.ts";
import {
  classify, commandBlock, type Detection, type DetectHost, type InstalledCli, sourceEligible, type SystemRoots, updatesDisabled,
} from "./detect.ts";
import { hostFs, type UpdateFs } from "./host-fs.ts";
import { RuntimeUpdateSetting, type UpdateSettingState } from "./setting.ts";
import type { RuntimeUpdateFields } from "./sources.ts";
import { runtimeUpdateStatus } from "./status.ts";

/** What a daemon knows about its machine for the checks. Everything optional is a test seam. */
export interface RuntimeUpdatesHost {
  /** The login environment discovery uses. */
  env: Env;
  /** For a runtime discovered with the daemon's own environment instead (descriptor `loginShellEnv`). */
  daemonEnv?: Env;
  /** `runtimeUpdateChecks` in `config.json` turned checks off. */
  localOff: boolean;
  quarantine?: (version: string) => QuarantineState;
  fetch?: BrokerFetch;
  timeoutMs?: number;
  random?: () => number;
  schedule?: (tick: () => void, ms: number) => () => void;
  fs?: UpdateFs;
  rows?: Record<RuntimeId, RuntimeUpdateFields>;
  brewPrefixes?: readonly string[];
  brewSystemEnv?: string;
  systemRoots?: SystemRoots;
  appCandidates?: readonly string[];
  /** Discovery's search order after `PATH`. */
  extraDirs?: (env: Env) => readonly string[];
  candidates?: (env: Env) => Partial<Record<RuntimeId, readonly string[]>>;
}

export interface UpdatableRuntime {
  id: RuntimeId;
  installed: boolean;
  path: string | null;
  version: string | null;
}

export interface RuntimeUpdatesOptions {
  host: RuntimeUpdatesHost;
  db: Database;
  paths: BosunPaths;
  account: string;
  machine: string;
  now: () => number;
  runtimes: () => readonly UpdatableRuntime[];
  projectRoots: () => readonly string[];
  /** A lookup finished: publish what it changed. */
  changed: () => void;
  log: (line: string) => void;
}

export interface RuntimeUpdatePublication {
  checks?: RuntimeUpdateChecksSnapshot;
  updates: ReadonlyMap<string, RuntimeUpdate>;
}

/** Where the desktop apps that bundle a CLI install it, system-wide and under `home`. */
const bundled = (home: string) => descriptors().flatMap(entry => entry.update.updates.flatMap(row =>
  "bundle" in row.artifact ? [row.artifact.bundle, join(home, row.artifact.bundle)] : []));

const brewPrefixes = (env: Env) =>
  ["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew", join(userHome(env), ".linuxbrew")];

export class RuntimeUpdates {
  private readonly setting: RuntimeUpdateSetting;
  private readonly checks: UpdateChecks | undefined;
  private readonly rows: Record<RuntimeId, RuntimeUpdateFields>;
  /** The search directories after `PATH`, read again with each discovery refresh rather than during detection. */
  private extraDirs = new Map<Env, readonly string[]>();

  constructor(private readonly options: RuntimeUpdatesOptions) {
    const { db, account, machine, now, host } = options;
    this.rows = host.rows ?? Object.fromEntries(descriptors().map(entry => [entry.id, entry.update])) as
      Record<RuntimeId, RuntimeUpdateFields>;
    this.setting = new RuntimeUpdateSetting(db, options.paths, account, machine);
    try {
      this.checks = new UpdateChecks({
        db, account, machine, now, changed: options.changed, log: options.log,
        generation: () => this.effective()?.generation, wanted: () => this.wanted(),
        ...(host.fetch && { fetch: host.fetch }), ...(host.random && { random: host.random }),
        ...(host.schedule && { schedule: host.schedule }), ...(host.timeoutMs && { timeoutMs: host.timeoutMs }),
      });
      // Checks that are not effective keep no version, from before the first publication on.
      const state = this.saved();
      if (host.localOff || state?.enabled === false) {
        db.transaction(() => {
          this.setting.fence();
          this.checks!.purge();
        }).immediate();
      }
    } catch {
      options.log("runtime-update-checks storage unavailable");
    }
  }

  private saved(): UpdateSettingState | undefined {
    try {
      return this.setting.read();
    } catch {
      return;
    }
  }

  private effective(): UpdateSettingState | undefined {
    const state = this.saved();
    return state?.enabled && !this.options.host.localOff ? state : undefined;
  }

  private searchDirs(env: Env): readonly string[] {
    let dirs = this.extraDirs.get(env);
    if (!dirs) this.extraDirs.set(env, dirs = (this.options.host.extraDirs ?? defaultExtraDirs)(env));
    return dirs;
  }

  private detectHost(id: RuntimeId, projectRoots: readonly string[]): DetectHost {
    const { host } = this.options;
    const env = descriptor(id)?.loginShellEnv === false ? host.daemonEnv ?? host.env : host.env;
    const home = userHome(env);
    const prefixes = host.brewPrefixes ?? brewPrefixes(env);
    return {
      env, fs: host.fs ?? hostFs, brewPrefixes: prefixes,
      brewSystemEnv: host.brewSystemEnv ?? "/etc/homebrew/brew.env",
      systemRoots: host.systemRoots ?? {
        include: ["/usr/", "/bin/", "/sbin/", "/snap/", "/opt/"],
        exclude: ["/usr/local/", ...prefixes.map(prefix => `${prefix}/`)],
      },
      appCandidates: host.appCandidates ?? bundled(home),
      extraDirs: this.searchDirs(env),
      candidates: (host.candidates ?? defaultExtraCandidates)(env)[id] ?? [],
      projectRoots,
    };
  }

  /** Every installed active V1 runtime with its classification as of now. */
  private installations(): { id: RuntimeId; version: string | null; cli: InstalledCli; host: DetectHost; detection: Detection }[] {
    const projectRoots = this.options.projectRoots();
    return this.options.runtimes().flatMap(runtime => {
      if (!isActiveRuntime(runtime.id)) return [];
      const command = descriptor(runtime.id)?.binary.command;
      if (!runtime.installed || !runtime.path || !command) return [];
      try {
        const cli = { command, path: runtime.path, version: runtime.version };
        const host = this.detectHost(runtime.id, projectRoots);
        return [{ id: runtime.id, version: runtime.version, cli, host, detection: classify(this.rows[runtime.id], cli, host) }];
      } catch {
        return [];
      }
    });
  }

  private artifact({ source, row }: { source: ArtifactKey["source"]; row: Detection["row"] }): ArtifactKey | undefined {
    if (!row?.channel) return;
    const artifact = "npm" in row.artifact ? row.artifact.npm : "cask" in row.artifact ? row.artifact.cask : undefined;
    return artifact ? { source, artifact, channel: row.channel } : undefined;
  }

  private key(detection: Detection): ArtifactKey | undefined {
    const lookup = detection.row?.lookup;
    return lookup === "npm_dist_tags" ? this.artifact({ source: "npm", row: detection.row })
      : lookup === "homebrew_api" ? this.artifact({ source: "homebrew", row: detection.row }) : undefined;
  }

  private wanted(): ArtifactKey[] {
    return this.installations().flatMap(({ host, detection }) => {
      const key = this.key(detection);
      return key && sourceEligible(detection, host) ? [key] : [];
    });
  }

  /** One synchronous reading of the setting, its generation and the cache. */
  publication(): RuntimeUpdatePublication {
    const updates = new Map<string, RuntimeUpdate>();
    const state = this.saved();
    if (!state || !this.checks) return { updates };
    const { localOff, quarantine } = this.options.host;
    const checks = { v: 1 as const, enabled: state.enabled, revision: state.revision, localOff };
    if (!state.enabled || localOff) return { checks, updates };
    for (const { id, version, cli, host, detection } of this.installations()) {
      try {
        const fields = this.rows[id];
        const key = this.key(detection);
        const update = runtimeUpdateStatus({
          runtime: id, version: runtimeVersion(version), fields, detection, now: this.options.now(),
          eligible: !!key && sourceEligible(detection, host),
          block: () => commandBlock(cli, detection, host),
          disabled: updatesDisabled(fields, host.env),
          cached: key && this.checks.cached(key),
          // Without a quarantining runtime's records nothing is offered.
          ...(fields.quarantines && { quarantine: this.options.host.quarantine ?? (() => "quarantined" as const) }),
        });
        if (update) updates.set(id, update);
      } catch {
        // One unreadable installation leaves the others published.
      }
    }
    return { checks, updates };
  }

  /** Within the caller's durable transaction; `applied` follows the commit. Returns whether the value changed. */
  set(enabled: boolean, ifRevision: number): boolean {
    if (!this.checks) throw new ProtocolError("unavailable", "Runtime update checks are unavailable");
    const changed = this.setting.set(enabled, ifRevision);
    if (changed && !enabled) this.checks.purge();
    return changed;
  }

  /** The committed value takes effect: lookups in flight are aborted, then restarted only when checks are on. */
  applied(): void {
    const state = this.saved();
    if (state) this.options.log(`runtime-update-checks set enabled=${state.enabled} revision=${state.revision}`);
    this.checks?.stop();
    this.start();
  }

  start(): void {
    if (this.effective()) this.checks?.start();
  }

  stop(): void {
    this.checks?.stop();
  }

  /** Discovery refreshed: read the search order again and send whatever is due. */
  refresh(): Promise<void> {
    this.extraDirs.clear();
    return this.checks?.tick() ?? Promise.resolve();
  }
}
