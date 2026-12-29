// Node's fs API copies an explicit list of artifacts into the release directory.
import { chmodSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { VERSION as daemonVersion } from "../apps/bosund/src/version";
import { sha256 } from "./bosund-artifact";
import { releaseDirectory } from "./package-bosund";
import { clientVersion, command, git, repo, requireFile, stageOutput, stableTag } from "./release-tools";

const DEFAULT_INSTALLER_ACCOUNT_URL = "https://relay.bosun.sh";

function renderInstallScript(template: string, values: Record<string, string>): string {
  for (const name of Object.keys(values)) {
    const marker = `@${name}@`;
    if (!template.includes(marker) || template.indexOf(marker) !== template.lastIndexOf(marker)) {
      throw new Error(`Installer template must contain exactly one ${marker} marker.`);
    }
  }
  const rendered = template.replace(/@(BOSUN_[A-Z_0-9]+)@/g, (_, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`Unexpected installer template marker: ${name}`);
    if (name === "BOSUN_RELEASE_PUBLIC_KEY") return value;
    return value.replaceAll("'", "'\"'\"'");
  });
  if (rendered.includes("@BOSUN_")) {
    throw new Error("Installer template left an unreplaced @BOSUN_ marker.");
  }
  return rendered;
}

export function checkReleaseTag(tag: string): string {
  if (!stableTag.test(tag)) throw new Error("Expected a stable release tag vMAJOR.MINOR.PATCH.");
  if (tag !== `v${clientVersion}` || tag !== `v${daemonVersion}`) {
    throw new Error(`Tag ${tag} must match client (${clientVersion}) and daemon (${daemonVersion}) versions.`);
  }
  const head = git(["rev-parse", "HEAD"]);
  if (git(["rev-parse", "--verify", `refs/tags/${tag}^{commit}`]) !== head) {
    throw new Error("The release tag does not resolve to the checked-out commit.");
  }
  if (!git(["rev-list", "--first-parent", "refs/remotes/origin/main"]).split("\n").includes(head)) {
    throw new Error("Tag must point to a commit on the origin/main release line.");
  }
  return head;
}

export async function checksumManifest(directory: string, assets: string[]): Promise<string> {
  const lines = await Promise.all([...assets].sort().map(async (name) => {
    const path = join(directory, name);
    requireFile(path);
    return `${await sha256(path)}  ${name}\n`;
  }));
  return lines.join("");
}

function escapeSubject(subject: string): string {
  return subject.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll("@", "&#64;").replace(/[\\`*_\[\]]/g, "\\$&");
}

export function releaseNotes(tag: string, head: string, repository: string, cwd = repo): string {
  const base = `https://github.com/${repository}`;
  const parent = git(["show", "-s", "--format=%P", head], cwd).split(" ")[0];
  const tags = git(["tag", "--list", "v*"], cwd).split("\n").filter((item) => stableTag.test(item));
  const candidate = parent && tags.length ? git([
    "describe", "--tags", "--abbrev=0", "--first-parent", "--always",
    ...tags.map((item) => `--match=${item}`), parent,
  ], cwd) : "";
  const previous = stableTag.test(candidate) ? candidate : "";
  const range = previous ? `${previous}..${head}` : head;
  const commits = git(["log", "--first-parent", "--format=%H%x09%s", range], cwd).split("\n").filter(Boolean);
  const changes = commits.map((line) => {
    const separator = line.indexOf("\t");
    const sha = line.slice(0, separator);
    return `- ${escapeSubject(line.slice(separator + 1))} ([${sha.slice(0, 8)}](${base}/commit/${sha}))`;
  });
  return [
    `# Bosun ${tag}`,
    "",
    `Source commit: [${head}](${base}/commit/${head})`,
    ...(previous ? [`[Compare ${previous} and ${tag}](${base}/compare/${previous}...${tag})`] : []),
    "",
    "## Downloads",
    "",
    "- macOS Apple Silicon desktop ZIP and Homebrew cask (Developer ID signed and notarized)",
    "- Ubuntu 24.04 x86-64 desktop app (.deb and portable tarball)",
    "- Daemon and CLI for macOS Apple Silicon and Linux x86-64, with a Homebrew formula and verified `install.sh`",
    "",
    "Verify downloads with `shasum -a 256 -c SHA256SUMS`.",
    "",
    "## Changes",
    "",
    ...changes,
    "",
  ].join("\n");
}

async function reachableDistributionDirectory(value: string, tag: string, repository: string): Promise<URL> {
  const base = releaseDirectory(value);
  const pathname = base.pathname.replace(/\/+$/, "");
  const segment = decodeURIComponent(pathname.split("/").at(-1) ?? "");
  if (stableTag.test(segment) || segment.includes("/") || segment.includes("\\")) {
    throw new Error("The distribution base URL must be the parent of the versioned directories.");
  }
  base.pathname = `${pathname}/`;
  const url = new URL(`${tag}/`, base);
  let probe = url;
  if (base.hostname === "github.com") {
    const root = `https://github.com/${repository}/releases`;
    if (base.href !== `${root}/download/`) {
      throw new Error(`Expected the current repository's GitHub Releases URL: ${root}/download/`);
    }
    // GitHub serves individual assets but has no index at /download/<tag>/.
    // The public tag page exists before the approved files are uploaded.
    probe = new URL(`${root}/tag/${tag}`);
  }
  const response = await fetch(probe, {
    method: "HEAD",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!response?.ok) {
    const target = probe === url ? "distribution directory" : "GitHub tag page";
    throw new Error(`The ${target} must answer an unauthenticated HTTPS HEAD request with a 2xx status.`);
  }
  return url;
}

// The tag workflow supplies the uploaded artifacts by ID after the build and signing jobs succeed.
export async function stageRelease(
  tag: string, repository: string, distributionBaseUrl: string, input: string, output: string,
): Promise<void> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error("Expected GitHub owner/repo.");
  const head = checkReleaseTag(tag);
  const distribution = await reachableDistributionDirectory(distributionBaseUrl, tag, repository);
  const version = clientVersion;
  const macosZip = `bosun-client-${version}-macos-arm64.zip`;
  const clientAssets = [
    ["macos", macosZip],
    ["linux", `bosun-client-${version}-linux-x64.deb`],
    ["linux", `bosun-client-${version}-linux-x64.tar.gz`],
  ] as const;
  const daemonAssets = [`bosun-${version}-darwin-arm64.tar.gz`, `bosun-${version}-linux-x64.tar.gz`, "bosun.rb"];

  await stageOutput(output, async (staging) => {
    for (const [platform, asset] of clientAssets) {
      const path = join(input, platform, asset);
      requireFile(path);
      copyFileSync(path, join(staging, asset));
    }
    const daemon = join(staging, "daemon");
    command([process.execPath, join(repo, "scripts/package-bosund.ts"),
      "--release-url", distribution.href,
      "--input-dir", join(input, "daemons"), "--output", daemon]);
    for (const asset of daemonAssets) copyFileSync(join(daemon, asset), join(staging, asset));
    rmSync(daemon, { recursive: true });

    const cask = "bosun-desktop.rb";
    await Bun.write(join(staging, cask), [
      'cask "bosun-desktop" do',
      `  version "${version}"`,
      `  sha256 "${await sha256(join(staging, macosZip))}"`,
      "",
      `  url ${JSON.stringify(new URL(macosZip, distribution).href)}`,
      '  name "Bosun"',
      '  desc "End-to-end encrypted native agent chat"',
      `  homepage "https://github.com/${repository}"`,
      "",
      "  depends_on arch: :arm64",
      '  app "Bosun.app"',
      "end",
      "",
    ].join("\n"));

    const linuxArchive = `bosun-${version}-linux-x64.tar.gz`;
    const darwinArchive = `bosun-${version}-darwin-arm64.tar.gz`;
    const installer = "install.sh";
    const installerTemplate = await Bun.file(join(repo, "scripts/install-machine-cli.sh")).text();
    const installerPath = join(staging, installer);
    await Bun.write(installerPath, renderInstallScript(installerTemplate, {
      BOSUN_RELEASE_URL: distribution.href,
      BOSUN_ACCOUNT_URL: DEFAULT_INSTALLER_ACCOUNT_URL,
      BOSUN_LINUX_X64_ARCHIVE: linuxArchive,
      BOSUN_LINUX_X64_SHA256: await sha256(join(staging, linuxArchive)),
      BOSUN_DARWIN_ARM64_ARCHIVE: darwinArchive,
      BOSUN_DARWIN_ARM64_SHA256: await sha256(join(staging, darwinArchive)),
      BOSUN_REQUIRE_SIGNATURE: "0",
      BOSUN_RELEASE_PUBLIC_KEY: "",
    }));
    chmodSync(installerPath, 0o755);

    const notes = "RELEASE_NOTES.md";
    await Bun.write(join(staging, notes), releaseNotes(tag, head, repository));
    const assets = [...clientAssets.map(([, asset]) => asset), ...daemonAssets, cask, installer, notes];
    await Bun.write(join(staging, "SHA256SUMS"), await checksumManifest(staging, assets));
  });
}

if (import.meta.main) {
  const [operation, tag, ...extra] = process.argv.slice(2);
  if (operation !== "check" || !tag || extra.length) throw new Error("Usage: bun scripts/stage-release.ts check <tag>");
  console.log(checkReleaseTag(tag));
}
