import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { bunTestFiles, type Lane, lanes, laneOfTest, onlyBumps, selectLanes, versionFiles } from "./ci-scope";

const root = resolve(import.meta.dir, "..");
const all = Object.keys(lanes) as Lane[];
const read = (file: string) => readFileSync(join(root, file), "utf8");

test("a change runs the jobs that read it", () => {
  expect(selectLanes(["apps/web/src/App.tsx"])).toEqual(["web", "rust-daemon-tests", "desktop-sync-tests", "ios-app"]);
  expect(selectLanes(["crates/bosund/src/engine.rs"])).toEqual(["integration-tests", "rust-daemon-tests", "desktop-sync-tests", "bosund-rust", "bosund-macos"]);
  expect(selectLanes(["apps/desktop/Cargo.lock"])).toEqual(["rust-daemon-tests", "desktop-sync-tests", "desktop-rust"]);
  expect(selectLanes(["apps/ios/project.yml"])).toEqual(["ios-app"]);
  expect(selectLanes(["scripts/package-linux.ts", ".github/workflows/release.yml", "docs/protocol.md"])).toEqual([]);
  expect(selectLanes(["apps/web/README.md", "apps/relay/src/main.ts"])).toEqual(["api-tests", "replica-tests", "integration-tests", "rust-daemon-tests", "desktop-sync-tests"]);
});

test("a change that may matter to every job runs every job", () => {
  for (const file of ["bun.lock", ".github/workflows/ci.yml", "scripts/ci-scope.ts", "apps/new/index.ts", "Makefile"]) {
    expect(selectLanes([file, "apps/ios/project.yml"])).toEqual(all);
  }
  expect(selectLanes([])).toEqual(all);
});

test("a new version alone runs none of the long jobs", () => {
  const release = [...versionFiles, "docs/release-notes.md"];
  expect(selectLanes(release, versionFiles)).toEqual([]);
  expect(selectLanes(release, versionFiles.filter(file => file !== "bun.lock"))).toEqual(all);
  expect(selectLanes([...release, "apps/ios/project.yml"], versionFiles)).toEqual(["ios-app"]);

  const diff = (...lines: string[]) => ["--- a/file", "+++ b/file", ...lines, ""].join("\n");
  const bumps = (file: string, ...lines: string[]) => onlyBumps(diff(...lines), file, "1.2.3", "1.2.4");
  const lock = "apps/desktop/Cargo.lock";
  const own = ["@@ -7 +7 @@ name = \"bosun-desktop\"", "-version = \"1.2.3\"", "+version = \"1.2.4\""];
  expect(bumps(lock, ...own)).toBe(true);
  expect(bumps("apps/web/package.json", "@@ -4 +4 @@", "-  \"version\": \"1.2.3\",", "+  \"version\": \"1.2.4\",")).toBe(true);
  const build = ["@@ -4,2 +4,2 @@", "-  \"version\": \"1.2.3\",", "-  \"build\": 1000,", "+  \"version\": \"1.2.4\",", "+  \"build\": 2000,"];
  expect(bumps("apps/client/nsh.json", ...build)).toBe(true);
  expect(bumps("apps/web/package.json", ...build)).toBe(false);
  // A dependency that moves, comes or goes.
  expect(bumps(lock, ...own, "@@ -20 +20 @@", "-version = \"0.4.0\"", "+version = \"0.4.1\"")).toBe(false);
  expect(bumps(lock, ...own, "@@ -22 +22 @@", "-checksum = \"aa\"", "+checksum = \"bb\"")).toBe(false);
  expect(bumps(lock, ...own, "@@ -30,0 +31 @@", "+ \"serde\",")).toBe(false);
  expect(bumps("apps/web/package.json", "@@ -9 +9 @@", "-    \"react\": \"1.2.3\",", "+    \"react\": \"1.2.4\",")).toBe(false);
  expect(bumps(lock)).toBe(false);
});

test("every version file has the same version", () => {
  const { version } = JSON.parse(read("apps/client/nsh.json")) as { version: string };
  const found: Record<string, string | undefined> = {};
  for (const file of versionFiles) {
    if (file === "bun.lock") {
      for (const app of ["apps/bosund", "apps/web"]) {
        found[`${file} ${app}`] = new RegExp(`"${app}": \\{\\s*"name": "[^"]+",\\s*"version": "([^"]+)"`).exec(read(file))?.[1];
      }
    } else if (file.endsWith(".json")) found[file] = (JSON.parse(read(file)) as { version: string }).version;
    else {
      const parsed = Bun.TOML.parse(read(file)) as {
        workspace?: { package: { version: string } }; package: { name: string; version: string; source?: string }[] | { version: string };
      };
      // A package of the repository has no source in a lockfile.
      if (Array.isArray(parsed.package)) {
        for (const item of parsed.package) if (!item.source) found[`${file} ${item.name}`] = item.version;
      } else found[file] = (parsed.workspace?.package ?? parsed.package).version;
    }
  }
  expect(Object.entries(found).filter(([, value]) => value !== version)).toEqual([]);
});

test("every path in the rules exists", () => {
  expect(Object.values(lanes).flat().filter(path => !existsSync(join(root, path)))).toEqual([]);
});

test("the workflow has a job for every rule and reports on all of them", () => {
  const { jobs } = Bun.YAML.parse(read(".github/workflows/ci.yml")) as { jobs: Record<string, { if?: string; needs?: string[] }> };
  for (const lane of all) expect(jobs[lane]?.if).toBe(`contains(fromJSON(needs.scope.outputs.lanes), '${lane}')`);
  expect(jobs.result!.needs!.toSorted()).toEqual(["scope", "test", ...all].toSorted());
});

// A test must not import a file that its job's rule leaves out, or a change of that file would go unnoticed.
test("the rules cover everything that the tests import", async () => {
  const transpilers = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };
  const imports = new Map<string, string[]>();
  const importsOf = (file: string) => {
    let found = imports.get(file);
    if (!found) {
      const kind = /\.(tsx?)$/.exec(file)?.[1] as "ts" | "tsx" | undefined;
      found = (kind ? transpilers[kind].scanImports(read(file).replace(/^#!.*/, "")) : [])
        .filter(({ path }) => path.startsWith(".") || path.startsWith("@bosun/"))
        .map(({ path }) => relative(root, Bun.resolveSync(path, dirname(join(root, file))).replace(/\?raw$/, "")));
      imports.set(file, found);
    }
    return found;
  };
  const web = (await Bun.$`git ls-files -- 'apps/web/src'`.cwd(root).text()).trim().split("\n");
  const missing = new Set<string>();
  for (const [lane, start] of [...(await bunTestFiles()).map(file => [laneOfTest(file), file] as const),
    ...web.map(file => ["web", file] as const)]) {
    if (lane === "test") continue;
    const seen = new Set([start]);
    for (const file of seen) {
      for (const next of importsOf(file)) seen.add(next);
      if (!lanes[lane].some(path => file === path || file.startsWith(`${path}/`))) missing.add(`${lane}: ${file}`);
    }
  }
  expect([...missing].sort()).toEqual([]);
});
