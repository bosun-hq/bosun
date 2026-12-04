import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION } from "../apps/bosund/src/version.ts";

const script = join(import.meta.dir, "package-bosund.ts");
const targets = ["darwin-arm64", "linux-x64"];
let root: string;
let input: string;
let output: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bosund release test "));
  input = join(root, "compiled daemons");
  output = join(root, "release staging");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(extra: string[] = [], env = process.env) {
  return Bun.spawnSync([
    process.execPath, script, "--input-dir", input, "--output", output,
    "--release-url", "https://downloads.example.test/bosun/release",
    ...extra,
  ], { env });
}

function writeFixtures() {
  mkdirSync(input);
  for (const target of targets) {
    const binary = join(input, `bosun-${target}`);
    writeFileSync(binary, target, { mode: 0o755 });
    writeFileSync(`${binary}.build.json`, JSON.stringify({
      version: VERSION, target, sha256: Bun.CryptoHasher.hash("sha256", target, "hex"),
    }));
  }
}

test("stages both daemon archives and pins their exact digests in the formula", async () => {
  writeFixtures();
  const result = run();
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  const checksums = [];
  const formula = await Bun.file(join(output, "bosun.rb")).text();
  for (const target of targets) {
    const name = `bosun-${VERSION}-${target}.tar.gz`;
    const archive = join(output, name);
    const extracted = join(root, target);
    mkdirSync(extracted);
    expect(Bun.spawnSync(["tar", "-xpzf", archive, "-C", extracted]).exitCode).toBe(0);
    expect(readdirSync(extracted)).toEqual(["bosun"]);
    expect(statSync(join(extracted, "bosun")).mode & 0o777).toBe(0o755);
    expect(await Bun.file(join(extracted, "bosun")).text()).toBe(target);
    const archiveBytes = await Bun.file(archive).arrayBuffer();
    expect(new DataView(archiveBytes).getUint32(4, true)).toBe(0);
    expect(statSync(join(extracted, "bosun")).mtimeMs).toBe(0);
    const hash = Bun.CryptoHasher.hash("sha256", archiveBytes, "hex");
    checksums.push(`${hash}  ${name}\n`);
    const platform = target === "darwin-arm64" ? "macos" : "linux";
    const arch = target === "darwin-arm64" ? "arm64" : "x86_64";
    expect(formula).toContain([
      `on_${platform} do`,
      `    depends_on arch: :${arch}`,
      `    url "https://downloads.example.test/bosun/release/${name}"`,
      `    sha256 "${hash}"`,
    ].join("\n"));
  }
  expect(await Bun.file(join(output, "SHA256SUMS")).text()).toBe(checksums.join(""));
  expect(formula).toContain(`version "${VERSION}"`);
  expect(formula).toContain('bin.install "bosun"');
  expect(formula).toContain('assert_equal "bosun #{version}", Utils.safe_popen_read(bin/"bosun", "version").strip');
  expect(run().exitCode).toBe(1);
  expect(await Bun.file(join(output, "SHA256SUMS")).text()).toBe(checksums.join(""));
  for (const target of targets) utimesSync(join(input, `bosun-${target}`), 10_000, 10_000);
  const restaged = join(root, "restaged");
  expect(run(["--output", restaged]).exitCode).toBe(0);
  expect(await Bun.file(join(restaged, "SHA256SUMS")).text()).toBe(checksums.join(""));
  expect(await Bun.file(join(restaged, "bosun.rb")).text()).toBe(formula);
});

test("dry run neither reads prebuilt binaries nor creates output", () => {
  const result = run(["--dry-run"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain(join(output, `bosun-${VERSION}-darwin-arm64.tar.gz`));
  expect(result.stdout.toString()).toContain(join(output, `bosun-${VERSION}-linux-x64.tar.gz`));
  expect(existsSync(output)).toBe(false);
});

test("rejects missing inputs and release URLs with credentials or parameters", () => {
  expect(run().stderr.toString()).toContain("missing or empty daemon");
  expect(run(["--release-url=https://user:pass@example.test/bosun", "--dry-run"]).exitCode).toBe(1);
  expect(run(["--release-url=https://example.test/bosun?token=example", "--dry-run"]).exitCode).toBe(1);
  expect(existsSync(output)).toBe(false);
});

test("removes partial output when the second archive fails", () => {
  writeFixtures();
  const fakeBin = join(root, "fake bin");
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, "tar"), [
    "#!/bin/sh",
    'case "$2" in',
    "  *linux-x64*) exit 1 ;;",
    '  *) printf fixture > "$2" ;;',
    "esac",
    "",
  ].join("\n"), { mode: 0o755 });
  const result = run([], { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain(`tar failed for bosun-${VERSION}-linux-x64.tar.gz`);
  expect(existsSync(output)).toBe(false);
});

test("rejects an executable replaced after the build", () => {
  writeFixtures();
  writeFileSync(join(input, "bosun-linux-x64"), "stale executable");
  const result = run();
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("build metadata does not match");
  expect(existsSync(output)).toBe(false);
});
