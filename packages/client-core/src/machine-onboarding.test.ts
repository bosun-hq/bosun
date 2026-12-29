import { describe, expect, test } from "bun:test";
import {
  BOSUN_CLI_RELEASE,
  BOSUN_HOMEBREW_FORMULA,
  BOSUN_LATEST_INSTALLER_URL,
  buildMachineCurlJoinCommand,
  buildMachineHomebrewJoinCommand,
  buildMachineInstallAndJoinCommand,
  formatInviteCountdown,
  MACHINE_CLI_PLATFORMS,
  machineInviteCommand,
  machinePlatformDownloads,
  validateCliReleaseUrl,
  validateCliReleaseVersion,
} from "./machine-onboarding.ts";

describe("machine-onboarding helpers", () => {
  test("exposes only actually supported platforms and keeps default release null", () => {
    expect(MACHINE_CLI_PLATFORMS.map(p => p.id)).toEqual(["linux-x64", "darwin-arm64"]);
    expect(BOSUN_CLI_RELEASE).toBeNull();
  });

  test("machineInviteCommand matches origin/main sponsor_invite format and rejects unsafe inputs", () => {
    const validLocator = "AbCdEfGhIjKlMnOpQrStUv";
    expect(machineInviteCommand(validLocator, "wss://relay.bosun.test/ws")).toBe(
      `bosun join --invite ${validLocator} --relay 'wss://relay.bosun.test'`,
    );
    expect(machineInviteCommand(validLocator, "ws://127.0.0.1:8787/ws")).toBe(
      `bosun join --invite ${validLocator} --relay 'ws://127.0.0.1:8787'`,
    );
    expect(machineInviteCommand("too-short", "wss://relay.bosun.test/ws")).toBeNull();
    expect(machineInviteCommand(validLocator, "https://relay.bosun.test/ws")).toBeNull();
    expect(machineInviteCommand(validLocator, "wss://relay.bosun.test/other")).toBeNull();
  });

  test("validateCliReleaseUrl normalizes valid HTTPS release prefixes and rejects unsafe inputs", () => {
    expect(validateCliReleaseUrl(undefined)).toBeNull();
    expect(validateCliReleaseUrl("   ")).toBeNull();
    expect(validateCliReleaseUrl("https://github.com/bosun-dev/bosun/releases/download/v0.1.4-beta.1")).toBe(
      "https://github.com/bosun-dev/bosun/releases/download/v0.1.4-beta.1/",
    );
    expect(() => validateCliReleaseUrl("http://example.com/releases/")).toThrow();
    expect(() => validateCliReleaseUrl("https://user:pass@example.com/releases/")).toThrow();
    expect(() => validateCliReleaseUrl("https://example.com/releases/?foo=bar")).toThrow();
    expect(() => validateCliReleaseUrl("https://example.com/releases/;rm -rf /")).toThrow();
    expect(() => validateCliReleaseUrl("https://example.com/releases/../etc/")).toThrow();
  });

  test("validateCliReleaseVersion validates semver/prerelease strings", () => {
    expect(validateCliReleaseVersion(undefined)).toBe("0.1.7");
    expect(validateCliReleaseVersion("0.1.4-beta.1")).toBe("0.1.4-beta.1");
    expect(() => validateCliReleaseVersion("v0.1.4")).toThrow();
    expect(() => validateCliReleaseVersion("0.1.4;id")).toThrow();
  });

  test("machinePlatformDownloads and buildMachineInstallAndJoinCommand fail closed when unhosted and guard curl failures", () => {
    const inviteCmd = "bosun join --invite AbCdEfGhIjKlMnOpQrStUv --relay 'wss://relay.bosun.test'";
    expect(machinePlatformDownloads(null, "linux-x64")).toBeNull();
    expect(buildMachineInstallAndJoinCommand(null, inviteCmd)).toBeNull();

    const release = {
      releaseUrl: "https://github.com/bosun-dev/bosun/releases/download/v0.1.4-beta.1/",
      version: "0.1.4-beta.1",
    };
    const linux = machinePlatformDownloads(release, "linux-x64");
    const mac = machinePlatformDownloads(release, "darwin-arm64");
    expect(linux?.archiveName).toBe("bosun-0.1.4-beta.1-linux-x64.tar.gz");
    expect(mac?.archiveName).toBe("bosun-0.1.4-beta.1-darwin-arm64.tar.gz");
    expect(linux?.checksumsUrl).toBe("https://github.com/bosun-dev/bosun/releases/download/v0.1.4-beta.1/SHA256SUMS");
    // Must download to temp file & check curl exit code (never piping curl directly into sh).
    expect(linux?.installCommand).not.toContain("| sh");
    expect(linux?.installCommand).toContain("--proto '=https'");
    expect(linux?.installCommand).toContain("&& sh \"$tmp\" --skip-join");

    const combined = buildMachineInstallAndJoinCommand(release, inviteCmd);
    expect(combined).toContain(linux!.installCommand);
    expect(combined).toContain(`&& ~/.local/bin/${inviteCmd}`);
  });

  test("buildMachineHomebrewJoinCommand builds macOS and Linux Homebrew install, join, and service commands", () => {
    const inviteCmd = "bosun join --invite AbCdEfGhIjKlMnOpQrStUv --relay 'wss://relay.bosun.test'";
    expect(buildMachineHomebrewJoinCommand(null, "darwin-arm64")).toBeNull();
    expect(buildMachineHomebrewJoinCommand("echo nope", "darwin-arm64")).toBeNull();
    expect(buildMachineHomebrewJoinCommand(`${inviteCmd}\nrm -rf /`, "darwin-arm64")).toBeNull();

    expect(buildMachineHomebrewJoinCommand(inviteCmd, "darwin-arm64")).toBe(
      `brew install ${BOSUN_HOMEBREW_FORMULA} && ${inviteCmd} && bosun service install --bin "$(brew --prefix bosun)/bin/bosun"`,
    );
    expect(buildMachineHomebrewJoinCommand(inviteCmd, "linux-x64")).toBe(
      `brew install ${BOSUN_HOMEBREW_FORMULA} && ${inviteCmd} && bosun service install --headless --bin "$(brew --prefix bosun)/bin/bosun"`,
    );
  });

  test("buildMachineCurlJoinCommand builds safe temp-file curl install+join command and rejects unsafe URLs", () => {
    const inviteCmd = "bosun join --invite AbCdEfGhIjKlMnOpQrStUv --relay 'wss://relay.bosun.test'";
    expect(buildMachineCurlJoinCommand(null)).toBeNull();
    expect(buildMachineCurlJoinCommand("echo nope")).toBeNull();
    expect(buildMachineCurlJoinCommand(`${inviteCmd}\nrm -rf /`)).toBeNull();
    expect(buildMachineCurlJoinCommand(inviteCmd, "http://example.com/install.sh")).toBeNull();
    expect(buildMachineCurlJoinCommand(inviteCmd, "https://example.com/other.sh")).toBeNull();

    const curlCmd = buildMachineCurlJoinCommand(inviteCmd);
    expect(curlCmd).toBe(
      `(tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && curl -fsSL --proto '=https' --proto-redir '=https' '${BOSUN_LATEST_INSTALLER_URL}' -o "$tmp" && sh "$tmp" --skip-join) && ~/.local/bin/${inviteCmd}`,
    );
    expect(curlCmd).not.toContain("| sh");
  });

  test("formatInviteCountdown formats remaining minutes:seconds and expired state", () => {
    expect(formatInviteCountdown(10_000, 10_000)).toBe("已过期");
    expect(formatInviteCountdown(10_000, 15_000)).toBe("已过期");
    expect(formatInviteCountdown(75_000, 10_000)).toBe("1:05");
    expect(formatInviteCountdown(310_000, 10_000)).toBe("5:00");
  });
});
