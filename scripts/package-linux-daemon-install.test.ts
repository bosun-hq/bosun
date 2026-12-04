import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION } from "../apps/bosund/src/version.ts";
import { sha256 } from "./bosund-artifact";
import { stageLinuxDaemonInstall } from "./package-linux-daemon-install";

const name = `bosun-${VERSION}-linux-x64.tar.gz`;
let root: string;
let archive: string;
let output: string;
let key: string;
let template: string;

function run(argv: string[]) {
  return Bun.spawnSync(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bosun signed Linux package "));
  archive = join(root, name);
  output = join(root, "public release");
  key = join(root, "release key.pem");
  template = join(root, "template.sh");
  writeFileSync(join(root, "bosun"), "test executable\n", { mode: 0o755 });
  expect(run(["tar", "-czf", archive, "-C", root, "bosun"]).success).toBe(true);
  expect(run(["openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", key]).success)
    .toBe(true);
  writeFileSync(template, [
    "#!/bin/sh",
    "release_url='@BOSUN_RELEASE_URL@'",
    "account_url='@BOSUN_ACCOUNT_URL@'",
    "archive='@BOSUN_ARCHIVE@'",
    "archive_sha256='@BOSUN_ARCHIVE_SHA256@'",
    "printf '%s\\n' \"$release_url\" \"$account_url\" \"$archive\" \"$archive_sha256\"",
    "cat <<'BOSUN_PUBLIC_KEY'",
    "@BOSUN_RELEASE_PUBLIC_KEY@",
    "BOSUN_PUBLIC_KEY",
    "",
  ].join("\n"));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function stage(overrides: Partial<Parameters<typeof stageLinuxDaemonInstall>[0]> = {}) {
  return stageLinuxDaemonInstall({
    archive, output, signingKeyFile: key,
    releaseUrl: "https://downloads.example.test/bosun/v" + VERSION,
    accountUrl: "https://accounts.example.test",
    ...overrides,
  }, template);
}

test("pins the archive in the installer and signs the manifest for both files", async () => {
  const url = "https://downloads.example.test/bos'un/$channel/v" + VERSION + "/";
  await stage({ releaseUrl: url });
  expect(readdirSync(output).sort()).toEqual(["SHA256SUMS", "SHA256SUMS.sig", name, "install.sh"].sort());
  const installer = join(output, "install.sh");
  expect(statSync(installer).mode & 0o777).toBe(0o755);
  const script = run(["sh", installer]);
  expect(script.success).toBe(true);
  const [releaseUrl, accountUrl, archiveName, archiveHash, ...pem] = script.stdout.toString().split("\n");
  expect([releaseUrl, accountUrl, archiveName, archiveHash]).toEqual([
    url, "https://accounts.example.test", name, await sha256(archive),
  ]);
  const stagedArchive = join(output, name);
  const manifest = join(output, "SHA256SUMS");
  const signature = join(output, "SHA256SUMS.sig");
  expect(await sha256(stagedArchive)).toBe(archiveHash!);
  expect(await Bun.file(manifest).text()).toBe(
    archiveHash + "  " + name + "\n" + await sha256(installer) + "  install.sh\n",
  );
  const publicKey = join(root, "public.pem");
  writeFileSync(publicKey, pem.join("\n"));
  const verify = ["openssl", "dgst", "-sha256", "-verify", publicKey, "-signature", signature, manifest];
  expect(run(verify).success).toBe(true);

  await Bun.write(stagedArchive, "tampered archive");
  expect(await sha256(stagedArchive)).not.toBe(archiveHash!);
  await Bun.write(manifest, "tampered manifest\n");
  expect(run(verify).success).toBe(false);
});

test("rejects wrong release versions, non-origin accounts, and invalid archive names", async () => {
  await expect(stage({ releaseUrl: "https://downloads.example.test/bosun/latest/" }))
    .rejects.toThrow("The release directory must end in");
  await expect(stage({ releaseUrl: "https://user@example.test/bosun/v" + VERSION }))
    .rejects.toThrow("credential-free HTTPS distribution");
  await expect(stage({ accountUrl: "https://accounts.example.test/admin" }))
    .rejects.toThrow("exact credential-free HTTPS account origin");
  await expect(stage({ accountUrl: "https://user@example.test" }))
    .rejects.toThrow("exact credential-free HTTPS account origin");
  await expect(stage({ archive: join(root, "bosun-linux-arm64.tar.gz") }))
    .rejects.toThrow("Expected archive named");
  expect(existsSync(output)).toBe(false);
});

test("rejects signing keys supplied from the checkout or selected output", async () => {
  await expect(stage({ signingKeyFile: import.meta.path }))
    .rejects.toThrow("Keep the signing key outside");
  await expect(stage({ signingKeyFile: join(output, "key.pem") }))
    .rejects.toThrow("Keep the signing key outside");
  expect(existsSync(output)).toBe(false);
});

test("removes partial outputs when the archive or signature cannot be used", async () => {
  const malformed = join(root, "unrelated");
  writeFileSync(malformed, "extra member");
  expect(run(["tar", "-czf", archive, "-C", root, "bosun", "unrelated"]).success).toBe(true);
  await expect(stage()).rejects.toThrow("Expected an archive containing only the bosun executable.");
  expect(existsSync(output)).toBe(false);

  expect(run(["tar", "-czf", archive, "-C", root, "bosun"]).success).toBe(true);
  expect(run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", key]).success).toBe(true);
  await expect(stage()).rejects.toThrow("Could not sign SHA256SUMS");
  expect(existsSync(output)).toBe(false);
  expect(readdirSync(root).some(path => path.startsWith(".bosun-packaging-"))).toBe(false);
});
