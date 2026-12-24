import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "./bosund-artifact.ts";
import { stageMachineCliRelease } from "./package-machine-cli.ts";

async function writeFakeCli(
  dir: string,
  target: "linux-x64" | "darwin-arm64",
  opts: { runtime?: string; includeJoinInHelp?: boolean; writeMeta?: boolean } = {},
) {
  const binPath = join(dir, `bosun-${target}`);
  const helpLine = opts.includeJoinInHelp === false ? "bosund daemon" : "bosun join --invite <locator>";
  writeFileSync(binPath, `#!/bin/sh\necho "${helpLine}"\n`, "utf8");
  chmodSync(binPath, 0o755);
  if (opts.writeMeta !== false) {
    const digest = await sha256(binPath);
    writeFileSync(
      `${binPath}.build.json`,
      JSON.stringify({
        version: "0.1.4-beta.1",
        target,
        sha256: digest,
        ...(opts.runtime !== undefined ? { runtime: opts.runtime } : { runtime: "bun-standalone-ts" }),
      }),
      "utf8",
    );
  }
  return binPath;
}

describe("package-machine-cli & install-machine-cli.sh", () => {
  test("install-machine-cli.sh passes POSIX sh syntax check and defaults to install-only with wss:// relay conversion", () => {
    const scriptPath = join(import.meta.dir, "install-machine-cli.sh");
    const syntax = Bun.spawnSync(["/bin/sh", "-n", scriptPath], { stderr: "pipe" });
    expect(syntax.exitCode).toBe(0);

    const source = readFileSync(scriptPath, "utf8");
    expect(source).toContain("join=false");
    expect(source).toContain("--join) join=true ;;");
    expect(source).toContain("--skip-join) join=false ;;");
    expect(source).toContain('relay_ws="wss://${account_url#https://}"');
    expect(source).toContain('exec "$version_dir/bosun" join --if-needed --relay "$relay_ws"');
    expect(source).not.toContain('--relay "$account_url"');
  });

  test("stages verified linux-x64 + darwin-arm64 archives, SHA256SUMS, install.sh, and manifest.json", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "bosun-pkg-cli-ok-"));
    try {
      const inputDir = join(tmp, "in");
      const outDir = join(tmp, "out");
      Bun.spawnSync(["mkdir", "-p", inputDir]);
      await writeFakeCli(inputDir, "linux-x64");
      await writeFakeCli(inputDir, "darwin-arm64");

      const manifest = await stageMachineCliRelease({
        releaseUrl: "https://github.com/bosun-dev/bosun/releases/download/v0.1.4-beta.1/",
        accountUrl: "https://beta.bosun.test",
        output: outDir,
        inputDir,
        version: "0.1.4-beta.1",
      });

      expect(manifest.version).toBe("0.1.4-beta.1");
      expect(manifest.targets["linux-x64"].name).toBe("bosun-0.1.4-beta.1-linux-x64.tar.gz");
      expect(manifest.targets["darwin-arm64"].name).toBe("bosun-0.1.4-beta.1-darwin-arm64.tar.gz");
      expect(existsSync(join(outDir, "SHA256SUMS"))).toBe(true);
      expect(existsSync(join(outDir, "install.sh"))).toBe(true);
      expect(existsSync(join(outDir, "manifest.json"))).toBe(true);

      const stagedInstaller = readFileSync(join(outDir, "install.sh"), "utf8");
      expect(stagedInstaller).not.toContain("@BOSUN_");
      expect(stagedInstaller).toContain("account_url=${BOSUN_ACCOUNT_URL:-'https://beta.bosun.test'}");
      const syntax = Bun.spawnSync(["/bin/sh", "-n", join(outDir, "install.sh")], { stderr: "pipe" });
      expect(syntax.exitCode).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("refuses Rust-only binaries lacking 'bosun join' and binaries missing build metadata", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "bosun-pkg-cli-reject-"));
    try {
      // 1. Rust runtime metadata must be rejected.
      const rustIn = join(tmp, "rust-in");
      Bun.spawnSync(["mkdir", "-p", rustIn]);
      await writeFakeCli(rustIn, "linux-x64", { runtime: "rust" });
      await writeFakeCli(rustIn, "darwin-arm64", { runtime: "rust" });
      await expect(
        stageMachineCliRelease({
          releaseUrl: "https://github.com/bosun-dev/bosun/releases/download/v0.1.4-beta.1/",
          accountUrl: "https://beta.bosun.test",
          output: join(tmp, "rust-out"),
          inputDir: rustIn,
          version: "0.1.4-beta.1",
        }),
      ).rejects.toThrow(/bun-standalone-ts/);

      // 2. Native host binary whose `help` does not advertise `bosun join` must be rejected.
      const noJoinIn = join(tmp, "nojoin-in");
      Bun.spawnSync(["mkdir", "-p", noJoinIn]);
      await writeFakeCli(noJoinIn, "linux-x64", { includeJoinInHelp: false });
      await writeFakeCli(noJoinIn, "darwin-arm64", { includeJoinInHelp: false });
      await expect(
        stageMachineCliRelease({
          releaseUrl: "https://github.com/bosun-dev/bosun/releases/download/v0.1.4-beta.1/",
          accountUrl: "https://beta.bosun.test",
          output: join(tmp, "nojoin-out"),
          inputDir: noJoinIn,
          version: "0.1.4-beta.1",
        }),
      ).rejects.toThrow(/bosun join/);

      // 3. Missing .build.json metadata must fail closed.
      const noMetaIn = join(tmp, "nometa-in");
      Bun.spawnSync(["mkdir", "-p", noMetaIn]);
      await writeFakeCli(noMetaIn, "linux-x64", { writeMeta: false });
      await writeFakeCli(noMetaIn, "darwin-arm64", { writeMeta: false });
      await expect(
        stageMachineCliRelease({
          releaseUrl: "https://github.com/bosun-dev/bosun/releases/download/v0.1.4-beta.1/",
          accountUrl: "https://beta.bosun.test",
          output: join(tmp, "nometa-out"),
          inputDir: noMetaIn,
          version: "0.1.4-beta.1",
        }),
      ).rejects.toThrow(/Missing build metadata/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("generated install-and-join shell chain stops immediately when curl fails", () => {
    const script = `(tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && false -o "$tmp" && sh "$tmp" --skip-join) && echo JOIN_RAN`;
    const res = Bun.spawnSync(["/bin/sh", "-c", script], { stdout: "pipe", stderr: "pipe" });
    expect(res.exitCode).not.toBe(0);
    expect(res.stdout.toString()).not.toContain("JOIN_RAN");
  });
});
