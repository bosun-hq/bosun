import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { UsageError } from "./args.ts";

// A canonical 16-byte base64url locator and an optional CRLF.
const MAX_INVITE_BYTES = 24;

function parseInvite(input: string): string {
  const locator = input.endsWith("\r\n") ? input.slice(0, -2) : input.endsWith("\n") ? input.slice(0, -1) : input;
  if (locator.length !== 22 || !/^[A-Za-z0-9_-]{21}[AQgw]$/.test(locator)) {
    throw new UsageError("Invalid invitation locator");
  }
  return locator;
}

export function readInviteFile(path: string): string {
  const bytes = Buffer.alloc(MAX_INVITE_BYTES + 1);
  let fd: number | undefined;
  try {
    // A held descriptor lets us reject symlinks and check the actual file before reading it.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) throw new Error();
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null);
      if (!read) break;
      size += read;
    }
    if (size > MAX_INVITE_BYTES) throw new UsageError("Invalid invitation locator");
    return parseInvite(bytes.toString("utf8", 0, size));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError("Invitation file must be a readable regular file owned by you with mode 0600");
  } finally {
    bytes.fill(0);
    if (fd !== undefined) closeSync(fd);
  }
}

export async function readInviteStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    const cancelled = new AbortController();
    const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const terminal = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
    terminal.once("SIGINT", () => cancelled.abort());
    terminal.once("close", () => cancelled.abort());
    try {
      process.stderr.write("Invitation locator: ");
      return parseInvite(await terminal.question("", { signal: cancelled.signal }));
    } catch (error) {
      if (cancelled.signal.aborted) throw new UsageError("Invitation input cancelled");
      throw error;
    } finally {
      terminal.close();
      process.stderr.write("\n");
    }
  }

  const bytes = Buffer.alloc(MAX_INVITE_BYTES);
  let size = 0;
  try {
    for await (const chunk of Bun.stdin.stream()) {
      if (chunk.length > bytes.length - size) throw new UsageError("Invalid invitation locator");
      bytes.set(chunk, size);
      size += chunk.length;
    }
    return parseInvite(bytes.toString("utf8", 0, size));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError("Could not read invitation from standard input");
  } finally {
    bytes.fill(0);
  }
}

const MAX_PAIR_CODE_BYTES = 512;

function trimLineEnding(input: string): string {
  const cleaned = input.endsWith("\r\n") ? input.slice(0, -2) : input.endsWith("\n") ? input.slice(0, -1) : input;
  const trimmed = cleaned.trim();
  if (!trimmed || trimmed.length > MAX_PAIR_CODE_BYTES) throw new UsageError("Invalid pairing code");
  return trimmed;
}

/** Reads a pairing short code, invitation locator, or #fragment pair URL from stdin without echo on TTYs. */
export async function readPairCodeStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    const cancelled = new AbortController();
    const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const terminal = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
    terminal.once("SIGINT", () => cancelled.abort());
    terminal.once("close", () => cancelled.abort());
    try {
      process.stderr.write("Pairing code or invitation: ");
      return trimLineEnding(await terminal.question("", { signal: cancelled.signal }));
    } catch (error) {
      if (cancelled.signal.aborted) throw new UsageError("Pairing code input cancelled");
      throw error;
    } finally {
      terminal.close();
      process.stderr.write("\n");
    }
  }

  const bytes = Buffer.alloc(MAX_PAIR_CODE_BYTES);
  let size = 0;
  try {
    for await (const chunk of Bun.stdin.stream()) {
      if (chunk.length > bytes.length - size) throw new UsageError("Invalid pairing code");
      bytes.set(chunk, size);
      size += chunk.length;
    }
    return trimLineEnding(bytes.toString("utf8", 0, size));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError("Could not read pairing code from standard input");
  } finally {
    bytes.fill(0);
  }
}
