// Copy and install command of "添加 Linux 服务器" in Connect a machine (#679). No UI imports: the module is tested with `bun test`.
//
// A Linux machine runs the Bosun daemon (bosund) and nothing else: there is no Linux client. The daemon is installed over SSH;
// pairing comes from a Bosun client that is already signed in, through the invitation command the dialog shows. Nothing here
// asks for a sign-in on the server. (The user does log in to the server over SSH; the pairing command needs that interactive
// terminal for its code check.)

/**
 * Where the verified Linux daemon installer lives, or `null` while it is not provisioned. This is the ONE place the install
 * command comes from. While it is `null` the dialog draws no install command: there is no public signed download directory yet
 * (docs/packaging.md "Stage the signed Linux server installer"; BOS-209 / BOS-705 track the release directory and signing
 * key). When the release maintainer publishes `install.sh`, set `url` to its exact HTTPS address, for example
 * `https://downloads.example.com/bosun/v0.1.0/install.sh` (that host is a placeholder), and the dialog shows
 * `curl -fsSL <url> | sh -s -- --skip-join`. `--skip-join` installs and starts the daemon at boot and leaves pairing to the
 * invitation command below it.
 */
export interface LinuxDaemonInstall { readonly url: string }
export const LINUX_DAEMON_INSTALL: LinuxDaemonInstall | null = null;

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const URL_SHAPE = /^https:\/\/([^/:]+)(?::([1-9][0-9]{0,4}))?((?:\/[A-Za-z0-9._~-]+)*)\/install\.sh$/;

// A plain https address ending in /install.sh: lowercase dotted host (no empty label), an optional port of 1 to 65535, path
// segments of unreserved characters only (no empty, `.` or `..` segment), and no credentials, query, fragment, quote, space
// or shell metacharacter, so the shown command is the same text a shell reads.
function plainInstallerUrl(url: string): boolean {
  const match = URL_SHAPE.exec(url);
  if (!match) return false;
  const [, host, port, path] = match;
  if (!host || !HOST.test(host)) return false;
  if (port !== undefined && Number(port) > 65_535) return false;
  return (path ?? "").split("/").every(segment => segment !== "." && segment !== "..");
}

/** The command to copy, or null when the installer is not provisioned (or the value is not a plain https installer address). */
export function linuxInstallCommand(config: LinuxDaemonInstall | null = LINUX_DAEMON_INSTALL): string | null {
  if (!config || !plainInstallerUrl(config.url)) return null;
  return `curl -fsSL ${config.url} | sh -s -- --skip-join`;
}

/**
 * The pairing command as shown. The installer puts `bosun` in `~/.local/bin` and does not change PATH, which a fresh SSH
 * session may not include, so after the install step the command names that path. Without an install step the daemon is
 * whatever the user installed and `bosun` is left as the client built it.
 */
export function linuxPairingCommand(command: string, install: string | null): string {
  return install && command.startsWith("bosun join ") ? `~/.local/bin/${command}` : command;
}

/**
 * The step's only line, drawn when it says what the board cannot: while no installer is provisioned there is no install command
 * to show, and this line is the one hint that the daemon has to be installed on the server first. With an installer the step is
 * the board's own (the two commands in order, then the waiting row) and there is no line.
 */
export function linuxRunLine(install: string | null): string | null {
  return install ? null : "在服务器的 SSH 终端安装守护进程后，运行：";
}

const BOX_CHARS_PER_LINE = 38;
const boxHeight = (command: string) => Math.max(60, 18 * Math.ceil(command.length / BOX_CHARS_PER_LINE) + 24);

/**
 * The dialog's height for centring: 128pt of title, footer and insets, the copy line (32pt with its gap; only without an installer), the command
 * boxes (a box is 60pt, or 18pt a line plus 24pt of padding once the command wraps; about 38 characters fit a line), 12pt
 * between boxes and the 36pt waiting row. `command` is the pairing command, empty while it is created.
 */
export function linuxStepHeight(install: string | null, command: string): number {
  return 128 + (install ? 0 : 32) + boxHeight(command || "x".repeat(2 * BOX_CHARS_PER_LINE)) + (install ? 12 + boxHeight(install) : 0) + 36;
}
