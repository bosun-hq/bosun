// Node's fs API preserves file modes and creates the installed executable link.
import { chmodSync, copyFileSync, cpSync, lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { appId, checkNativeRunner, checkNsh, client, clientVersion, command, git, stageOutput, stableTag } from "./release-tools";
import { productionRelayEndpoint, withProductionClient, withStagingClient } from "./package-client-relay";

const executable = "Bosun";

function copyInto(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}

export function installedDesktop(entry: string, id = appId, packageName = "bosun-client"): string {
  const lines = entry.split("\n");
  const exec = lines.indexOf("Exec=Bosun %u");
  if (exec < 0 || !lines.includes("MimeType=x-scheme-handler/bosun;") ||
      !lines.includes(`Icon=${id}`)) {
    throw new Error("Unexpected NSH desktop entry.");
  }
  lines[exec] = `Exec=/usr/bin/${packageName} %u`;
  return lines.join("\n");
}

export function normalizeDebModes(path: string): void {
  const entry = lstatSync(path);
  if (entry.isDirectory()) {
    chmodSync(path, 0o755);
    for (const name of readdirSync(path)) normalizeDebModes(join(path, name));
  } else if (entry.isFile()) {
    chmodSync(path, entry.mode & 0o111 ? 0o755 : 0o644);
  }
}

async function packageLinux(output: string, qa: boolean): Promise<void> {
  const production = qa ? undefined : productionRelayEndpoint();
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("Build the Linux client on x86-64 Ubuntu 24.04.");
  }
  if (!stableTag.test(`v${clientVersion}`)) throw new Error("Invalid client version.");
  if (process.env.NSH_RUNTIME) throw new Error("Unset NSH_RUNTIME to build the Bosun native runner.");
  checkNsh();
  const env = { ...process.env, BOSUN_RELEASE_STORAGE: qa ? "0" : "1", LC_ALL: "C", TAR_OPTIONS: "", SOURCE_DATE_EPOCH: git(["show", "-s", "--format=%ct", "HEAD"]) };
  const packageName = qa ? "bosun-client-staging" : "bosun-client";
  const id = qa ? `${appId}.dev` : appId;
  const desktopFile = `${id}.desktop`;
  const iconFile = `${id}.png`;
  const name = `${packageName}-${clientVersion}-linux-x64`;
  await stageOutput(output, async (staging) => {
    const work = join(staging, "work");
    mkdirSync(work);
    const build = (cwd: string) => command(["nsh", "package", "--target", "linux", "--id", id, "--out", work, "--icon",
      "assets/brand/app-icon-macos.png"], { cwd, env });
    if (production) await withProductionClient(client, production, build);
    else await withStagingClient(client, build);
    const payload = join(work, executable);
    const runner = join(payload, executable);
    const elf = Buffer.from(await Bun.file(runner).slice(0, 20).arrayBuffer());
    if (elf.length !== 20 || elf.subarray(0, 6).toString("hex") !== "7f454c460201" || elf.readUInt16LE(18) !== 62) {
      throw new Error("Expected an x86-64 Linux executable.");
    }
    await checkNativeRunner(runner);
    chmodSync(runner, 0o755);
    const metadata = await Bun.file(join(payload, "nsh/app.json")).json();
    if (metadata.id !== id || metadata.version !== clientVersion) throw new Error("Unexpected Linux app metadata.");

    command(["tar", "--sort=name", "--owner=0", "--group=0", "--numeric-owner",
      `--mtime=@${env.SOURCE_DATE_EPOCH}`, "-czf", join(staging, `${name}.tar.gz`), "-C", work, "--", executable], { env });

    // Resolve actual ELF dependencies against the build host's Debian symbols data.
    const control = `Package: ${packageName}\nArchitecture: amd64\nMaintainer: Bosun maintainers\n`;
    mkdirSync(join(work, "debian"));
    await Bun.write(join(work, "debian/control"), `Source: ${packageName}\nSection: utils\nPriority: optional\nMaintainer: Bosun maintainers\n\n${control}`);
    const result = command(["dpkg-shlibdeps", "-O", "-e", runner], { cwd: work, env, capture: true });
    const depends = result.split("\n").find((line) => line.startsWith("shlibs:Depends="))?.slice("shlibs:Depends=".length);
    if (!depends) throw new Error("Could not resolve Debian runtime dependencies.");

    const pkg = join(work, "deb");
    const installedApp = join(pkg, "usr/lib", packageName);
    mkdirSync(dirname(installedApp), { recursive: true });
    cpSync(payload, installedApp, { recursive: true });
    rmSync(join(installedApp, desktopFile));
    rmSync(join(installedApp, iconFile));
    const desktop = join(pkg, "usr/share/applications", desktopFile);
    mkdirSync(dirname(desktop), { recursive: true });
    await Bun.write(desktop, installedDesktop(await Bun.file(join(payload, desktopFile)).text(), id, packageName));
    command(["desktop-file-validate", desktop], { env });
    copyInto(join(payload, iconFile), join(pkg, "usr/share/icons/hicolor/1024x1024/apps", iconFile));

    const bin = join(pkg, "usr/bin");
    mkdirSync(bin, { recursive: true });
    symlinkSync(`../lib/${packageName}/${executable}`, join(bin, packageName));
    mkdirSync(join(pkg, "DEBIAN"));
    await Bun.write(join(pkg, "DEBIAN/control"), `${control}Version: ${clientVersion}
Section: utils
Priority: optional
Homepage: https://github.com/bosun-hq/bosun
Depends: ${depends}
Recommends: gnome-keyring | keepassxc, gstreamer1.0-plugins-base
Description: Bosun desktop client
 End-to-end encrypted desktop chat for agents on your machines.
`);
    // dpkg checks the control directory and preserves payload modes in the archive.
    normalizeDebModes(pkg);
    command(["dpkg-deb", "--root-owner-group", "--build", pkg, join(staging, `${name}.deb`)], { env });
    rmSync(work, { recursive: true });
  });
}

if (import.meta.main) {
  const [output, mode, ...extra] = process.argv.slice(2);
  if (!output || extra.length || mode !== undefined && mode !== "--staging") {
    throw new Error("Usage: bun scripts/package-linux.ts <new-output-directory> [--staging]");
  }
  await packageLinux(output, mode === "--staging");
}
