import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "./bosund-artifact";
import { releaseDirectory } from "./package-bosund";
import { installedDesktop, normalizeDebModes } from "./package-linux";
import { checkNativeRunner, git, stageOutput } from "./release-tools";
import { checksumManifest, releaseNotes } from "./stage-release";

const desktop = "[Desktop Entry]\nName=Bosun\nExec=Bosun %u\nIcon=dev.bosun.client\nMimeType=x-scheme-handler/bosun;\n";

test("the Debian launcher preserves Bosun URL handling and uses the installed executable", () => {
  expect(installedDesktop(desktop)).toBe(desktop.replace("Exec=Bosun", "Exec=/usr/bin/bosun-client"));
  expect(() => installedDesktop(desktop.replace(" %u", ""))).toThrow("Unexpected NSH desktop entry.");
});

test("Debian staging normalizes package modes under a restrictive umask", () => {
  const root = mkdtempSync(join(tmpdir(), "bosun-deb-modes-"));
  const pkg = join(root, "deb");
  const control = join(pkg, "DEBIAN");
  const app = join(pkg, "usr/lib/bosun-client");
  const runner = join(app, "Bosun");
  const metadata = join(app, "app.json");
  const outside = join(root, "outside");
  const link = join(app, "link");
  const mode = (path: string) => lstatSync(path).mode & 0o777;
  try {
    const previous = process.umask(0o077);
    try {
      mkdirSync(control, { recursive: true });
      mkdirSync(app, { recursive: true });
      writeFileSync(join(control, "control"), "Package: bosun-client\n");
      writeFileSync(runner, "fixture executable", { mode: 0o755 });
      writeFileSync(metadata, "{}");
      writeFileSync(outside, "private fixture");
      symlinkSync(outside, link);
    } finally {
      process.umask(previous);
    }
    expect(mode(control)).toBe(0o700);
    expect(mode(metadata)).toBe(0o600);
    normalizeDebModes(pkg);
    for (const directory of [pkg, control, join(pkg, "usr"), join(pkg, "usr/lib"), app]) {
      expect(mode(directory)).toBe(0o755);
    }
    expect(mode(join(control, "control"))).toBe(0o644);
    expect(mode(metadata)).toBe(0o644);
    expect(mode(runner)).toBe(0o755);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(mode(outside)).toBe(0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("checksums sort by filename and reject symlinks and missing files", async () => {
  const root = mkdtempSync(join(tmpdir(), "bosun-checksums-"));
  try {
    for (const file of ["z.tar.gz", "a.deb"]) await Bun.write(join(root, file), file);
    expect(await checksumManifest(root, ["z.tar.gz", "a.deb"])).toBe(
      `${await sha256(join(root, "a.deb"))}  a.deb\n${await sha256(join(root, "z.tar.gz"))}  z.tar.gz\n`,
    );
    symlinkSync("a.deb", join(root, "copy.deb"));
    await expect(checksumManifest(root, ["copy.deb"])).rejects.toThrow("Expected a nonempty file");
    await expect(checksumManifest(root, ["missing"])).rejects.toThrow("Expected a nonempty file");
    await expect(checkNativeRunner(join(root, "a.deb"))).rejects.toThrow("missing bosun/native");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output staging rejects existing destinations and removes partial results", async () => {
  const root = mkdtempSync(join(tmpdir(), "bosun-release-output-"));
  const output = join(root, "output");
  try {
    await expect(stageOutput(output, async (staging) => {
      await Bun.write(join(staging, "partial"), "partial");
      throw new Error("test failure");
    })).rejects.toThrow("test failure");
    await stageOutput(output, async (staging) => {
      await Bun.write(join(staging, "complete"), "complete");
    });
    await expect(stageOutput(output, async () => {})).rejects.toThrow("EEXIST");
    expect(await Bun.file(join(output, "complete")).text()).toBe("complete");
    expect(await Bun.file(join(output, "partial")).exists()).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a distribution directory requires HTTPS and a URL without credentials or parameters", () => {
  expect(releaseDirectory("https://downloads.example.test/bosun/v1.2.3").href)
    .toBe("https://downloads.example.test/bosun/v1.2.3/");
  for (const value of ["", "http://example.test/", "https:///example.test/", "https://@example.test/",
    "https://user:pass@example.test/", "https://example.test/?", "https://example.test/#"]) {
    expect(() => releaseDirectory(value)).toThrow("credential-free HTTPS distribution directory");
  }
});

test("the release tag gate checks the current GitHub ref and peels annotated tags", async () => {
  const action = Bun.YAML.parse(await Bun.file(join(import.meta.dir,
    "../.github/actions/verify-live-release-tag/action.yml")).text()) as {
    runs: { steps: { with: { script: string } }[] };
  };
  const script = action.runs.steps[0]!.with.script;
  const run = new Function("context", "github", "process", `return (async () => { ${script} })()`) as
    (context: unknown, github: unknown, process: { env: Record<string, string> }) => Promise<void>;
  const verify = (context: unknown, github: unknown, env: Record<string, string> = {}) =>
    run(context, github, { env });
  const ref = "refs/tags/v1.2.3";
  const context = { eventName: "push", payload: { deleted: false, ref }, ref,
    sha: "a".repeat(40), repo: { owner: "acme", repo: "app" } };
  const commit = { type: "commit", sha: context.sha };
  const outer = { type: "tag", sha: "b".repeat(40) };
  const inner = { type: "tag", sha: "c".repeat(40) };
  function github(object?: { type: string; sha: string }, tag = ref, returnedRef = tag) {
    return { rest: { git: {
      async getRef(args: { owner: string; repo: string; ref: string }) {
        expect(args).toEqual({ ...context.repo, ref: tag.slice("refs/".length) });
        if (!object) throw new Error("not found");
        return { data: { ref: returnedRef, object } };
      },
      async getTag(args: { owner: string; repo: string; tag_sha: string }) {
        expect([outer.sha, inner.sha]).toContain(args.tag_sha);
        return { data: { object: args.tag_sha === outer.sha ? inner : commit } };
      },
    } } };
  }
  await verify(context, github(commit));
  await verify(context, github(outer));
  await expect(verify(context, github({ ...commit, sha: "d".repeat(40) }))).rejects.toThrow("no longer points");
  await expect(verify(context, github(commit, ref, `${ref}-other`))).rejects.toThrow("no longer points");
  await expect(verify(context, github())).rejects.toThrow("Could not resolve");
  await expect(verify({ ...context, payload: { deleted: true, ref } }, {})).rejects.toThrow("non-deletion push");
  const dispatch = { ...context, eventName: "workflow_dispatch", payload: {} };
  await expect(verify(dispatch, {})).rejects.toThrow("permitted dispatch");
  await verify(dispatch, github(commit), { RELEASE_ALLOW_DISPATCH: "true" });
  const images = { RELEASE_TAG_KIND: "images" };
  await verify(context, github(commit), images);
  const candidateRef = "refs/tags/rc/1.2.3-rc.1";
  const candidate = { ...context, ref: candidateRef, payload: { deleted: false, ref: candidateRef } };
  await expect(verify(candidate, {})).rejects.toThrow("of a release tag");
  await verify(candidate, github(commit, candidateRef), images);
  const oldRef = "refs/tags/relay-v1.2.3";
  await expect(verify({ ...context, ref: oldRef, payload: { deleted: false, ref: oldRef } }, {}, images)).rejects.toThrow("of a release tag");
});

test("every version tag publishes the server images of its own version", async () => {
  const workflow = Bun.YAML.parse(await Bun.file(join(import.meta.dir, "../.github/workflows/relay-image.yml")).text()) as {
    on: { push: unknown }; jobs: Record<string, { steps: { id?: string; name?: string; run?: string }[] }>;
  };
  expect(workflow.on.push).toEqual({ tags: ["v*", "rc/*"] });
  const steps = workflow.jobs.publish!.steps;
  const directory = mkdtempSync(join(tmpdir(), "bosun-image-version-"));
  const run = (script: string, env: Record<string, string>) => Bun.spawnSync(["bash", "-e", "-c", script], {
    cwd: directory, env: { PATH: process.env.PATH!, ...env },
  }).exitCode;
  const version = (tag: string) => {
    const output = join(directory, "output");
    writeFileSync(output, "");
    const code = run(steps.find(step => step.id === "version")!.run!,
      { GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: tag, GITHUB_OUTPUT: output, INPUT_VERSION: "" });
    return code === 0 ? readFileSync(output, "utf8") : code;
  };
  try {
    expect(version("v1.2.3")).toBe("value=v1.2.3\nstable=true\n");
    expect(version("rc/1.2.3-rc.4")).toBe("value=v1.2.3-rc.4\nstable=false\n");
    expect(version("version-2")).toBe(1);
    mkdirSync(join(directory, "apps/bosund"), { recursive: true });
    writeFileSync(join(directory, "apps/bosund/package.json"), '{"version":"1.2.3"}');
    const matches = (value: string) =>
      run(steps.find(step => step.name === "Match the tag to the version in the source")!.run!, { VERSION: value, GITHUB_REF_NAME: value });
    expect(matches("v1.2.3")).toBe(0);
    expect(matches("v1.2.3-rc.4")).toBe(0);
    expect(matches("v1.2.4")).toBe(1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the release workflow verifies the tag with the action from the checked-out source", async () => {
  const [release, signer] = await Promise.all(
    [".github/workflows/release.yml", ".github/workflows/sign-macos-release.yml"]
      .map(path => Bun.file(join(import.meta.dir, "..", path)).text()),
  );
  type Job = { uses?: string; steps?: { uses?: string }[] };
  const workflow = Bun.YAML.parse(release!) as { jobs: Record<string, Job> };
  const signingWorkflow = Bun.YAML.parse(signer!) as { jobs: Record<string, Job> };
  expect(workflow.jobs.macos?.uses).toBe("./.github/workflows/sign-macos-release.yml");
  for (const job of [workflow.jobs.validate, workflow.jobs.assemble, signingWorkflow.jobs["validate-signing-ref"], signingWorkflow.jobs.macos]) {
    const uses = job?.steps?.map(step => step.uses);
    const checkout = uses?.findIndex(ref => ref?.startsWith("actions/checkout@")) ?? -1;
    const verification = uses?.indexOf("./.github/actions/verify-live-release-tag") ?? -1;
    expect(checkout).toBeGreaterThanOrEqual(0);
    expect(verification).toBeGreaterThan(checkout);
  }
});

test("all three client bundles depend on validated tag pushes", async () => {
  type Job = { needs?: string; uses?: string; if?: string; secrets?: string };
  type Workflow = { on: Record<string, unknown>; jobs: Record<string, Job> };
  const readWorkflow = async (name: string) =>
    Bun.YAML.parse(await Bun.file(join(import.meta.dir, "..", ".github", "workflows", name + ".yml")).text()) as Workflow;
  const release = await readWorkflow("release");
  expect(release.on).toEqual({ push: { tags: ["v*"] } });
  const tagPush = "github.event_name == 'push' && github.ref_type == 'tag' && github.event.deleted == false";
  expect(release.jobs.validate?.if).toBe(tagPush);
  expect(release.jobs.settings).toEqual({
    needs: "validate", uses: "./.github/workflows/release-settings.yml", secrets: "inherit",
  });
  const builders = {
    linux: "package-linux",
    macos: "sign-macos-release",
    ios: "ios-release",
  };
  for (const [platform, workflow] of Object.entries(builders)) {
    // Without secrets: inherit, environment secrets are silently empty in the called workflow.
    expect(release.jobs[platform]).toEqual({
      needs: "settings", uses: `./.github/workflows/${workflow}.yml`,
      ...(platform === "linux" ? {} : { secrets: "inherit" }),
    });
    expect(Object.keys((await readWorkflow(workflow)).on)).toEqual(["workflow_call"]);
  }
  // Android installs the hosted web app, so a release has nothing to build or sign for it.
  expect(Object.keys(release.jobs).sort()).toEqual(["assemble", "settings", "validate", ...Object.keys(builders)].sort());
});

test("the settings check covers every secret and environment the called release workflows use", async () => {
  type Job = { if?: string; environment?: string; steps?: { env?: Record<string, string>; run?: string }[] };
  const directory = join(import.meta.dir, "../.github/workflows");
  const read = async (name: string) =>
    (Bun.YAML.parse(await Bun.file(join(directory, `${name}.yml`)).text()) as { jobs: Record<string, Job> }).jobs;
  const names = (context: "secrets" | "vars", jobs: Job[]) =>
    [...new Set([...JSON.stringify(jobs).matchAll(new RegExp(`${context}\\.([A-Z0-9_]+)`, "g"))].map(match => match[1]!))].sort();
  const settings = await read("release-settings");
  const { assemble } = await read("release");
  const { distribution, ...platforms } = settings;
  expect(names("vars", [distribution!])).toEqual(names("vars", [assemble!]));
  // An environment here could supply a value that assembly, which has none, would not see.
  expect(assemble!.environment).toBeUndefined();
  expect(distribution!.environment).toBeUndefined();
  const builders: Record<string, string[]> = {
    linux: ["package-linux"], macos: ["sign-macos-release"],
    ios: ["ios-release", "ios-release-preflight"],
  };
  expect(Object.keys(platforms).sort()).toEqual(Object.keys(builders).sort());
  for (const [platform, workflows] of Object.entries(builders)) {
    const check = platforms[platform]!;
    const jobs = (await Promise.all(workflows.map(read))).flatMap(found => Object.values(found));
    expect(check.if).toContain("github.ref_type == 'tag'");
    expect(new Set(jobs.map(job => job.environment).filter(Boolean))).toEqual(new Set([check.environment]));
    expect(names("secrets", [check])).toEqual(names("secrets", jobs));
    expect(names("vars", [check])).toEqual(names("vars", jobs));
    const run = check.steps!.map(step => step.run ?? "").join("\n");
    for (const name of names("secrets", jobs)) expect(run).toContain(`secret:${name}`);
    for (const name of names("vars", jobs)) {
      // ASC_APP_ID can be a secret or a variable.
      if (name === "ASC_APP_ID") continue;
      expect(run).toContain(`variable:${name}`);
    }
    for (const step of check.steps!) {
      for (const [name, value] of Object.entries(step.env ?? {})) {
        expect([...value.matchAll(/(?:secrets|vars)\.([A-Z0-9_]+)/g)].every(match => match[1] === name)).toBe(true);
        // The check sees whether a secret is set. Its value stays out of the step.
        if (value.includes("secrets.")) expect(value).toEndWith("&& 'set' }}");
      }
    }
  }
});

test("the release needs no Android signing and no iOS extension profile", async () => {
  const directory = join(import.meta.dir, "../.github/workflows");
  for (const file of new Bun.Glob("*.yml").scanSync(directory)) {
    const text = await Bun.file(join(directory, file)).text();
    expect([file, text.match(/BOSUN_ANDROID_\w+|BOSUN_PLAY_\w+|IOS_WIDGET_\w+/)?.[0]]).toEqual([file, undefined]);
  }
});

test("the settings check lists every missing name at once and never prints values", () => {
  const script = join(import.meta.dir, "../.github/scripts/require-settings.sh");
  const run = (env: Record<string, string>, ...args: string[]) => {
    const result = Bun.spawnSync(["bash", script, ...args], { env: { PATH: process.env.PATH!, ...env } });
    return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
  };
  const names = ["secret:KEY_B64", "secret:KEY_PASSWORD", "variable:RELAY_URL"];
  const partial = run({ KEY_B64: "hidden-value", KEY_PASSWORD: "" }, "bosun-test", ...names);
  expect(partial.code).toBe(1);
  expect(partial.output).toContain("::error");
  expect(partial.output).toContain("bosun-test");
  expect(partial.output).toContain("secret KEY_PASSWORD, variable RELAY_URL");
  expect(partial.output).not.toContain("KEY_B64");
  expect(partial.output).not.toContain("hidden-value");
  const complete = run({ KEY_B64: "hidden-value", KEY_PASSWORD: "x", RELAY_URL: "y" }, "bosun-test", ...names);
  expect(complete.code).toBe(0);
  expect(complete.output).not.toContain("hidden-value");
  expect(run({}, "bosun-test", "secret:bad-name").code).toBe(2);
});

test("the workflow assembles a fixture using its reachable distribution directory and checksums the formula and desktop cask", async () => {
  const root = mkdtempSync(join(tmpdir(), "bosun-release-fixture-"));
  try {
    for (const directory of ["scripts", "apps/client", "apps/bosund/src", "input/linux", "input/macos", "input/daemons"]) {
      mkdirSync(join(root, directory), { recursive: true });
    }
    for (const file of ["bosund-artifact.ts", "install-machine-cli.sh", "package-bosund.ts", "release-tools.ts", "stage-release.ts"]) {
      copyFileSync(join(import.meta.dir, file), join(root, "scripts", file));
    }
    await Bun.write(join(root, "apps/client/nsh.json"), JSON.stringify({ id: "dev.bosun.client", version: "1.2.3" }));
    await Bun.write(join(root, "apps/bosund/src/version.ts"), 'export const VERSION = "1.2.3";');
    const gitHere = (...args: string[]) => git(args, root);
    gitHere("init", "--initial-branch=main");
    gitHere("config", "user.name", "Fixture");
    gitHere("config", "user.email", "fixture@example.invalid");
    gitHere("config", "commit.gpgsign", "false");
    gitHere("config", "tag.gpgsign", "false");
    gitHere("config", "core.hooksPath", "/dev/null");
    const commit = (message: string) => gitHere("commit", "--allow-empty", "-m", message);
    commit("Previous release");
    gitHere("tag", "v1.2.2");
    commit("Update @user <text>");
    gitHere("tag", "v1.2.3-rc.1");
    commit("Prepare release");
    gitHere("tag", "-a", "v1.2.3", "-m", "Bosun v1.2.3");
    const head = gitHere("rev-parse", "HEAD");

    const run = (...args: string[]) => Bun.spawnSync([process.execPath, "scripts/stage-release.ts", ...args], { cwd: root });
    await Bun.write(join(root, "assemble.ts"), `
      import { stageRelease } from "./scripts/stage-release";
      const [url, output, status, expectedProbe] = process.argv.slice(2);
      globalThis.fetch = async (directory, options) => {
        if (directory.href !== expectedProbe ||
            options.method !== "HEAD" || options.credentials !== "omit" ||
            options.headers || options.redirect !== "error") throw new Error("Unexpected distribution request.");
        return new Response(null, { status: Number(status) });
      };
      await stageRelease("v1.2.3", "bosun-hq/bosun", url, "input", output);
    `);
    const distributionBase = "https://downloads.example.test/bosun";
    const distribution = `${distributionBase}/v1.2.3`;
    const assemble = (output: string, status = "200", url = distributionBase, probe = `${distribution}/`) =>
      Bun.spawnSync([process.execPath, "assemble.ts", url, output, status, probe], { cwd: root });
    gitHere("update-ref", "refs/remotes/origin/main", "HEAD~1");
    expect(run("check", "v1.2.3").stderr.toString()).toContain("origin/main release line");
    gitHere("update-ref", "refs/remotes/origin/main", head);
    expect(run("check", "v1.2.3-rc.1").stderr.toString()).toContain("Expected a stable release tag");
    expect(run("check", "v1.2.4").stderr.toString()).toContain("must match client");
    commit("Untagged commit");
    expect(run("check", "v1.2.3").stderr.toString()).toContain("does not resolve to the checked-out commit");
    gitHere("checkout", "--detach", head);
    expect(run("check", "v1.2.3").stdout.toString().trim()).toBe(head);
    const firstNotes = releaseNotes("v1.2.2", gitHere("rev-parse", "v1.2.2"), "bosun-hq/bosun", root);
    expect(firstNotes).toContain("Previous release");
    expect(firstNotes).not.toContain("Compare ");

    const files = [
      "macos/bosun-client-1.2.3-macos-arm64.zip",
      "linux/bosun-client-1.2.3-linux-x64.deb",
      "linux/bosun-client-1.2.3-linux-x64.tar.gz",
    ];
    for (const file of files) await Bun.write(join(root, "input", file), file);
    for (const target of ["darwin-arm64", "linux-x64"]) {
      const binary = join(root, "input/daemons", `bosun-${target}`);
      await Bun.write(binary, target);
      chmodSync(binary, 0o755);
      await Bun.write(`${binary}.build.json`, JSON.stringify({ target, version: "1.2.3", sha256: await sha256(binary) }));
    }

    expect(run("stage", "v1.2.3", "bosun-hq/bosun", "input", "local").exitCode).toBe(1);
    expect(assemble("unconfigured", "200", "").stderr.toString()).toContain("credential-free HTTPS distribution directory");
    for (const stale of ["v1.2.2", "v1.2.2//", "v1%2E2%2E2/", "v1.2.2%2F"]) {
      expect(assemble("stale", "200", `${distributionBase}/${stale}`).stderr.toString())
        .toContain("parent of the versioned directories");
    }
    expect(assemble("unreachable", "403").stderr.toString()).toContain("unauthenticated HTTPS HEAD");
    expect(await Bun.file(join(root, "unreachable", "SHA256SUMS")).exists()).toBe(false);
    const assembled = assemble("output", "200", `${distributionBase}///`);
    expect(assembled.stderr.toString()).toBe("");
    expect(assembled.exitCode).toBe(0);
    const output = join(root, "output");
    const notes = await Bun.file(join(output, "RELEASE_NOTES.md")).text();
    expect(notes).toContain("Compare v1.2.2 and v1.2.3");
    expect(notes).toContain("Update &#64;user &lt;text&gt;");
    expect(notes).not.toContain("Previous release");
    const formula = await Bun.file(join(output, "bosun.rb")).text();
    expect(formula).toContain(`${distribution}/bosun-1.2.3-linux-x64.tar.gz`);
    expect(formula).toContain(`${distribution}/bosun-1.2.3-darwin-arm64.tar.gz`);
    const sums = (await Bun.file(join(output, "SHA256SUMS")).text()).trim().split("\n");
    const zip = "bosun-client-1.2.3-macos-arm64.zip";
    const cask = await Bun.file(join(output, "bosun-desktop.rb")).text();
    expect(cask).toContain(`url "${distribution}/${zip}"`);
    expect(cask).toContain(`sha256 "${await sha256(join(output, zip))}"`);
    expect(cask).toContain("depends_on arch: :arm64");
    expect(cask).toContain('app "Bosun.app"');
    const installer = await Bun.file(join(output, "install.sh")).text();
    expect(installer).not.toContain("@BOSUN_");
    expect(installer).toContain(`release_url='${distribution}/'`);
    expect(installer).toContain(`linux_archive='bosun-1.2.3-linux-x64.tar.gz'`);
    expect(installer).toContain(`darwin_archive='bosun-1.2.3-darwin-arm64.tar.gz'`);
    expect(installer).toContain(`linux_sha='${await sha256(join(output, "bosun-1.2.3-linux-x64.tar.gz"))}'`);
    expect(installer).toContain(`darwin_sha='${await sha256(join(output, "bosun-1.2.3-darwin-arm64.tar.gz"))}'`);
    expect(Bun.spawnSync(["/bin/sh", "-n", join(output, "install.sh")]).exitCode).toBe(0);
    expect(sums).toHaveLength(9);
    expect(sums).toContain(`${await sha256(join(output, "bosun.rb"))}  bosun.rb`);
    expect(sums).toContain(`${await sha256(join(output, "install.sh"))}  install.sh`);
    for (const line of sums) {
      const [sum, name] = line.split("  ");
      expect(sum).toBe(await sha256(join(output, name!)));
    }

    const releases = "https://github.com/bosun-hq/bosun/releases";
    const githubBase = `${releases}/download/`;
    const tagPage = `${releases}/tag/v1.2.3`;
    for (const invalid of [releases, "https://github.com/other/bosun/releases/download/"]) {
      expect(assemble("wrong-repo", "200", invalid, tagPage).stderr.toString())
        .toContain("current repository's GitHub Releases URL");
    }
    for (const status of ["302", "404"]) {
      expect(assemble("no-tag", status, githubBase, tagPage).stderr.toString()).toContain("unauthenticated HTTPS HEAD");
      expect(await Bun.file(join(root, "no-tag", "SHA256SUMS")).exists()).toBe(false);
    }
    const github = assemble("github", "200", githubBase, tagPage);
    expect(github.stderr.toString()).toBe("");
    expect(github.exitCode).toBe(0);
    const githubFormula = await Bun.file(join(root, "github", "bosun.rb")).text();
    const githubCask = await Bun.file(join(root, "github", "bosun-desktop.rb")).text();
    for (const platform of ["darwin-arm64", "linux-x64"]) {
      expect(githubFormula).toContain(`url "${githubBase}v1.2.3/bosun-1.2.3-${platform}.tar.gz"`);
    }
    expect(githubCask).toContain(`url "${githubBase}v1.2.3/${zip}"`);

    rmSync(join(root, "input", files[0]!));
    expect(assemble("missing").exitCode).toBe(1);
    expect(await Bun.file(join(root, "missing", "SHA256SUMS")).exists()).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
