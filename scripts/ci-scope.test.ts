import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { bunTestFiles, type Lane, lanes, laneOfTest, selectLanes } from "./ci-scope";

const root = resolve(import.meta.dir, "..");
const all = Object.keys(lanes) as Lane[];
const read = (file: string) => readFileSync(join(root, file), "utf8");

test("a change runs the jobs that read it", () => {
  expect(selectLanes(["apps/web/src/App.tsx"])).toEqual(["web", "rust-daemon-tests", "desktop-sync-tests", "ios-app"]);
  expect(selectLanes(["crates/bosund/src/engine.rs"])).toEqual(["integration-tests", "rust-daemon-tests", "desktop-sync-tests", "bosund-rust"]);
  expect(selectLanes(["apps/desktop/Cargo.lock"])).toEqual(["rust-daemon-tests", "desktop-sync-tests", "desktop-rust"]);
  expect(selectLanes(["apps/ios/project.yml"])).toEqual(["ios-app"]);
  expect(selectLanes(["scripts/package-linux.ts", ".github/workflows/release.yml", "docs/protocol.md"])).toEqual([]);
  expect(selectLanes(["apps/web/README.md", "apps/relay/src/main.ts"])).toEqual(["api-tests", "replica-tests", "integration-tests", "rust-daemon-tests"]);
});

test("a change that may matter to every job runs every job", () => {
  for (const file of ["bun.lock", ".github/workflows/ci.yml", "scripts/ci-scope.ts", "apps/new/index.ts", "Makefile"]) {
    expect(selectLanes([file, "apps/ios/project.yml"])).toEqual(all);
  }
  expect(selectLanes([])).toEqual(all);
});

test("every path in the rules exists", () => {
  expect(Object.values(lanes).flat().filter(path => !existsSync(join(root, path)))).toEqual([]);
});

test("the workflow has a job for every rule and reports on all of them", () => {
  const { jobs } = Bun.YAML.parse(read(".github/workflows/ci.yml")) as { jobs: Record<string, { if?: string; needs?: string[] }> };
  for (const lane of all) expect(jobs[lane]?.if).toBe(`contains(fromJSON(needs.scope.outputs.lanes), '${lane}')`);
  // Builds the page for `ios-app`.
  expect(jobs["ios-page"]?.if).toBe(jobs["ios-app"]!.if);
  expect(jobs.result!.needs!.toSorted()).toEqual(["scope", "test", "ios-page", ...all].toSorted());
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
