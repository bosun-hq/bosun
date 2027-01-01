#!/usr/bin/env bun
/**
 * Decides which CI jobs a pull request needs, from the files it changes.
 *
 *   bun scripts/ci-scope.ts             in CI, on the merge commit of a pull request; writes to GITHUB_OUTPUT
 *   bun scripts/ci-scope.ts FILE...     prints the jobs that a change of these files needs
 *
 * Pushes to main and manual runs run every job. So does a change that no rule here knows. The `test` job always runs:
 * it has the type check and the tests that are quick or read files from the whole repository.
 */
import { appendFileSync } from "node:fs";

/** What each job reads. An entry is a file, or a directory with everything in it. */
export const lanes = {
  // A test compares the policy for the pages of artifacts with the ones in the apps for macOS and iOS.
  "web": ["apps/web", "packages", "apps/desktop/crates/bosun-desktop/src/web_host.rs", "apps/ios/Sources/PageAssets.swift"],
  "daemon-tests": ["apps/bosund", "apps/api", "apps/client", "packages"],
  "api-tests": ["apps/api", "apps/relay", "apps/client", "packages"],
  // Several API and relay processes on real PostgreSQL, PgBouncer and Redis servers.
  "replica-tests": ["apps/api", "apps/relay", "apps/bosund", "packages", "tests/integration/replicas", "tests/integration/web-session.ts"],
  // These three start daemons, relays and clients together. The second needs the Rust daemon, and the third also the
  // desktop client and the built page.
  "integration-tests": [
    "tests/integration", "apps/bosund", "apps/api", "apps/relay", "apps/client", "packages", "crates/bosund", "scripts/acceptance",
    "scripts/bosund-artifact.ts", "scripts/build-bosund.ts", "scripts/local-blob-store.ts", "scripts/macos-signing.ts",
    "scripts/release-tools.ts",
  ],
  "rust-daemon-tests": [
    "tests/integration", "crates/bosund", "apps/desktop", "apps/web", "apps/bosund", "apps/api", "apps/relay", "apps/client", "packages",
    "scripts/local-blob-store.ts",
  ],
  "desktop-sync-tests": ["tests/integration", "apps/desktop", "apps/web", "apps/bosund", "apps/api", "apps/relay", "crates/bosund", "packages"],
  "bosund-rust": ["crates/bosund", "apps/bosund/package.json", "apps/bosund/src/native-history/fixtures", "packages"],
  "bosund-macos": ["crates/bosund", "apps/bosund/package.json", "apps/bosund/src/native-history/fixtures", "packages"],
  // One test starts the TypeScript daemon.
  "desktop-rust": ["apps/desktop", "apps/bosund", "packages"],
  "ios-app": [
    "apps/ios", "apps/web", "packages", "apps/client/nsh.json", "apps/client/assets/brand",
    "scripts/app-icons.ts", "scripts/build-ios-app.ts", "scripts/package-ios-release.py",
    "scripts/test_package_ios_release.py", ".github/scripts/test-ios-app.sh", ".github/scripts/install-xcodegen.sh",
  ],
} as const;
export type Lane = keyof typeof lanes;
const allLanes = Object.keys(lanes) as Lane[];

/** A change here can affect any job. */
const shared = [
  "package.json", "bun.lock", "bunfig.toml", "tsconfig.base.json", ".gitignore",
  "scripts/ci-scope.ts", ".github/workflows/ci.yml", ".github/scripts/install-rust.sh",
];

/** Read by the `test` job, by other workflows, or by nobody. */
const elsewhere = [
  ".github", "apps/client", "apps/relay", "assets", "deploy", "docs", "scripts", "skills", "tests", "LICENSE",
];

const within = (file: string, paths: readonly string[]) => paths.some(path => file === path || file.startsWith(`${path}/`));

export function selectLanes(files: readonly string[]): Lane[] {
  const known = (file: string) => file.endsWith(".md") || within(file, elsewhere) || allLanes.some(lane => within(file, lanes[lane]));
  if (files.length === 0 || files.some(file => within(file, shared) || !known(file))) return allLanes;
  return allLanes.filter(lane => files.some(file => !file.endsWith(".md") && within(file, lanes[lane])));
}

const desktopSync = /^tests\/integration\/desktop-(mobile-sync|reinstall|rust-relay|sign-in|website-publish)-live\.test\.ts$/;

const rustDaemon = /^tests\/integration\/(rust-daemon-[a-z-]+|desktop-rust-(direct|invite|snapshots))\.test\.ts$/;

/** The job that runs a `bun test` file. */
export function laneOfTest(file: string): Lane | "test" {
  if (file.startsWith("apps/bosund/")) return "daemon-tests";
  if (within(file, ["apps/api", "apps/relay"])) return "api-tests";
  if (within(file, ["packages/cluster", "tests/integration/replicas"])) return "replica-tests";
  if (desktopSync.test(file)) return "desktop-sync-tests";
  if (rustDaemon.test(file)) return "rust-daemon-tests";
  if (file.startsWith("tests/integration/")) return "integration-tests";
  return "test";
}

/** The files that `bun test` runs: bunfig.toml leaves the same ones out. */
export async function bunTestFiles(): Promise<string[]> {
  const files = (await Bun.$`git ls-files -- '*.test.ts' '*.test.tsx'`.text()).trim().split("\n");
  return files.filter(file => !within(file, ["apps/client", "apps/web", "tests/client-local-store"]));
}

/** Changed files of a pull request, whose merge commit has the base branch as its first parent. */
async function changedFiles(): Promise<string[]> {
  // Without rename detection a moved file counts at its old path too.
  return (await Bun.$`git diff --name-only --no-renames -z HEAD^1 HEAD`.text()).split("\0").filter(Boolean);
}

if (import.meta.main) {
  const [first, ...rest] = Bun.argv.slice(2);
  if (first === "--tests") {
    // For CI: the test files of one job, as arguments for `bun test`.
    const files = (await bunTestFiles()).filter(file => laneOfTest(file) === rest[0]);
    if (files.length === 0) throw new Error(`No tests belong to ${rest[0]}.`);
    console.log(files.map(file => `./${file}`).join("\n"));
  } else {
    const pullRequest = process.env.GITHUB_EVENT_NAME === "pull_request";
    const files = first ? [first, ...rest] : pullRequest ? await changedFiles() : [];
    const selected = selectLanes(files);
    const report = allLanes.map(lane => `${selected.includes(lane) ? "run " : "skip"} ${lane}`).join("\n");
    console.log(`${files.length} changed files\n${report}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `lanes=${JSON.stringify(selected)}\n`);
  }
}
