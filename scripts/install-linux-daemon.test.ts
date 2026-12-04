import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION } from "../apps/bosund/src/version.ts";
import { stageLinuxDaemonInstall } from "./package-linux-daemon-install";

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "the published installer verifies downloads, registers the daemon, and refuses a tampered archive",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bosun-linux-install-"));
    try {
      const commands = join(root, "commands");
      const home = join(root, "home");
      const output = join(root, "release");
      const archiveName = `bosun-${VERSION}-linux-x64.tar.gz`;
      const archive = join(root, archiveName);
      const key = join(root, "fixture-key.pem");
      const calls = join(root, "service-calls");
      mkdirSync(commands);
      mkdirSync(home);
      writeFileSync(join(commands, "curl"), `#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) destination="$2"; shift 2 ;;
    https://downloads.example.test/bosun/v*/SHA256SUMS*) name="\${1##*/}"; shift ;;
    https://downloads.example.test/bosun/v*/${archiveName}) name="\${1##*/}"; shift ;;
    *) shift ;;
  esac
done
cp -- "$BOSUN_FIXTURE_RELEASE/$name" "$destination"
`, { mode: 0o755 });
      writeFileSync(join(commands, "uname"), `#!/bin/sh
case "$1" in
  -s) echo Linux ;;
  -m) echo x86_64 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
      writeFileSync(join(root, "bosun"), `#!/bin/sh
case "$*" in
  "service install --headless") printf '%s\\n' "$*" >> "$BOSUN_FIXTURE_SERVICE_CALLS" ;;
  daemon) printf 'Started fixture daemon\\n' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
      const build = (argv: string[]) => Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
      expect(build(["tar", "-czf", archive, "-C", root, "bosun"]).success).toBe(true);
      expect(build(["openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", key]).success)
        .toBe(true);
      await stageLinuxDaemonInstall({
        archive,
        output,
        signingKeyFile: key,
        releaseUrl: `https://downloads.example.test/bosun/v${VERSION}/`,
        accountUrl: "https://accounts.example.test",
      });
      const env = {
        ...process.env,
        HOME: home,
        PATH: `${commands}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        BOSUN_ACCOUNT_URL: "https://staging.example.test",
        BOSUN_FIXTURE_RELEASE: output,
        BOSUN_FIXTURE_SERVICE_CALLS: calls,
      };
      const install = (targetHome = home) => Bun.spawnSync(["sh", join(output, "install.sh"), "--skip-join"], {
        env: { ...env, HOME: targetHome },
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const installed = install();
      expect(installed.stderr.toString()).toBe("");
      expect(installed.success).toBe(true);
      expect(installed.stdout.toString()).toContain("join --relay https://staging.example.test");
      const bin = join(home, ".local", "bin");
      const verifiedProgram = readlinkSync(join(bin, "bosun"));
      expect(await Bun.file(calls).text()).toBe("service install --headless\n");
      expect(build([join(bin, "bosund")]).stdout.toString()).toBe("Started fixture daemon\n");
      expect(install().success).toBe(true);
      expect(readlinkSync(join(bin, "bosun"))).toBe(verifiedProgram);

      const rejectedHome = join(root, "rejected-home");
      mkdirSync(rejectedHome);
      await Bun.write(join(output, archiveName), "tampered");
      const rejected = install(rejectedHome);
      expect(rejected.success).toBe(false);
      expect(rejected.stderr.toString()).toContain("SHA-256 did not match");
      expect(existsSync(join(rejectedHome, ".local"))).toBe(false);
      expect(await Bun.file(calls).text()).toBe("service install --headless\nservice install --headless\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
