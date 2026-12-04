import { expect, test } from "bun:test";
// Bun has no temporary-directory or file-mode API.
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexBunPath, findInstalledBun } from "./launch.ts";
import { codexShellPath, codexShellPathArgs } from "./shell-path.ts";

test("resolves bun from login startup under a minimal daemon environment", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "bosun-login-path-")));
  const bin = join(home, "login bin");
  const project = join(home, "project");
  const shell = join(home, "fixture-shell");
  let bunPath: ReturnType<typeof createCodexBunPath>;
  try {
    await Promise.all([mkdir(bin), mkdir(project)]);
    await Bun.write(join(home, ".bash_profile"), String.raw`
      [ "$(/bin/pwd -P)" = "$HOME" ] && [ -z "$BOSUN_TEST_TOKEN" ] || exit 1
      printf 'fixture startup output\n'
      export PATH="$HOME/login bin:relative::/usr/bin:/bin:/usr/sbin:/sbin"
      export BOSUN_PROFILE_TOKEN=fixture
    `);
    // A system login profile can change HOME before Bash loads the user's profile.
    // Use only the fixture startup file while exercising the probe's actual argv.
    await Bun.write(shell, `#!/bin/sh
[ "$#" -eq 4 ] && [ "$1" = -i ] && [ "$2" = -l ] && [ "$3" = -c ] || exit 1
. "$HOME/.bash_profile"
exec /bin/bash --noprofile --norc -c "$4"
`);
    await chmod(shell, 0o700);
    const executable = join(bin, "bun");
    await Bun.write(executable, '#!/bin/sh\ntest -z "$BOSUN_PROFILE_TOKEN" && test "$1" = test && printf "fixture bun"\n');
    await chmod(executable, 0o700);

    const path = await codexShellPath(
      { HOME: home, PATH: "/usr/bin:/bin", BOSUN_TEST_TOKEN: "fixture" },
      () => ({ shell, homedir: home, username: "fixture" }),
    );
    expect(path.split(":")).toEqual([bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
    const environment = { HOME: home };
    bunPath = createCodexBunPath(project, environment, path);
    expect(bunPath?.path.split(":").slice(2)).toEqual(path.split(":"));
    const tool = Bun.spawn(["/bin/sh", "-c", "bun test"], { env: { PATH: bunPath!.path }, stdout: "pipe", stderr: "ignore" });
    expect(await new Response(tool.stdout).text()).toBe("fixture bun");
    expect(await tool.exited).toBe(0);

    // The original login directory remains available for other tools.
    await Bun.write(join(bin, "fixture-normal-tool"), "#!/bin/sh\nexit 0\n");
    await chmod(join(bin, "fixture-normal-tool"), 0o755);
    await chmod(executable, 0o777);
    expect(findInstalledBun(project, environment, path)).not.toBe(await realpath(executable));
    environment.HOME = "relative"; // Prevent a system Bun from affecting the unavailable-installation case.
    bunPath!.refresh();
    const run = (command: string) => Bun.spawnSync(["/bin/sh", "-c", command], { env: { PATH: bunPath!.path } });
    expect(run("bun test").exitCode).toBe(127);
    expect(run("fixture-normal-tool").exitCode).toBe(0);
  } finally {
    bunPath?.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("an unavailable login shell falls back to absolute daemon and tool directories", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-login-path-"));
  try {
    const path = await codexShellPath(
      { HOME: home, PATH: "relative:/fixture/bin::/fixture/bin" },
      () => ({ shell: join(home, "missing-shell"), homedir: home, username: "fixture" }),
    );
    expect(path.split(":").slice(0, 2)).toEqual(["/fixture/bin", join(home, ".local", "bin")]);
    expect(path.split(":")).toContain(join(home, ".bun", "bin"));
    expect(path.split(":")).not.toContain("relative");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("encodes PATH as one TOML value regardless of directory characters", () => {
  const path = '/fixture/quoted"\\directory:/fixture/\n\x7f';
  const [flag, override] = codexShellPathArgs(path);
  expect(flag).toBe("-c");
  expect(Bun.TOML.parse(override!)).toEqual({ shell_environment_policy: { set: { PATH: path } } });
});
