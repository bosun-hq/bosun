import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { VERSION } from "../apps/bosund/src/version.ts";
import { sha256 } from "./bosund-artifact.ts";
import { releaseDirectory } from "./package-bosund.ts";
import { repo, requireFile, stageOutput } from "./release-tools.ts";

const usage = [
  "Usage: bun scripts/package-machine-cli.ts",
  "       --release-url <https-release-directory>",
  "       --account-url <https-origin>",
  "       --output <new-directory>",
  "       [--input-dir <directory-with-bosun-linux-x64-and-bosun-darwin-arm64>]",
  "       [--version <release-version>]",
  "       [--signing-key-file <external-pem-file>]",
  "",
  "Stages verified Linux x86_64 and macOS arm64 standalone CLI archives, SHA256SUMS,",
  "optional SHA256SUMS.sig, install.sh, and manifest.json for a GitHub or HTTPS release.",
].join("\n");

const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.]+)?$/;
const DEFAULT_TEMPLATE = join(import.meta.dir, "install-machine-cli.sh");

export interface PackageMachineCliOptions {
  releaseUrl: string;
  accountUrl: string;
  output: string;
  inputDir?: string;
  version?: string;
  signingKeyFile?: string;
  templatePath?: string;
}

export interface StagedMachineCliManifest {
  version: string;
  releaseUrl: string;
  signed: boolean;
  installer: { name: string; sha256: string };
  targets: {
    "linux-x64": { name: string; sha256: string };
    "darwin-arm64": { name: string; sha256: string };
  };
}

function contains(directory: string, file: string): boolean {
  const path = relative(directory, file);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function externalKey(path: string, output: string): string {
  const supplied = resolve(path);
  const repository = realpathSync(repo);
  const destination = join(realpathSync(dirname(output)), basename(output));
  if (contains(repo, supplied) || contains(output, supplied)) {
    throw new Error("Keep the signing key outside the repository and output directory.");
  }
  requireFile(supplied);
  const key = realpathSync(supplied);
  if (contains(repository, key) || contains(destination, key)) {
    throw new Error("Keep the signing key outside the repository and output directory.");
  }
  return key;
}

function openssl(args: string[], failure: string): string {
  const result = Bun.spawnSync(["openssl", ...args], {
    stdin: new Uint8Array([10]),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!result.success) throw new Error(failure);
  return result.stdout.toString().trim();
}

function renderTemplate(template: string, values: Record<string, string>): string {
  for (const name of Object.keys(values)) {
    const marker = `@${name}@`;
    if (!template.includes(marker) || template.indexOf(marker) !== template.lastIndexOf(marker)) {
      throw new Error(`Installer template must contain exactly one ${marker} marker.`);
    }
  }
  return template.replace(/@(BOSUN_[A-Z_0-9]+)@/g, (_, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`Unexpected installer template marker: ${name}`);
    if (name === "BOSUN_RELEASE_PUBLIC_KEY") return value;
    return value.replaceAll("'", "'\"'\"'");
  });
}

function packTarGz(binaryPath: string, outArchive: string): void {
  const staging = mkdtempSync(join(tmpdir(), "bosun-cli-pack-"));
  try {
    const archiveBinary = join(staging, "bosun");
    copyFileSync(binaryPath, archiveBinary);
    chmodSync(archiveBinary, 0o755);
    utimesSync(archiveBinary, 0, 0);
    const uncompressed = outArchive.slice(0, -".gz".length);
    const owner =
      process.platform === "darwin"
        ? ["--uid", "0", "--gid", "0", "--uname", "", "--gname", ""]
        : ["--owner=0", "--group=0", "--numeric-owner"];
    const env = { ...process.env, COPYFILE_DISABLE: "1", TAR_OPTIONS: "", GZIP: "" };
    const tar = Bun.spawnSync(
      ["tar", "-cf", uncompressed, "--format", "ustar", ...owner, "-C", staging, "--", "bosun"],
      { env, stdin: "ignore", stderr: "inherit" },
    );
    if (tar.exitCode !== 0) {
      throw new Error(`tar failed for ${basename(outArchive)} (exit ${tar.exitCode})`);
    }
    const gzip = Bun.spawnSync(["gzip", "-n", "--", uncompressed], {
      env,
      stdin: "ignore",
      stderr: "inherit",
    });
    if (gzip.exitCode !== 0) {
      throw new Error(`gzip failed for ${basename(outArchive)} (exit ${gzip.exitCode})`);
    }
    chmodSync(outArchive, 0o644);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function stageMachineCliRelease(
  options: PackageMachineCliOptions,
): Promise<StagedMachineCliManifest> {
  const version = options.version ?? VERSION;
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(`Invalid release version: ${version}`);
  }
  const distribution = releaseDirectory(options.releaseUrl);
  const account = URL.parse(options.accountUrl);
  if (!account || account.protocol !== "https:" || account.origin !== options.accountUrl) {
    throw new Error("Expected an exact credential-free HTTPS account origin.");
  }

  const inputDir = resolve(options.inputDir ?? join(repo, "apps", "bosund", "dist"));
  const output = resolve(options.output);
  const templatePath = options.templatePath ?? DEFAULT_TEMPLATE;
  requireFile(templatePath);
  const template = await Bun.file(templatePath).text();

  const targets = ["linux-x64", "darwin-arm64"] as const;
  const sources = targets.map(target => {
    const binaryPath = join(inputDir, `bosun-${target}`);
    const stat = statSync(binaryPath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size === 0) {
      throw new Error(`Missing or empty CLI binary: ${binaryPath}`);
    }
    accessSync(binaryPath, constants.X_OK);
    return { target, binaryPath, archiveName: `bosun-${version}-${target}.tar.gz` };
  });

  let signingKey: string | undefined;
  let publicKey = "";
  if (options.signingKeyFile) {
    signingKey = externalKey(options.signingKeyFile, output);
    publicKey = openssl(
      ["pkey", "-in", signingKey, "-passin", "stdin", "-pubout"],
      "Could not read the release signing key.",
    );
    if (!/^-----BEGIN PUBLIC KEY-----\n(?:[A-Za-z0-9+/=]+\n)+-----END PUBLIC KEY-----$/.test(publicKey)) {
      throw new Error("Expected an OpenSSL PEM public key.");
    }
  }

  let stagedManifest!: StagedMachineCliManifest;
  await stageOutput(output, async staging => {
    const digests: Record<"linux-x64" | "darwin-arm64", { name: string; sha256: string }> = {
      "linux-x64": { name: "", sha256: "" },
      "darwin-arm64": { name: "", sha256: "" },
    };

    for (const item of sources) {
      const metaPath = `${item.binaryPath}.build.json`;
      if (!(await Bun.file(metaPath).exists())) {
        throw new Error(
          `Missing build metadata ${metaPath}. Build standalone TypeScript CLI artifacts with scripts/build-machine-cli.ts (Rust-only bosund binaries lack 'bosun join').`,
        );
      }
      const meta = (await Bun.file(metaPath).json()) as {
        target?: string;
        sha256?: string;
        runtime?: string;
      };
      if (meta.runtime !== "bun-standalone-ts") {
        throw new Error(
          `Refusing binary ${item.binaryPath} with runtime ${JSON.stringify(meta.runtime ?? "unknown")}: standalone machine CLI packages require runtime "bun-standalone-ts" built from apps/bosund/src/cli.ts (Rust-only binaries do not include 'bosun join').`,
        );
      }
      const actualBinSha = await sha256(item.binaryPath);
      if (meta.target !== item.target || meta.sha256 !== actualBinSha) {
        throw new Error(`Build metadata mismatch for ${item.binaryPath}`);
      }
      if (item.target === `${process.platform}-${process.arch}`) {
        const help = Bun.spawnSync([item.binaryPath, "help"], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const helpText = `${help.stdout.toString()}\n${help.stderr.toString()}`;
        if (!help.success || !helpText.includes("bosun join")) {
          throw new Error(
            `Refusing binary ${item.binaryPath}: 'help' output does not advertise 'bosun join'.`,
          );
        }
      }
      const archivePath = join(staging, item.archiveName);
      packTarGz(item.binaryPath, archivePath);
      const listed = Bun.spawnSync(["tar", "-tzf", archivePath], {
        env: { ...process.env, TAR_OPTIONS: "", GZIP: "" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      if (!listed.success || listed.stdout.toString() !== "bosun\n") {
        throw new Error(`Unexpected archive layout for ${item.archiveName}`);
      }
      digests[item.target] = {
        name: item.archiveName,
        sha256: await sha256(archivePath),
      };
    }

    const installerName = "install.sh";
    const installerPath = join(staging, installerName);
    const rendered = renderTemplate(template, {
      BOSUN_RELEASE_URL: distribution.href,
      BOSUN_ACCOUNT_URL: account.origin,
      BOSUN_LINUX_X64_ARCHIVE: digests["linux-x64"].name,
      BOSUN_LINUX_X64_SHA256: digests["linux-x64"].sha256,
      BOSUN_DARWIN_ARM64_ARCHIVE: digests["darwin-arm64"].name,
      BOSUN_DARWIN_ARM64_SHA256: digests["darwin-arm64"].sha256,
      BOSUN_REQUIRE_SIGNATURE: signingKey ? "1" : "0",
      BOSUN_RELEASE_PUBLIC_KEY: publicKey,
    });
    await Bun.write(installerPath, rendered);
    chmodSync(installerPath, 0o755);
    const installerSha = await sha256(installerPath);

    const manifestLines = [
      `${digests["darwin-arm64"].sha256}  ${digests["darwin-arm64"].name}`,
      `${digests["linux-x64"].sha256}  ${digests["linux-x64"].name}`,
      `${installerSha}  ${installerName}`,
    ]
      .sort()
      .join("\n") + "\n";

    const checksumPath = join(staging, "SHA256SUMS");
    await Bun.write(checksumPath, manifestLines);
    chmodSync(checksumPath, 0o644);

    if (signingKey) {
      const sigPath = join(staging, "SHA256SUMS.sig");
      openssl(
        ["dgst", "-sha256", "-sign", signingKey, "-passin", "stdin", "-out", sigPath, checksumPath],
        "Could not sign SHA256SUMS. Use an RSA or ECDSA signing key.",
      );
      const verifyPem = join(staging, ".verify.pem");
      await Bun.write(verifyPem, `${publicKey}\n`);
      openssl(
        ["dgst", "-sha256", "-verify", verifyPem, "-signature", sigPath, checksumPath],
        "Could not verify staged SHA256SUMS signature.",
      );
      unlinkSync(verifyPem);
      chmodSync(sigPath, 0o644);
    }

    stagedManifest = {
      version,
      releaseUrl: distribution.href,
      signed: Boolean(signingKey),
      installer: { name: installerName, sha256: installerSha },
      targets: digests,
    };
    const jsonManifestPath = join(staging, "manifest.json");
    await Bun.write(jsonManifestPath, `${JSON.stringify(stagedManifest, null, 2)}\n`);
    chmodSync(jsonManifestPath, 0o644);
  });

  return stagedManifest;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        "release-url": { type: "string" },
        "account-url": { type: "string" },
        output: { type: "string" },
        "input-dir": { type: "string" },
        version: { type: "string" },
        "signing-key-file": { type: "string" },
        help: { type: "boolean" },
      },
    });
    if (values.help) {
      console.log(usage);
    } else {
      if (!values["release-url"] || !values["account-url"] || !values.output) {
        throw new Error(usage);
      }
      const manifest = await stageMachineCliRelease({
        releaseUrl: values["release-url"],
        accountUrl: values["account-url"],
        output: values.output,
        ...(values["input-dir"] ? { inputDir: values["input-dir"] } : {}),
        ...(values.version ? { version: values.version } : {}),
        ...(values["signing-key-file"] ? { signingKeyFile: values["signing-key-file"] } : {}),
      });
      console.log(`Staged Bosun machine CLI release (${manifest.version}): ${resolve(values.output)}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
