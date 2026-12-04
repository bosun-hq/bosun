// Node APIs provide CLI argument parsing and exclusive directory creation.
import { accessSync, chmodSync, constants, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { sha256 } from "./bosund-artifact";
import { VERSION } from "../apps/bosund/src/version.ts";

const usage = `Usage: bun run package:bosund --release-url <https-directory> --output <new-directory>
       [--input-dir <directory>] [--dry-run]

Stage the prebuilt darwin-arm64 and linux-x64 daemons, SHA256SUMS, and bosun.rb.
The release URL is the planned download directory for the archives.`;

export function releaseDirectory(value: string): URL {
  const url = URL.parse(value);
  if (!url || !/^https:\/\/[^/]+/i.test(value) || /[\s\\@?#]/.test(value) ||
      url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Expected a credential-free HTTPS distribution directory without a query or fragment.");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function formula(
  macos: { url: string; sha256: string },
  linux: { url: string; sha256: string },
): string {
  return `class Bosun < Formula
  desc "Bosun machine daemon and CLI"
  homepage "https://github.com/bosun-hq/bosun"
  version "${VERSION}"

  on_macos do
    depends_on arch: :arm64
    url ${JSON.stringify(macos.url)}
    sha256 "${macos.sha256}"
  end

  on_linux do
    depends_on arch: :x86_64
    url ${JSON.stringify(linux.url)}
    sha256 "${linux.sha256}"
  end

  def install
    bin.install "bosun"
  end

  def caveats
    <<~EOS
      To register or refresh the per-user service from your GUI or systemd user session:
        "#{opt_bin}/bosun" service install --bin "#{opt_bin}/bosun"
      Before removing Bosun, run:
        "#{opt_bin}/bosun" service uninstall
    EOS
  end

  test do
    assert_equal "bosun #{version}", Utils.safe_popen_read(bin/"bosun", "version").strip
  end
end
`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "release-url": { type: "string" },
      output: { type: "string" },
      "input-dir": { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (!values["release-url"] || !values.output) throw new Error(usage);

  const baseUrl = releaseDirectory(values["release-url"]);

  const input = resolve(values["input-dir"] ?? join(import.meta.dir, "../apps/bosund/dist"));
  const output = resolve(values.output);
  const targets = ["darwin-arm64", "linux-x64"] as const;
  const artifacts = targets.map((target) => {
    const name = `bosun-${VERSION}-${target}.tar.gz`;
    return { name, target, source: join(input, `bosun-${target}`), url: new URL(name, baseUrl).href };
  });
  if (values["dry-run"]) {
    for (const artifact of artifacts) {
      console.log(`${artifact.source} -> ${join(output, artifact.name)} (${artifact.url})`);
    }
    console.log(join(output, "SHA256SUMS"));
    console.log(join(output, "bosun.rb"));
    return;
  }
  for (const artifact of artifacts) {
    const stat = statSync(artifact.source, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size === 0) throw new Error(`missing or empty daemon: ${artifact.source}`);
    accessSync(artifact.source, constants.X_OK);
  }

  mkdirSync(output, { mode: 0o755 });
  let complete = false;
  try {
    const staging = mkdtempSync(join(tmpdir(), "bosund-package-"));
    try {
      const archiveBinary = join(staging, "bosun");
      const checksums = [];
      const owner = process.platform === "darwin"
        ? ["--uid", "0", "--gid", "0", "--uname", "", "--gname", ""]
        : ["--owner=0", "--group=0", "--numeric-owner"];
      const env = { ...process.env, COPYFILE_DISABLE: "1", TAR_OPTIONS: "", GZIP: "" };
      for (const artifact of artifacts) {
        copyFileSync(artifact.source, archiveBinary);
        const manifest = Bun.file(`${artifact.source}.build.json`);
        if (!await manifest.exists()) throw new Error(`missing build metadata for ${artifact.source}`);
        const build = await manifest.json();
        if (build?.version !== VERSION || build.target !== artifact.target || build.sha256 !== await sha256(archiveBinary)) {
          throw new Error(`build metadata does not match version, target or binary for ${artifact.source}`);
        }
        chmodSync(archiveBinary, 0o755);
        utimesSync(archiveBinary, 0, 0);
        const archive = join(output, artifact.name);
        const uncompressed = archive.slice(0, -".gz".length);
        const tar = Bun.spawnSync(["tar", "-cf", uncompressed, "--format", "ustar", ...owner, "-C", staging, "--", "bosun"], {
          env,
          stdin: "ignore",
          stderr: "inherit",
        });
        if (tar.exitCode !== 0) throw new Error(`tar failed for ${artifact.name} (exit ${tar.exitCode})`);
        const gzip = Bun.spawnSync(["gzip", "-n", "--", uncompressed], { env, stdin: "ignore", stderr: "inherit" });
        if (gzip.exitCode !== 0) throw new Error(`gzip failed for ${artifact.name} (exit ${gzip.exitCode})`);
        checksums.push({ ...artifact, sha256: await sha256(archive) });
      }
      const [macos, linux] = checksums;
      await Bun.write(join(output, "SHA256SUMS"), checksums.map(({ sha256, name }) => `${sha256}  ${name}\n`).join(""));
      await Bun.write(join(output, "bosun.rb"), formula(macos!, linux!));
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    complete = true;
    console.log(`Bosun daemon release files: ${output}`);
  } finally {
    if (!complete) rmSync(output, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
