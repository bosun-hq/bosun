// Node's fs and util APIs provide filesystem metadata and CLI parsing.
import { chmodSync, copyFileSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { VERSION } from "../apps/bosund/src/version.ts";
import { sha256 } from "./bosund-artifact";
import { releaseDirectory } from "./package-bosund";
import { repo, requireFile, stableTag, stageOutput } from "./release-tools";

const usage = [
  "Usage: bun scripts/package-linux-daemon-install.ts --archive <linux-x64.tar.gz>",
  "       --release-url <versioned-https-directory> --account-url <https-origin>",
  "       --signing-key-file <external-pem-file> --output <new-directory>",
].join("\n");

const archiveName = `bosun-${VERSION}-linux-x64.tar.gz`;
const manifestName = "SHA256SUMS";
const signatureName = "SHA256SUMS.sig";
const installerName = "install.sh";
const defaultTemplate = join(import.meta.dir, "install-linux-daemon.sh");

interface StageOptions {
  archive: string;
  releaseUrl: string;
  accountUrl: string;
  signingKeyFile: string;
  output: string;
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
  // Suppress OpenSSL diagnostics, including details about private key input.
  const result = Bun.spawnSync(["openssl", ...args], {
    stdin: new Uint8Array([10]), stdout: "pipe", stderr: "pipe",
  });
  if (!result.success) throw new Error(failure);
  return result.stdout.toString().trim();
}

function render(template: string, values: Record<string, string>): string {
  for (const name of Object.keys(values)) {
    const marker = `@${name}@`;
    if (!template.includes(marker) || template.indexOf(marker) !== template.lastIndexOf(marker)) {
      throw new Error(`Installer template must contain exactly one ${marker} marker.`);
    }
  }
  return template.replace(/@(BOSUN_[A-Z_0-9]+)@/g, (_, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`Unexpected installer template marker: ${name}`);
    // Scalar markers occur inside single-quoted shell assignments.
    return value.replaceAll("'", "'\"'\"'");
  });
}

export async function stageLinuxDaemonInstall(options: StageOptions, templatePath = defaultTemplate): Promise<void> {
  const tag = `v${VERSION}`;
  if (!stableTag.test(tag)) throw new Error("The daemon version must be a stable release.");
  const distribution = releaseDirectory(options.releaseUrl);
  if (distribution.pathname.split("/").at(-2) !== tag) {
    throw new Error(`The release directory must end in /${tag}/.`);
  }
  const account = URL.parse(options.accountUrl);
  if (!account || account.protocol !== "https:" || account.origin !== options.accountUrl) {
    throw new Error("Expected an exact credential-free HTTPS account origin.");
  }
  const archive = resolve(options.archive);
  if (basename(archive) !== archiveName) throw new Error(`Expected archive named ${archiveName}.`);
  requireFile(archive);
  const output = resolve(options.output);
  const key = externalKey(options.signingKeyFile, output);
  const publicKey = openssl(["pkey", "-in", key, "-passin", "stdin", "-pubout"], "Could not read the release signing key.");
  if (!/^-----BEGIN PUBLIC KEY-----\n(?:[A-Za-z0-9+/=]+\n)+-----END PUBLIC KEY-----$/.test(publicKey)) {
    throw new Error("Expected an OpenSSL PEM public key.");
  }

  requireFile(templatePath);
  const template = await Bun.file(templatePath).text();
  await stageOutput(output, async (staging) => {
    const stagedArchive = join(staging, archiveName);
    copyFileSync(archive, stagedArchive);
    chmodSync(stagedArchive, 0o644);
    const listed = Bun.spawnSync(["tar", "-tzf", stagedArchive], {
      env: { ...process.env, TAR_OPTIONS: "", GZIP: "" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    if (!listed.success || listed.stdout.toString() !== "bosun\n") {
      throw new Error("Expected an archive containing only the bosun executable.");
    }
    const archiveSha = await sha256(stagedArchive);
    const installer = join(staging, installerName);
    await Bun.write(installer, render(template, {
      BOSUN_RELEASE_URL: distribution.href,
      BOSUN_ACCOUNT_URL: account.origin,
      BOSUN_ARCHIVE: archiveName,
      BOSUN_ARCHIVE_SHA256: archiveSha,
      BOSUN_RELEASE_PUBLIC_KEY: publicKey,
    }));
    chmodSync(installer, 0o755);

    const manifest = join(staging, manifestName);
    const signature = join(staging, signatureName);
    await Bun.write(manifest, `${archiveSha}  ${archiveName}\n${await sha256(installer)}  ${installerName}\n`);
    openssl(["dgst", "-sha256", "-sign", key, "-passin", "stdin", "-out", signature, manifest],
      "Could not sign SHA256SUMS. Use an RSA or ECDSA signing key.");
    const publicKeyPath = join(staging, ".verify.pem");
    await Bun.write(publicKeyPath, `${publicKey}\n`);
    openssl(["dgst", "-sha256", "-verify", publicKeyPath, "-signature", signature, manifest],
      "Could not verify the staged SHA256SUMS signature.");
    unlinkSync(publicKeyPath);
    chmodSync(manifest, 0o644);
    chmodSync(signature, 0o644);
  });
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      archive: { type: "string" },
      "release-url": { type: "string" },
      "account-url": { type: "string" },
      "signing-key-file": { type: "string" },
      output: { type: "string" },
      help: { type: "boolean" },
    } });
    if (values.help) {
      console.log(usage);
    } else {
      if (!values.archive || !values["release-url"] || !values["account-url"] || !values["signing-key-file"] || !values.output) {
        throw new Error(usage);
      }
      await stageLinuxDaemonInstall({
        archive: values.archive, releaseUrl: values["release-url"], accountUrl: values["account-url"],
        signingKeyFile: values["signing-key-file"], output: values.output,
      });
      console.log(`Signed Linux installer files: ${resolve(values.output)}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
