import { describe, expect, test } from "bun:test";
import { canonicalBytes } from "@bosun/crypto";
import { ProtocolError } from "@bosun/protocol";
import { SignedCommandDataSource } from "../../apps/client/src/commands/data-source";
import type { FileRequest, VerifiedFileResult } from "../../apps/client/src/commands/file-results";
import { LIVE_SEARCH_LIMITS, LiveFilePreviews } from "../../apps/client/src/data/live-files";
import type { ConnectionState } from "../../apps/client/src/data/types";

const THREAD = "thr_search";
const MACHINE = "dev_writer";
const encoder = new TextEncoder();

type Entry = { name: string; kind: "file" } | { name: string; kind: "directory"; truncated: boolean; children: Entry[] };
type Reply = string | { format: "binary" } | ProtocolError | ((signal?: AbortSignal) => Promise<VerifiedFileResult>);

/** A §5.6 tree in its canonical order: directories first, then files, each by name bytes. */
function tree(paths: readonly string[]): Entry[] {
  const root: Entry[] = [];
  for (const path of paths) {
    const parts = path.split("/");
    let level = root;
    for (const [index, name] of parts.entries()) {
      if (index === parts.length - 1) {
        level.push({ name, kind: "file" });
        break;
      }
      let directory = level.find((entry): entry is Extract<Entry, { kind: "directory" }> => entry.kind === "directory" && entry.name === name);
      if (!directory) level.push(directory = { name, kind: "directory", truncated: false, children: [] });
      level = directory.children;
    }
  }
  const order = (entries: Entry[]): Entry[] => entries
    .map(entry => entry.kind === "directory" ? { ...entry, children: order(entry.children) } : entry)
    .sort((a, b) => a.kind !== b.kind ? (a.kind === "directory" ? -1 : 1) : Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  return order(root);
}

/** Like the real file command client, a read in flight rejects as soon as its signal aborts. */
function abortable<T>(signal: AbortSignal | undefined, reply: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new ProtocolError("cancelled", "File read cancelled"));
    if (signal?.aborted) return cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    reply().then(resolve, reject);
  });
}

function harness(files: Record<string, Reply>, options: { connection?: ConnectionState; names?: Record<string, string> } = {}) {
  const requests: FileRequest[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  let epoch = 0;
  let writer: string | undefined = MACHINE;
  const identity = {
    recordContext: (thread: string) => {
      if (thread !== THREAD) throw new ProtocolError("not_found", "unknown thread");
      return {
        keyring: { writer, current: { fromEpoch: epoch } },
        list: { requireActive: () => ({ role: "machine" }) },
      };
    },
  };
  const ok = (format: VerifiedFileResult["format"], bytes: Uint8Array): VerifiedFileResult =>
    ({ format, bytes, digest: new Uint8Array(32), truncated: false });
  const commands = {
    readFile: (target: string, request: FileRequest, signal?: AbortSignal): Promise<VerifiedFileResult> => abortable(signal, async () => {
      expect(target).toBe(MACHINE);
      requests.push(request);
      signals.push(signal);
      if (request.op === "fs.listTree") return ok("tree", canonicalBytes(tree(Object.keys(files))));
      const reply = files[request.path];
      if (reply === undefined) throw new ProtocolError("not_found", "missing");
      if (reply instanceof ProtocolError) throw reply;
      if (typeof reply === "function") return reply(signal);
      if (typeof reply === "object") return ok("binary", new Uint8Array());
      return ok("utf8", encoder.encode(reply));
    }),
  };
  const names = options.names ?? { [MACHINE]: "dev-vm" };
  const previews = new LiveFilePreviews(identity as never, commands as never, () => options.connection ?? "connected", undefined,
    machine => names[machine]);
  previews.searchLimits = { ...LIVE_SEARCH_LIMITS, busyDelayMs: 1 };
  return {
    previews, requests, signals,
    reads: () => requests.filter(request => request.op === "fs.readFile").map(request => request.path),
    rotate: () => { epoch++; },
    drop: () => { writer = undefined; },
  };
}

describe("live project search", () => {
  test("names mode lists the tree once and reads no file", async () => {
    const h = harness({ "src/sign.py": "def sign(): pass", "tests/test_sign.py": "", "README.md": "sign here" });
    const matches = await h.previews.searchFiles(THREAD, "SIGN", "names");
    expect(matches).toEqual([{ path: "src/sign.py" }, { path: "tests/test_sign.py" }]);
    expect(h.requests).toEqual([{ op: "fs.listTree", thread: THREAD, epoch: 0, path: "" }]);
  });

  test("an empty query asks the machine nothing", async () => {
    const h = harness({ "a.txt": "x" });
    expect(await h.previews.searchFiles(THREAD, "   ", "contents")).toEqual([]);
    expect(h.requests).toEqual([]);
  });

  test("contents mode reads text samples, reports lines and skips binary or refused files", async () => {
    const h = harness({
      "docs/notes.md": "first\nverify_signature here\nlast",
      "logo.png": "verify_signature",
      "data.bin.txt": { format: "binary" },
      ".secret/blocked.txt": new ProtocolError("denied", "denied"),
      "huge.txt": new ProtocolError("too_large", "too large"),
      "src/pay.py": "x = 1\r\n  return verify_signature(payload)",
    });
    const matches = await h.previews.searchFiles(THREAD, "verify_signature", "contents");
    expect(matches).toEqual([
      { path: "docs/notes.md", line: 2, excerpt: "verify_signature here" },
      { path: "src/pay.py", line: 2, excerpt: "return verify_signature(payload)" },
    ]);
    // An image is never read for a content search.
    expect(h.reads()).not.toContain("logo.png");
    expect(h.reads()).toContain("huge.txt");
    expect(h.requests.every(request => request.epoch === 0 && request.thread === THREAD)).toBe(true);
  });

  test("a file with a NUL or malformed UTF-8 is skipped", async () => {
    const h = harness({
      "a.txt": async () => ({ format: "utf8", bytes: Uint8Array.of(0x6e, 0x65, 0xff), digest: new Uint8Array(32), truncated: false }),
      "b.txt": "needle\0",
      "c.txt": "a needle",
    });
    expect(await h.previews.searchFiles(THREAD, "needle", "contents")).toEqual([{ path: "c.txt", line: 1, excerpt: "a needle" }]);
  });

  test("stops at the match cap", async () => {
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, index) =>
      [`f${String(index).padStart(2, "0")}.txt`, Array.from({ length: 5 }, () => "hit").join("\n")]));
    const h = harness(files);
    const matches = await h.previews.searchFiles(THREAD, "hit", "contents");
    expect(matches).toHaveLength(LIVE_SEARCH_LIMITS.matches);
    expect(h.reads()).toHaveLength(LIVE_SEARCH_LIMITS.matches / 5);
  });

  test("reads at most the file cap", async () => {
    const files = Object.fromEntries(Array.from({ length: 260 }, (_, index) => [`f${String(index).padStart(3, "0")}.txt`, "nothing"]));
    files["f259.txt"] = "needle";
    const h = harness(files);
    expect(await h.previews.searchFiles(THREAD, "needle", "contents")).toEqual([]);
    expect(h.reads()).toHaveLength(LIVE_SEARCH_LIMITS.files);
  });

  test("stops once the byte budget is spent", async () => {
    const big = "x".repeat(1024);
    const h = harness({ "a.txt": big, "b.txt": big, "c.txt": big, "d.txt": "needle" });
    h.previews.searchLimits = { ...h.previews.searchLimits, bytes: 2048 };
    expect(await h.previews.searchFiles(THREAD, "needle", "contents")).toEqual([]);
    expect(h.reads()).toEqual(["a.txt", "b.txt"]);
  });

  test("a busy machine is asked again", async () => {
    let busy = 2;
    const h = harness({
      "a.txt": async () => {
        if (busy-- > 0) throw new ProtocolError("busy", "Too many file reads");
        return { format: "utf8", bytes: encoder.encode("needle"), digest: new Uint8Array(32), truncated: false };
      },
    });
    expect(await h.previews.searchFiles(THREAD, "needle", "contents")).toEqual([{ path: "a.txt", line: 1, excerpt: "needle" }]);
    expect(h.reads()).toEqual(["a.txt", "a.txt", "a.txt"]);
  });

  test("a machine that stays busy ends the search", async () => {
    const h = harness({ "a.txt": new ProtocolError("busy", "Too many file reads") });
    h.previews.searchLimits = { ...h.previews.searchLimits, busyRetries: 2 };
    await expect(h.previews.searchFiles(THREAD, "needle", "contents")).rejects.toMatchObject({ code: "busy" });
    expect(h.reads()).toHaveLength(3);
  });

  test("cancelling rejects, aborts the read in flight and reads nothing more", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    const h = harness({
      "a.txt": signal => new Promise((_, reject) => {
        started();
        signal?.addEventListener("abort", () => reject(new ProtocolError("cancelled", "File read cancelled")), { once: true });
      }),
      "b.txt": "needle",
    });
    const search = h.previews.searchFiles(THREAD, "needle", "contents", controller.signal);
    await reading;
    controller.abort();
    await expect(search).rejects.toMatchObject({ code: "cancelled" });
    expect(h.signals.at(-1)?.aborted).toBe(true);
    expect(h.reads()).toEqual(["a.txt"]);
  });

  test("an aborted signal asks nothing", async () => {
    const h = harness({ "a.txt": "needle" });
    const controller = new AbortController();
    controller.abort();
    await expect(h.previews.searchFiles(THREAD, "needle", "names", controller.signal)).rejects.toMatchObject({ code: "cancelled" });
    expect(h.requests).toEqual([]);
  });

  test("running out of time returns the matches found so far", async () => {
    const h = harness({
      "a.txt": "needle",
      "b.txt": () => new Promise(() => {}),
      "c.txt": "needle",
    });
    h.previews.searchLimits = { ...h.previews.searchLimits, deadlineMs: 30 };
    expect(await h.previews.searchFiles(THREAD, "needle", "contents")).toEqual([{ path: "a.txt", line: 1, excerpt: "needle" }]);
    expect(h.reads()).toEqual(["a.txt", "b.txt"]);
  });

  test("a listing that does not arrive in time is a timeout", async () => {
    const h = harness({});
    const commands = { readFile: (_target: string, _request: FileRequest, signal?: AbortSignal) => abortable(signal, () => new Promise(() => {})) };
    const previews = new LiveFilePreviews((h.previews as unknown as { identity: never }).identity, commands as never, () => "connected");
    previews.searchLimits = { ...LIVE_SEARCH_LIMITS, deadlineMs: 20 };
    await expect(previews.searchFiles(THREAD, "x", "names")).rejects.toMatchObject({ code: "timeout" });
  });

  test("offline, a lost writer or a new epoch ends the search", async () => {
    await expect(harness({ "a.txt": "x" }, { connection: "offline" }).previews.searchFiles(THREAD, "x", "contents"))
      .rejects.toMatchObject({ code: "offline" });

    const rotated = harness({ "a.txt": "x", "b.txt": "x" });
    const files = rotated.previews;
    const original = (files as unknown as { commands: { readFile: (...args: unknown[]) => Promise<VerifiedFileResult> } }).commands;
    const read = original.readFile;
    original.readFile = async (...args) => {
      const result = await read(...args);
      if ((args[1] as FileRequest).path === "a.txt") rotated.rotate();
      return result;
    };
    await expect(files.searchFiles(THREAD, "x", "contents")).rejects.toMatchObject({ code: "stale" });

    const dropped = harness({ "a.txt": "x" });
    dropped.drop();
    await expect(dropped.previews.searchFiles(THREAD, "x", "names")).rejects.toMatchObject({ code: "not_found" });
  });

  test("a transport failure is not mistaken for a skipped file", async () => {
    const h = harness({ "a.txt": new ProtocolError("not_sent", "Relay did not accept the file read"), "b.txt": "x" });
    await expect(h.previews.searchFiles(THREAD, "x", "contents")).rejects.toMatchObject({ code: "not_sent" });
    expect(h.reads()).toEqual(["a.txt"]);
  });
});

describe("worktree access of file reads", () => {
  test("a read the writer cannot serve for its directory is reported, and a served one withdraws it", async () => {
    const h = harness({ "a.txt": new ProtocolError("unavailable", "gone"), "b.txt": new ProtocolError("not_readable", "no access"),
      "c.txt": new ProtocolError("denied", "denied"), "d.txt": "fine" });
    const heard: [string, boolean][] = [];
    const stop = h.previews.watchWorktreeAccess((thread, refused) => heard.push([thread, refused]));
    for (const path of ["a.txt", "b.txt", "c.txt"]) await expect(h.previews.readFile(THREAD, path)).rejects.toThrow();
    // A refusal about the file itself says nothing about the directory.
    expect(heard).toEqual([[THREAD, true], [THREAD, true]]);
    await h.previews.listFiles(THREAD);
    expect(heard.at(-1)).toEqual([THREAD, false]);
    stop();
    await h.previews.listFiles(THREAD);
    expect(heard).toHaveLength(3);
  });
});

describe("live open-in-editor", () => {
  test("answers with the reason instead of failing, naming the machine that holds the file", async () => {
    const h = harness({});
    expect(await h.previews.openFileInEditor(THREAD, "src/sign.py")).toBe("文件在 dev-vm 上，实时连接不能在那台机器上启动编辑器");
    expect(await harness({}, { names: {} }).previews.openFileInEditor(THREAD, "src/sign.py"))
      .toBe("文件在 线程所在的机器 上，实时连接不能在那台机器上启动编辑器");
    expect(h.requests).toEqual([]);
  });

  test("an unknown thread or an invalid path cannot be located", async () => {
    const h = harness({});
    for (const path of ["", "/etc/passwd", "../x", "a//b", "a/./b", "a\\b"]) {
      expect(await h.previews.openFileInEditor(THREAD, path)).toBe("无法确定项目或文件位置");
    }
    expect(await h.previews.openFileInEditor("thr_other", "a.txt")).toBe("无法确定项目或文件位置");
  });
});

describe("signed source file ports", () => {
  const services = (extra: Record<string, unknown>) => ({ ...extra }) as never;

  test("draws no fetch port when the source has none, and forwards one that exists", async () => {
    expect(new SignedCommandDataSource(services({}), {} as never, {} as never).fetchFile).toBeUndefined();
    const calls: unknown[][] = [];
    const source = new SignedCommandDataSource(services({ fetchFile: async (...args: unknown[]) => { calls.push(args); } }), {} as never, {} as never);
    await source.fetchFile?.("thr", "itm", "file");
    expect(calls).toEqual([["thr", "itm", "file"]]);
  });

  test("passes the search signal through", async () => {
    let seen: AbortSignal | undefined;
    const controller = new AbortController();
    const source = new SignedCommandDataSource(services({
      searchFiles: async (_thread: string, _query: string, _mode: string, signal?: AbortSignal) => { seen = signal; return []; },
    }), {} as never, {} as never);
    await source.searchFiles("thr", "q", "contents", controller.signal);
    expect(seen).toBe(controller.signal);
  });
});
