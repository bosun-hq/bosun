/**
 * Shared machine onboarding helpers restoring the original `sponsor_invite`
 * (`apps/client/src/enrollment/pairing.ts` `machineInviteCommand` + `inviteMachine`)
 * and verified CLI installer configuration (`linux-x64` + `darwin-arm64`).
 */

export type MachineCliPlatform = "linux-x64" | "darwin-arm64";

export interface MachineCliPlatformInfo {
  readonly id: MachineCliPlatform;
  readonly osLabel: string;
  readonly archLabel: string;
  readonly shortLabel: string;
  readonly serviceHint: string;
}

export const MACHINE_CLI_PLATFORMS: readonly MachineCliPlatformInfo[] = [
  {
    id: "linux-x64",
    osLabel: "Linux",
    archLabel: "x86_64",
    shortLabel: "Linux (x86_64)",
    serviceHint: "自动配置 systemd 用户后台服务（无需登录会话即可运行）",
  },
  {
    id: "darwin-arm64",
    osLabel: "macOS",
    archLabel: "Apple Silicon (arm64)",
    shortLabel: "macOS (arm64)",
    serviceHint: "自动配置 launchd 用户后台服务，适用于 M 系列 Mac",
  },
] as const;

export interface MachineCliReleaseConfig {
  /** Verified HTTPS release directory URL ending in `/`, e.g. `https://github.com/<org>/<repo>/releases/download/<tag>/`. */
  readonly releaseUrl: string;
  /** Semantic / prerelease version embedded in archive filenames `bosun-<version>-<target>.tar.gz`. */
  readonly version: string;
}

/**
 * Optional build-time CLI release configuration injected by `apps/web/vite.config.ts`
 * ONLY when `VITE_BOSUN_CLI_RELEASE_URL` is explicitly configured.
 * Kept strictly `null` otherwise so no placeholder or fake download host is ever shown.
 */
export const BOSUN_CLI_RELEASE: MachineCliReleaseConfig | null = null;

/** Official public Homebrew tap and formula/cask identifiers (`bosun-hq/homebrew-tap`). */
export const BOSUN_HOMEBREW_TAP = "bosun-hq/tap";
export const BOSUN_HOMEBREW_FORMULA = `${BOSUN_HOMEBREW_TAP}/bosun`;
export const BOSUN_HOMEBREW_CASK = `${BOSUN_HOMEBREW_TAP}/bosun-desktop`;
export const BOSUN_HOMEBREW_TAP_URL = "https://github.com/bosun-hq/homebrew-tap";
export const BOSUN_RELEASES_URL = "https://github.com/bosun-hq/bosun/releases";
export const BOSUN_LATEST_INSTALLER_URL =
  "https://github.com/bosun-hq/bosun/releases/latest/download/install.sh";

const INVITE_HOST = /^[a-z0-9.:[\]-]+$/i;
const INVITE_LOCATOR = /^[A-Za-z0-9_-]{22}$/;
const RELEASE_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
const RELEASE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.]+)?$/;
const RELEASE_SEGMENT = /^[A-Za-z0-9._~+-]+$/;

/**
 * Validates a credential-free HTTPS release directory URL (such as a GitHub Releases
 * download prefix `https://github.com/<owner>/<repo>/releases/download/<tag>/`),
 * rejecting control characters, whitespace, credentials, queries, fragments, or path traversal.
 */
export function validateCliReleaseUrl(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: must not contain control characters");
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[\u0000-\u0020\u007f\\@?#"'`$&;|<>()]/.test(trimmed)) {
    throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: contains disallowed URL or shell characters");
  }
  if (!/^https:\/\//i.test(trimmed)) {
    throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: must use https://");
  }
  const rawAfterScheme = trimmed.slice("https://".length);
  const slashIdx = rawAfterScheme.indexOf("/");
  if (slashIdx >= 0) {
    const rawPath = rawAfterScheme.slice(slashIdx);
    for (const seg of rawPath.split("/").filter(Boolean)) {
      if (seg === "." || seg === ".." || !RELEASE_SEGMENT.test(seg)) {
        throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: invalid path segment");
      }
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: malformed URL");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !parsed.hostname ||
    !RELEASE_HOST.test(parsed.hostname)
  ) {
    throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: expected credential-free https:// directory URL");
  }
  const normalizedPath = parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`;
  const segments = normalizedPath.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === ".." || !RELEASE_SEGMENT.test(seg)) {
      throw new Error("Invalid VITE_BOSUN_CLI_RELEASE_URL: invalid path segment");
    }
  }
  return `${parsed.origin}${normalizedPath}`;
}

export function validateCliReleaseVersion(raw: string | undefined, fallback = "0.1.7"): string {
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!RELEASE_VERSION.test(trimmed)) {
    throw new Error("Invalid VITE_BOSUN_CLI_VERSION: expected semver (e.g. 0.1.4 or 0.1.4-beta.1)");
  }
  return trimmed;
}

/**
 * Exact restoration of `origin/main` `apps/client/src/enrollment/pairing.ts` `machineInviteCommand`.
 * Builds the direct one-time `sponsor_invite` CLI command without placing any secrets in the URL
 * or shell arguments (`locator` is only the single-use 16-byte rendezvous room ID; E2EE CPace +
 * 6-digit SAS verification + explicit sponsor approval happen inside the channel).
 */
export function machineInviteCommand(locator: string, socketUrl: string): string | null {
  let relay: URL;
  try {
    relay = new URL(socketUrl);
  } catch {
    return null;
  }
  if (relay.pathname !== "/ws" || !INVITE_HOST.test(relay.hostname) || !INVITE_LOCATOR.test(locator)) {
    return null;
  }
  const httpOrigin =
    relay.protocol === "wss:"
      ? `https://${relay.host}`
      : relay.protocol === "ws:"
        ? `http://${relay.host}`
        : null;
  if (!httpOrigin) return null;
  return `bosun join --invite ${locator} --relay '${relay.origin}'`;
}

export interface MachinePlatformDownloads {
  readonly platform: MachineCliPlatform;
  readonly archiveName: string;
  readonly archiveUrl: string;
  readonly checksumsUrl: string;
  readonly installerUrl: string;
  readonly installCommand: string;
}

/** Returns verified direct download URLs and install command for the chosen platform, or `null` when unhosted. */
export function machinePlatformDownloads(
  release: MachineCliReleaseConfig | null,
  platform: MachineCliPlatform,
): MachinePlatformDownloads | null {
  if (!release) return null;
  let baseUrl: string | null;
  try {
    baseUrl = validateCliReleaseUrl(release.releaseUrl);
  } catch {
    return null;
  }
  if (!baseUrl || !RELEASE_VERSION.test(release.version)) return null;
  const archiveName = `bosun-${release.version}-${platform}.tar.gz`;
  const installerUrl = `${baseUrl}install.sh`;
  return {
    platform,
    archiveName,
    archiveUrl: `${baseUrl}${archiveName}`,
    checksumsUrl: `${baseUrl}SHA256SUMS`,
    installerUrl,
    installCommand: `(tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && curl -fsSL --proto '=https' --proto-redir '=https' '${installerUrl}' -o "$tmp" && sh "$tmp" --skip-join)`,
  };
}

/**
 * Builds the copyable one-time install + join command when a verified release directory is
 * configured. Downloads `install.sh` to a temp file and checks `curl` exit status before running
 * `sh` so any network/HTTP error stops the chain immediately.
 * Returns `null` when no release directory is provisioned (never fabricates a placeholder host).
 */
export function buildMachineInstallAndJoinCommand(
  release: MachineCliReleaseConfig | null,
  inviteCommand: string | null,
): string | null {
  if (!release || !inviteCommand || !inviteCommand.startsWith("bosun join ")) return null;
  const downloads = machinePlatformDownloads(release, "linux-x64");
  if (!downloads) return null;
  return `${downloads.installCommand} && ~/.local/bin/${inviteCommand}`;
}

/**
 * Builds the copyable one-time Homebrew install + join + background service registration command
 * backed by the public `bosun-hq/homebrew-tap` formula (`darwin-arm64` and `linux-x64`).
 * Pins the service executable to Homebrew's stable `opt` path so `brew upgrade` keeps it working.
 */
export function buildMachineHomebrewJoinCommand(
  inviteCommand: string | null,
  platform: MachineCliPlatform,
): string | null {
  if (!inviteCommand || !inviteCommand.startsWith("bosun join ") || /[\u0000-\u001f\u007f]/.test(inviteCommand)) {
    return null;
  }
  const serviceFlags = platform === "linux-x64" ? " --headless" : "";
  return `brew install ${BOSUN_HOMEBREW_FORMULA} && ${inviteCommand} && bosun service install${serviceFlags} --bin "$(brew --prefix bosun)/bin/bosun"`;
}

/**
 * Builds the copyable one-time curl install + join command using the verified release `install.sh`
 * (`darwin-arm64` and `linux-x64`). Downloads to a temp file and checks `curl` exit status before
 * executing `sh`, verifying the pinned SHA-256 archive checksum inside `install.sh`.
 */
export function buildMachineCurlJoinCommand(
  inviteCommand: string | null,
  installerUrl = BOSUN_LATEST_INSTALLER_URL,
): string | null {
  if (!inviteCommand || !inviteCommand.startsWith("bosun join ") || /[\u0000-\u001f\u007f]/.test(inviteCommand)) {
    return null;
  }
  if (!installerUrl.endsWith("/install.sh")) return null;
  let baseUrl: string | null;
  try {
    baseUrl = validateCliReleaseUrl(installerUrl.slice(0, -"install.sh".length));
  } catch {
    return null;
  }
  if (!baseUrl) return null;
  const safeInstallerUrl = `${baseUrl}install.sh`;
  return `(tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && curl -fsSL --proto '=https' --proto-redir '=https' '${safeInstallerUrl}' -o "$tmp" && sh "$tmp" --skip-join) && ~/.local/bin/${inviteCommand}`;
}

export function formatInviteCountdown(expiresAtMs: number, nowMs = Date.now()): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000));
  if (remainingSec <= 0) return "已过期";
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}
