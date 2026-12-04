import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b64u } from "@bosun/protocol";
import { readInviteFile } from "./join-invite.ts";
import { spawnLocalPty } from "./terminal/process.ts";
import { until } from "./testing/e2e.ts";

const locator = b64u(crypto.getRandomValues(new Uint8Array(16)));
const probe = `import { readInviteStdin } from "./src/join-invite.ts";
  try {
    const locator = await readInviteStdin();
    if (locator.length !== 22) process.exitCode = 2;
    else console.log("accepted");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }`;
const cwd = join(import.meta.dir, "..");

test("reads a canonical invitation from a private regular file without following symlinks", () => {
  const root = mkdtempSync(join(tmpdir(), "bosun-invite-"));
  try {
    const file = join(root, "invite");
    writeFileSync(file, `${locator}\r\n`, { mode: 0o600 });
    expect(readInviteFile(file)).toBe(locator);
    const symlink = join(root, "alias");
    symlinkSync(file, symlink);
    expect(() => readInviteFile(symlink)).toThrow("regular file");
    expect(() => readInviteFile(root)).toThrow("regular file");
    chmodSync(file, 0o644);
    expect(() => readInviteFile(file)).toThrow("mode 0600");
    chmodSync(file, 0o600);
    for (const line of [`${locator}\n\n`, `${locator.slice(0, -1)}B`, ` ${locator}`, ""]) {
      writeFileSync(file, line);
      expect(() => readInviteFile(file)).toThrow("Invalid invitation locator");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reads a bounded piped invitation and keeps it out of output", async () => {
  for (const [input, expected] of [[`${locator}\n`, 0], [`${locator}\nsecond line`, 2], ["", 2]] as const) {
    const proc = Bun.spawn([process.execPath, "-e", probe], { cwd, stdin: new Response(input), stdout: "pipe", stderr: "pipe" });
    const [status, out, err] = await Promise.all([
      proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
    ]);
    expect(status).toBe(expected);
    expect(out + err).not.toContain(locator);
    expect(expected === 0 ? out : err).toContain(expected === 0 ? "accepted" : "Invalid invitation locator");
  }
});

test("prompts on a real PTY without echoing input", async () => {
  const decoder = new TextDecoder();
  let output = "";
  const pty = spawnLocalPty([process.execPath, "-e", probe], cwd, { PATH: "/usr/bin:/bin", TERM: "xterm-256color" }, {
    cols: 80, rows: 24, onData(bytes) { output += decoder.decode(bytes, { stream: true }); return true; },
  });
  try {
    await until(() => output.includes("Invitation locator: "), 3000);
    expect(pty.write(Buffer.from(`${locator}\n`))).toBe(true);
    await until(() => output.includes("accepted"), 3000);
    expect(await pty.exited).toEqual({ code: 0, signal: null });
    expect(output).not.toContain(locator);
  } finally {
    await pty.close();
  }
});
