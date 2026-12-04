// "添加 Linux 服务器" in Connect a machine (#679): what the server needs, and the one place the install command comes from.
// The module has no UI imports and apps/client is ignored by `bun test` (bunfig.toml), so this file lives here, where CI collects it.
// The dialog tests are in apps/client/Enrollment.test.tsx.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineInviteCommand, pairingSponsor } from "../../apps/client/src/enrollment/pairing";
import {
  LINUX_DAEMON_INSTALL, linuxInstallCommand, linuxPairingCommand, linuxRunLine, linuxStepHeight,
} from "../../apps/client/src/enrollment/linuxServer";

const URL_OK = "https://downloads.example.com/bosun/v0.1.0/install.sh";
const JOIN = "bosun join --invite AbCdEfGhIjKlMnOpQrStUv --relay 'https://relay.example.com'";

describe("install command", () => {
  test("is not provisioned yet: no URL, so no command", () => {
    expect(LINUX_DAEMON_INSTALL).toBeNull();
    expect(linuxInstallCommand()).toBeNull();
    expect(linuxInstallCommand(null)).toBeNull();
  });

  test("a provisioned https installer becomes the documented command, which installs without pairing", () => {
    expect(linuxInstallCommand({ url: URL_OK })).toBe(`curl -fsSL ${URL_OK} | sh -s -- --skip-join`);
    for (const url of [
      "https://downloads.example.com:8443/install.sh", "https://downloads.example.com:65535/install.sh", "https://a.example/install.sh",
      "https://203.0.113.7/bosun/install.sh", "https://downloads.example.com/Bosun_1.0~rc/v0.1.0/install.sh",
      "https://downloads.example.com/a..b/install.sh",
    ]) expect(linuxInstallCommand({ url })).toBe(`curl -fsSL ${url} | sh -s -- --skip-join`);
  });

  test("anything but a plain https installer address is treated as unprovisioned", () => {
    for (const url of [
      "", "http://downloads.example.com/install.sh", "https://downloads.example.com/", "https://downloads.example.com/bosun.sh",
      "https://downloads.example.com/install.sh?token=1", "https://downloads.example.com/install.sh#x",
      "https://user:pw@downloads.example.com/install.sh", "https://downloads.example.com/a b/install.sh",
      "https://downloads.example.com/$(id)/install.sh", "https://downloads.example.com/x';id;'/install.sh",
      "https://downloads.example.com/a`id`/install.sh", "https://downloads.example.com/a;id/install.sh",
      "https://downloads.example.com/a&b/install.sh", "https://downloads.example.com/a|b/install.sh",
      "https://downloads.example.com/install.sh\n", "https://downloads.example.com/install.sh | sh",
      "curl https://downloads.example.com/install.sh",
    ]) expect(linuxInstallCommand({ url })).toBeNull();
  });

  test("the validator is strict about case, ports, dot segments and hosts", () => {
    for (const url of [
      "HTTPS://downloads.example.com/install.sh", "https://Downloads.Example.com/install.sh", "https://downloads.example.com/INSTALL.SH",
      "https://downloads.example.com/Install.sh",
      "https://downloads.example.com:0/install.sh", "https://downloads.example.com:65536/install.sh", "https://downloads.example.com:99999/install.sh",
      "https://downloads.example.com:012/install.sh", "https://downloads.example.com:/install.sh", "https://downloads.example.com:123456/install.sh",
      "https://downloads.example.com/./install.sh", "https://downloads.example.com/../install.sh", "https://downloads.example.com/a/../b/install.sh",
      "https://downloads.example.com/a/./install.sh", "https://downloads.example.com//install.sh", "https://downloads.example.com/a//install.sh",
      "https://downloads..example.com/install.sh", "https://.example.com/install.sh", "https://example.com./install.sh",
      "https://-example.com/install.sh", "https://example-.com/install.sh", "https:///install.sh", "https://[::1]/install.sh",
      "https://exa_mple.com/install.sh", "https://downloads.example.com/%2e%2e/install.sh",
    ]) expect(linuxInstallCommand({ url })).toBeNull();
  });

  test("no command is written anywhere else: the dialog draws only what the constant provides", async () => {
    const dialog = await Bun.file(new URL("../../apps/client/src/ui/enrollment/MachineDialogs.tsx", import.meta.url)).text();
    expect(dialog).not.toMatch(/curl|install\.sh|https?:\/\/|\| *sh\b/);
    // The prop is the address, not a command, and goes through the validator before anything is drawn.
    expect(dialog).toContain("linuxInstall?: LinuxDaemonInstall | null");
    expect(dialog).toMatch(/linuxInstallCommand\(props\.linuxInstall\)/);
    expect(dialog).not.toMatch(/install\?: string/);
    const module = await Bun.file(new URL("../../apps/client/src/enrollment/linuxServer.ts", import.meta.url)).text();
    const code = module.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(code.match(/curl -fsSL/g)).toHaveLength(1);
  });
});

describe("pairing command", () => {
  test("without an install step it is the command as the client built it", () => {
    expect(linuxPairingCommand(JOIN, null)).toBe(JOIN);
  });

  test("after the install step it names the directory the installer uses, which a fresh SSH session may not have on PATH", () => {
    expect(linuxPairingCommand(JOIN, "curl …")).toBe(`~/.local/bin/${JOIN}`);
    expect(linuxPairingCommand("something else", "curl …")).toBe("something else");
  });
});

describe("run line", () => {
  test("without an installer it is the one hint that the daemon must be installed first, and makes no claim about a download", () => {
    expect(linuxRunLine(null)).toBe("在服务器的 SSH 终端安装守护进程后，运行：");
    expect(linuxRunLine(null)).not.toMatch(/下载|curl|http|依次/);
  });

  test("with an installer the step is the board's own: no line at all", () => {
    expect(linuxRunLine("install command")).toBeNull();
  });

  test("never asks for a sign-in on the server and never mentions a Linux desktop app", () => {
    expect(linuxRunLine(null)).not.toMatch(/登录|sign in|log ?in|桌面|客户端|GTK|AppImage|Flatpak/i);
  });

  test("the sources carry no mention of a Linux desktop app", async () => {
    for (const path of ["src/enrollment/linuxServer.ts", "src/ui/enrollment/MachineDialogs.tsx"]) {
      const text = await Bun.file(new URL(`../../apps/client/${path}`, import.meta.url)).text();
      expect(text).not.toMatch(/GTK|desktop app|AppImage|Flatpak/i);
    }
  });
});

const LOCATOR = "AbCdEfGhIjKlMnOpQrStUv";

describe("the join command the dialog shows (the same builder the sponsor uses)", () => {
  test("a valid 22-character base64url locator and a /ws relay give the one command, with the origin in single quotes", () => {
    expect(machineInviteCommand(LOCATOR, "wss://relay.example.com/ws")).toBe(`bosun join --invite ${LOCATOR} --relay 'wss://relay.example.com'`);
    expect(machineInviteCommand("_-_-_-_-_-_-_-_-_-_-_-", "wss://relay.example.com:8443/ws"))
      .toBe("bosun join --invite _-_-_-_-_-_-_-_-_-_-_- --relay 'wss://relay.example.com:8443'");
    expect(machineInviteCommand(LOCATOR, "wss://relay.example.com/ws?x=1#y")).toBe(`bosun join --invite ${LOCATOR} --relay 'wss://relay.example.com'`);
  });

  test("only a valid base64url locator of 16 bytes is accepted", () => {
    const relay = "wss://relay.example.com/ws";
    for (const locator of [
      "", "short", `${LOCATOR}A`, LOCATOR.slice(1), `${LOCATOR.slice(0, 21)}=`, `${LOCATOR.slice(0, 21)}+`, `${LOCATOR.slice(0, 21)}/`,
      `${LOCATOR.slice(0, 21)} `, `${LOCATOR.slice(0, 21)}\n`, `${LOCATOR.slice(0, 21)};`, `${LOCATOR.slice(0, 21)}'`, `${LOCATOR.slice(0, 21)}$`,
      `${LOCATOR.slice(0, 21)}\``, `${LOCATOR.slice(0, 20)}$(`, "é".repeat(22), `${LOCATOR} --x`,
    ]) expect(machineInviteCommand(locator, relay)).toBeNull();
  });

  test("hostile relay addresses never produce a command", () => {
    for (const relay of [
      "wss://h'$(id)'.x/ws", "wss://h`id`.x/ws", "wss://h;id.x/ws", "wss://h$(id).x/ws", "wss://h&id.x/ws", "wss://h|id.x/ws",
      "wss://h id.x/ws", "wss://h\tid.x/ws".replace("\t", " "), "wss://h,id.x/ws", "wss://h\"id\".x/ws", "wss://h*.x/ws", "wss://h!.x/ws",
      "wss://h_x.example/ws",
      "wss://relay.example.com/other", "wss://relay.example.com/", "wss://relay.example.com", "wss://relay.example.com/ws/extra",
      "wss://relay.example.com/ws2", "wss://relay.example.com/%77s", "wss://relay.example.com/ws/../x",
      "", "not a url", "relay.example.com/ws", "wss:///ws",
    ]) expect(machineInviteCommand(LOCATOR, relay)).toBeNull();
  });

  test("whatever the address, a command contains no quote, backtick, dollar, semicolon, whitespace, backslash or credential", () => {
    for (const relay of [
      "wss://user:pw@relay.example.com/ws", "wss://user@relay.example.com/ws", "wss://relay.example.com\\ws", "wss://relay.example.com/ws\n",
      "wss://rel\nay.example.com/ws", "wss://rel\tay.example.com/ws", "wss://relay.example.com:8443/ws", "wss://[::1]:8443/ws", "ws://127.0.0.1:9/ws",
      "WSS://RELAY.EXAMPLE.COM/ws", "wss://é.example/ws",
    ]) {
      const command = machineInviteCommand(LOCATOR, relay);
      if (command === null) continue;
      expect(command.startsWith(`bosun join --invite ${LOCATOR} --relay '`)).toBe(true);
      const origin = command.slice(command.indexOf("'") + 1, -1);
      expect(command.endsWith("'")).toBe(true);
      expect(origin).toMatch(/^wss?:\/\/[a-z0-9.:[\]-]+$/);
      expect(command).not.toMatch(/[`$;\\\n\r\t@]|pw|user/);
      expect(command.match(/'/g)).toHaveLength(2);
    }
    expect(machineInviteCommand(LOCATOR, "wss://user:pw@relay.example.com/ws")).toBe(`bosun join --invite ${LOCATOR} --relay 'wss://relay.example.com'`);
  });

  test("the sponsor offers an invitation only for an address the builder accepts (the dialog shows nothing otherwise)", () => {
    const sponsor = (socketUrl: string) => pairingSponsor({
      relay: { socketUrl } as never, identity: {} as never, claim: {} as never,
    });
    // The adapters open no connection until an invitation is asked for.
    const valid = sponsor("wss://relay.example.com/ws");
    expect(valid.inviteMachine).toBeFunction();
    valid.close();
    for (const url of ["wss://h'$(id)'.x/ws", "wss://h`id`.x/ws", "wss://h;id.x/ws", "wss://relay.example.com/other", "wss://relay.example.com/"]) {
      const adapter = sponsor(url);
      expect(adapter.inviteMachine).toBeUndefined();
      adapter.close();
    }
  });
});

async function run(argv: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}

describe("the shown commands exist", () => {
  test("the installer takes --skip-join and refuses anything else with its usage line", async () => {
    const script = new URL("../../scripts/install-linux-daemon.sh", import.meta.url).pathname;
    const bad = await run(["sh", script, "--invite", "x"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("usage: sh install.sh [--skip-join]");
    const extra = await run(["sh", script, "--skip-join", "--invite"]);
    expect(extra.err).toContain("usage: sh install.sh [--skip-join]");
    // The accepted flag gets past argument parsing (the unpinned template then stops it for another reason, before any download).
    const ok = await run(["sh", script, "--skip-join"]);
    expect(ok.code).toBe(1);
    expect(ok.err).not.toContain("usage:");
  });

  test("the installer links bosun into ~/.local/bin, so a fresh SSH session may not find it by name", async () => {
    const script = await Bun.file(new URL("../../scripts/install-linux-daemon.sh", import.meta.url)).text();
    expect(script).toContain('bin_dir="$HOME/.local/bin"');
    expect(script).not.toMatch(/\.profile|\.bashrc|\.zshrc|PATH=/);
  });

  test("bosun join knows --invite and --relay (naming both with another mode is a usage error, not an unknown option)", async () => {
    const home = mkdtempSync(join(tmpdir(), "bosun-join-usage-"));
    try {
      const cli = new URL("../../apps/bosund/src/cli.ts", import.meta.url).pathname;
      const both = await run([process.execPath, cli, "join", "--words", "--invite", LOCATOR, "--relay", "https://relay.example.com"], { BOSUN_HOME: home, HOME: home });
      expect(both.code).toBe(2);
      expect(both.err).toContain("usage: bosun join ");
      expect(both.err).toContain("--invite-stdin | --invite-file PATH | --invite LOCATOR");
      expect(both.err).not.toContain("unknown option");
      const unknown = await run([process.execPath, cli, "join", "--nope"], { BOSUN_HOME: home, HOME: home });
      expect(unknown.err).toContain("unknown option: --nope");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe("dialog height", () => {
  test("grows with the install box and with a command that wraps, and drops the copy line when there is an installer", () => {
    const install = "curl -fsSL https://downloads.example.com/install.sh | sh -s -- --skip-join";
    const base = linuxStepHeight(null, JOIN);
    expect(linuxStepHeight(install, JOIN)).toBeGreaterThan(base);
    expect(linuxStepHeight(install, JOIN)).toBe(base - 32 + 12 + 60);
    expect(linuxStepHeight(null, "x".repeat(200))).toBeGreaterThan(base);
    expect(linuxStepHeight(null, "")).toBeGreaterThanOrEqual(linuxStepHeight(null, "short"));
  });
});
