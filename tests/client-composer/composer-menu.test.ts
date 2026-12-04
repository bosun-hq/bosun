import { describe, expect, test } from "bun:test";
import {
  buildFileMenuEntries,
  buildLocalCommands,
  canMentionThreadFiles,
  clearCommandTrigger,
  collectDirectoryPaths,
  composerPlaceholder,
  decideMenuEnter,
  detectComposerTrigger,
  fileListErrorMessage,
  filterLocalCommands,
  firstEnabledIndex,
  fuzzyMatch,
  inferCursorAfterEdit,
  insertDirectoryPrefix,
  insertFileMention,
  isInsideCodeContext,
  isSafeProjectRelativePath,
  mentionedTriggerSymbols,
  navigateParentDirectoryPrefix,
  nextEnabledIndex,
  parseRecentFilesMap,
  RECENT_FILES_KEY,
  reconcileMentionEdit,
  recordRecentFileInMap,
  removeMentionToken,
  sanitizeFileTree,
  splitHighlightSegments,
} from "../../apps/client/src/data/composer-menu";
import { clearAllRecentFiles, createRecentFilesStore, registerRecentFilesStore } from "../../apps/client/src/data/recent-files";
import type { FileNode } from "../../apps/client/src/data/files";

const sampleTree: FileNode[] = [
  {
    name: "src",
    path: "src",
    kind: "directory",
    children: [
      {
        name: "ui",
        path: "src/ui",
        kind: "directory",
        children: [
          { name: "Composer.tsx", path: "src/ui/Composer.tsx", kind: "file" },
          { name: "ComposerMenu.tsx", path: "src/ui/ComposerMenu.tsx", kind: "file" },
          { name: "NewThread.tsx", path: "src/ui/NewThread.tsx", kind: "file" },
        ],
      },
      { name: "store.ts", path: "src/store.ts", kind: "file" },
    ],
  },
  { name: "README.md", path: "README.md", kind: "file" },
  { name: "package.json", path: "package.json", kind: "file" },
];

describe("detectComposerTrigger", () => {
  test("triggers @ at start of message, after space, and after newline", () => {
    expect(detectComposerTrigger("@", 1)).toEqual({ kind: "file", start: 0, end: 1, query: "" });
    expect(detectComposerTrigger("@src/ui", 7)).toEqual({ kind: "file", start: 0, end: 7, query: "src/ui" });
    expect(detectComposerTrigger("please check @comp", 18)).toEqual({ kind: "file", start: 13, end: 18, query: "comp" });
    expect(detectComposerTrigger("line 1\n@README", 14)).toEqual({ kind: "file", start: 7, end: 14, query: "README" });
    expect(detectComposerTrigger("see @src/store.ts now", 17)).toEqual({ kind: "file", start: 4, end: 17, query: "src/store.ts" });
  });

  test("never triggers @ inside emails, identifiers, paths, or double-@", () => {
    expect(detectComposerTrigger("user@example.com", 16)).toBeNull();
    expect(detectComposerTrigger("user@example.com", 5)).toBeNull();
    expect(detectComposerTrigger("foo@bar", 7)).toBeNull();
    expect(detectComposerTrigger("assets/icon@2x.png", 18)).toBeNull();
    expect(detectComposerTrigger("@@", 2)).toBeNull();
    expect(detectComposerTrigger("@foo@bar", 8)).toBeNull();
  });

  test("triggers / only at start of message (ignoring leading spaces/tabs)", () => {
    expect(detectComposerTrigger("/", 1)).toEqual({ kind: "command", start: 0, end: 1, query: "" });
    expect(detectComposerTrigger("/mo", 3)).toEqual({ kind: "command", start: 0, end: 3, query: "mo" });
    expect(detectComposerTrigger("  /term", 7)).toEqual({ kind: "command", start: 2, end: 7, query: "term" });
    // Mid-message, second line, after space, or Unix paths do not trigger.
    expect(detectComposerTrigger("check /etc/hosts", 16)).toBeNull();
    expect(detectComposerTrigger("hello /model", 12)).toBeNull();
    expect(detectComposerTrigger("line 1\n/model", 13)).toBeNull();
    expect(detectComposerTrigger("/model extra", 12)).toBeNull();
    expect(detectComposerTrigger("/Users/tester", 13)).toBeNull();
  });

  test("never triggers inside inline code spans or fenced code blocks", () => {
    expect(isInsideCodeContext("`@src/store.ts", 14)).toBe(true);
    expect(detectComposerTrigger("`@src/store.ts", 14)).toBeNull();
    expect(detectComposerTrigger("check `@comp`", 12)).toBeNull();
    // Outside closed inline code resumes triggering
    expect(detectComposerTrigger("`code` @comp", 12)).toEqual({ kind: "file", start: 7, end: 12, query: "comp" });

    const fenced = "```ts\n@src/store.ts";
    expect(detectComposerTrigger(fenced, fenced.length)).toBeNull();
    const fencedSlash = "```\n/model";
    expect(detectComposerTrigger(fencedSlash, fencedSlash.length)).toBeNull();
    const afterFence = "```ts\nconst x = 1;\n```\n@store";
    expect(detectComposerTrigger(afterFence, afterFence.length)).toEqual({ kind: "file", start: 23, end: 29, query: "store" });
  });

  test("never triggers on $ skills", () => {
    expect(detectComposerTrigger("$", 1)).toBeNull();
    expect(detectComposerTrigger("$review", 7)).toBeNull();
    expect(detectComposerTrigger("run $skill", 10)).toBeNull();
  });
});

describe("fuzzyMatch & highlights", () => {
  test("ranks basename prefix above deep path substring and produces valid highlight segments", () => {
    const comp = fuzzyMatch("comp", "src/ui/Composer.tsx");
    const subseq = fuzzyMatch("comp", "src/c_only_misc_path.ts");
    expect(comp).not.toBeNull();
    expect(subseq).not.toBeNull();
    expect(comp!.score).toBeGreaterThan(subseq!.score);
    expect(comp!.ranges).toEqual([{ start: 7, end: 11 }]);

    const segs = splitHighlightSegments("src/ui/Composer.tsx", comp!.ranges);
    expect(segs).toEqual([
      { text: "src/ui/", match: false },
      { text: "Comp", match: true },
      { text: "oser.tsx", match: false },
    ]);
    expect(segs.map((s) => s.text).join("")).toBe("src/ui/Composer.tsx");
  });

  test("returns null when query is not a subsequence", () => {
    expect(fuzzyMatch("zzz", "src/ui/Composer.tsx")).toBeNull();
  });
});

describe("file menu browsing, search, recents, and §5.6 security", () => {
  test("browses root with recents bubbled to top and drills into subdirectories", () => {
    const root = buildFileMenuEntries(sampleTree, "", ["src/ui/Composer.tsx"]);
    expect(root.mode).toBe("browse");
    expect(root.directory).toBe("");
    expect(root.items[0]).toMatchObject({ kind: "file", path: "src/ui/Composer.tsx", recent: true });
    expect(root.items.some((i) => i.kind === "directory" && i.path === "src")).toBe(true);

    const inSrc = buildFileMenuEntries(sampleTree, "src/", ["src/ui/Composer.tsx"]);
    expect(inSrc.mode).toBe("browse");
    expect(inSrc.directory).toBe("src");
    expect(inSrc.items.map((i) => i.path)).toEqual(["src/ui", "src/store.ts"]);
  });

  test("flags truncated directories for lazy §5.6 subtree fetch", () => {
    const truncatedTree: FileNode[] = [
      { name: "packages", path: "packages", kind: "directory", truncated: true, children: [] },
    ];
    const before = buildFileMenuEntries(truncatedTree, "packages/");
    expect(before.needsSubtreeFetch).toBe(true);
    const loaded = new Map<string, FileNode[]>([
      ["packages", [{ name: "protocol.ts", path: "packages/protocol.ts", kind: "file" }]],
    ]);
    const after = buildFileMenuEntries(truncatedTree, "packages/", [], loaded);
    expect(after.needsSubtreeFetch).toBe(false);
    expect(after.items.map((i) => i.path)).toEqual(["packages/protocol.ts"]);
  });

  test("boosts recently mentioned files in fuzzy search", () => {
    const withoutRecent = buildFileMenuEntries(sampleTree, "tsx", []);
    const withRecent = buildFileMenuEntries(sampleTree, "tsx", ["src/ui/NewThread.tsx"]);
    expect(withRecent.items[0]?.path).toBe("src/ui/NewThread.tsx");
    expect(withRecent.items[0]?.recent).toBe(true);
    expect(withoutRecent.items[0]?.path).not.toBe("src/ui/NewThread.tsx");
  });

  test("filters absolute paths, traversal, and §5.6 denylist entries", () => {
    expect(isSafeProjectRelativePath("src/ui/Composer.tsx")).toBe(true);
    for (const unsafe of [
      "/etc/passwd",
      "~/secret.txt",
      "C:\\Windows\\win.ini",
      "../outside.ts",
      ".git/config",
      ".env",
      ".env.local",
      "config/.env.production",
      ".netrc",
      "certs/server.pem",
      "keys/dev.key",
      "ssh/id_ed25519",
      "ssh/id_rsa",
    ]) {
      expect(isSafeProjectRelativePath(unsafe)).toBe(false);
    }

    const polluted: FileNode[] = [
      { name: ".git", path: ".git", kind: "directory", children: [{ name: "config", path: ".git/config", kind: "file" }] },
      { name: ".env", path: ".env", kind: "file" },
      { name: "passwd", path: "/etc/passwd", kind: "file" },
      { name: "safe.ts", path: "safe.ts", kind: "file" },
    ];
    expect(sanitizeFileTree(polluted)).toEqual([{ name: "safe.ts", path: "safe.ts", kind: "file" }]);
  });

  test("persists device-local recents safely with deduplication and cap", () => {
    let map = parseRecentFilesMap(null);
    map = recordRecentFileInMap(map, "mac-mini:prj_1", "src/a.ts");
    map = recordRecentFileInMap(map, "mac-mini:prj_1", "src/b.ts");
    map = recordRecentFileInMap(map, "mac-mini:prj_1", "src/a.ts");
    map = recordRecentFileInMap(map, "mac-mini:prj_1", ".env"); // rejected
    expect(map["mac-mini:prj_1"]).toEqual(["src/a.ts", "src/b.ts"]);
    expect(parseRecentFilesMap(JSON.stringify(map))).toEqual(map);
  });
});

describe("atomic @rel/path tokens", () => {
  test("inserts @rel/path with trailing space and collapses in 1 Backspace", () => {
    const trig = detectComposerTrigger("check @comp", 11)!;
    const inserted = insertFileMention("check @comp", trig, "src/ui/Composer.tsx", []);
    expect(inserted.text).toBe("check @src/ui/Composer.tsx ");
    expect(inserted.cursor).toBe(inserted.text.length);
    expect(inserted.tokens).toEqual([{ path: "src/ui/Composer.tsx", start: 6, end: 26, atomicSpace: true }]);

    // 1 Backspace immediately after insertion deletes the trailing space -> collapses entire `@src/ui/Composer.tsx `
    const afterBackspace = reconcileMentionEdit(inserted.text, inserted.text.slice(0, -1), inserted.tokens);
    expect(afterBackspace.collapsed).toBe(true);
    expect(afterBackspace.text).toBe("check ");
    expect(afterBackspace.cursor).toBe(6);
    expect(afterBackspace.tokens).toEqual([]);
  });

  test("collapses entire @rel/path on 1 Backspace at token end even after further typing, but never during IME", () => {
    const trig = detectComposerTrigger("@comp", 5)!;
    const inserted = insertFileMention("@comp", trig, "src/store.ts", []);
    // User types more text after the mention
    const typed = reconcileMentionEdit(inserted.text, "@src/store.ts please fix", inserted.tokens);
    expect(typed.tokens).toEqual([{ path: "src/store.ts", start: 0, end: 13, atomicSpace: false }]);

    // During IME composition: never collapse
    const ime = reconcileMentionEdit(typed.text, "@src/store.t please fix", typed.tokens, { composing: true });
    expect(ime.collapsed).toBeUndefined();

    // Outside IME: 1 Backspace at index 12 (deleting 's') collapses the whole token
    const collapsed = reconcileMentionEdit(typed.text, "@src/store.t please fix", typed.tokens);
    expect(collapsed.collapsed).toBe(true);
    expect(collapsed.text).toBe(" please fix");
    expect(collapsed.cursor).toBe(0);
    expect(collapsed.tokens).toEqual([]);
  });

  test("supports directory drill-in, command clearing, and chip removal", () => {
    const dir = insertDirectoryPrefix("see @sr", { start: 4, end: 7 }, "src", []);
    expect(dir.text).toBe("see @src/");
    expect(dir.cursor).toBe(9);

    const cleared = clearCommandTrigger("/mod", { start: 0, end: 4 }, []);
    expect(cleared.text).toBe("");
    expect(cleared.cursor).toBe(0);

    const m = insertFileMention("fix @s", { start: 4, end: 6 }, "src/store.ts", []);
    const removed = removeMentionToken(m.text, m.tokens, m.tokens[0]!);
    expect(removed.text).toBe("fix ");
    expect(removed.tokens).toEqual([]);
  });
});

describe("local / commands and unknown command passthrough", () => {
  test("builds context-accurate commands (no /terminal on iOS, no /stop on NewThread)", () => {
    const desktopRunning = buildLocalCommands({ canModel: true, canMode: true, canNew: true, stopState: "running", canTerminal: true });
    expect(desktopRunning.map((c) => c.id)).toEqual(["model", "mode", "new", "stop", "terminal"]);
    expect(desktopRunning.every((c) => !c.disabled)).toBe(true);

    const desktopIdle = buildLocalCommands({ canModel: true, canMode: true, canNew: true, stopState: "idle", canTerminal: true });
    const stopIdle = desktopIdle.find((c) => c.id === "stop")!;
    expect(stopIdle.disabled).toBe(true);
    expect(stopIdle.description).toContain("没有正在运行");

    const mobile = buildLocalCommands({ canModel: true, canMode: true, canNew: true, stopState: "idle", canTerminal: false });
    expect(mobile.some((c) => c.id === "terminal")).toBe(false);

    const newThread = buildLocalCommands({ canModel: true, canMode: false, canNew: false, stopState: "omit", canTerminal: false });
    expect(newThread.map((c) => c.id)).toEqual(["model"]);
  });

  test("unknown /code-review yields 0 matches and passes straight through on Enter", () => {
    const cmds = buildLocalCommands({ canModel: true, canMode: true, canNew: true, stopState: "idle", canTerminal: true });
    expect(filterLocalCommands(cmds, "code-review")).toEqual([]);
    expect(filterLocalCommands(cmds, "compact")).toEqual([]);

    // Menu closes on 0 command matches -> Enter submits straight through!
    expect(decideMenuEnter({ open: false, kind: "command", selectableCount: 0, visibleCount: 0, composing: false })).toBe("submit");
    // Even if open with 0 visible commands -> still submits!
    expect(decideMenuEnter({ open: true, kind: "command", selectableCount: 0, visibleCount: 0, composing: false })).toBe("submit");
    // While open with a matching local command -> accepts and NEVER submits!
    expect(decideMenuEnter({ open: true, kind: "command", selectableCount: 1, visibleCount: 1, composing: false })).toBe("accept");
    // During active IME composition -> blocks both accept and submit!
    expect(decideMenuEnter({ open: true, kind: "command", selectableCount: 1, visibleCount: 1, composing: true })).toBe("block");
    expect(decideMenuEnter({ open: false, kind: null, selectableCount: 0, visibleCount: 0, composing: true })).toBe("block");
  });

  test("keyboard navigation skips disabled items", () => {
    const cmds = buildLocalCommands({ canModel: true, canMode: false, canNew: false, stopState: "idle", canTerminal: true });
    expect(firstEnabledIndex(cmds)).toBe(0); // /model
    expect(nextEnabledIndex(cmds, 0, 1)).toBe(2); // skips disabled /stop at index 1 -> /terminal at index 2
    expect(nextEnabledIndex(cmds, 2, 1)).toBe(0); // wraps back to /model
    expect(nextEnabledIndex(cmds, 0, -1)).toBe(2); // wraps backward skipping /stop
  });
});

describe("placeholder-vs-capability invariant under live-shaped sources", () => {
  const verifyPlaceholderMatchesLiveMenus = (scenario: {
    name: string;
    kind: "thread" | "subtask" | "new" | "mobile" | "mobile-new";
    threadId: string | null;
    readOnly: boolean;
    scratch: boolean;
    liveFiles: FileNode[];
    commandsCaps: Parameters<typeof buildLocalCommands>[0];
  }) => {
    const canMentionFiles = canMentionThreadFiles({
      threadId: scenario.threadId,
      readOnly: scenario.readOnly,
      scratch: scenario.scratch,
      hasListFiles: scenario.threadId !== null,
    });
    const commands = buildLocalCommands(scenario.commandsCaps);
    const canSlashCommands = commands.some((c) => !c.disabled);
    const placeholder = composerPlaceholder({ kind: scenario.kind, canMentionFiles, canSlashCommands });
    const symbols = mentionedTriggerSymbols(placeholder);

    // `$` is never wired in rc7 and must never appear in any placeholder.
    expect(symbols).not.toContain("$");

    // Every trigger symbol advertised in the placeholder MUST open a real non-empty menu under live-shaped data!
    for (const symbol of symbols) {
      if (symbol === "@") {
        expect(canMentionFiles).toBe(true);
        const trigger = detectComposerTrigger("@", 1, { allowFiles: canMentionFiles, allowCommands: commands.length > 0 });
        expect(trigger?.kind).toBe("file");
        const listing = buildFileMenuEntries(scenario.liveFiles, trigger!.query);
        expect(listing.items.length).toBeGreaterThan(0);
      }
      if (symbol === "/") {
        expect(canSlashCommands).toBe(true);
        const trigger = detectComposerTrigger("/", 1, { allowFiles: canMentionFiles, allowCommands: commands.length > 0 });
        expect(trigger?.kind).toBe("command");
        const matches = filterLocalCommands(commands, trigger!.query);
        expect(matches.some((m) => !m.command.disabled)).toBe(true);
      }
    }

    return { placeholder, symbols };
  };

  test("existing project thread advertises @ and /, and both open real non-empty menus", () => {
    const { placeholder, symbols } = verifyPlaceholderMatchesLiveMenus({
      name: "project-thread",
      kind: "thread",
      threadId: "thr_0123456789abcdef0123456789",
      readOnly: false,
      scratch: false,
      liveFiles: sampleTree,
      commandsCaps: { canModel: true, canMode: true, canNew: true, stopState: "idle", canTerminal: true },
    });
    expect(placeholder).toBe("回复，@ 引用文件，/ 命令");
    expect(symbols).toEqual(["@", "/"]);
  });

  test("scratch thread never advertises @ and only advertises working /", () => {
    const { placeholder, symbols } = verifyPlaceholderMatchesLiveMenus({
      name: "scratch-thread",
      kind: "thread",
      threadId: "thr_0123456789abcdef0123456789",
      readOnly: false,
      scratch: true,
      liveFiles: [],
      commandsCaps: { canModel: true, canMode: false, canNew: true, stopState: "idle", canTerminal: false },
    });
    expect(placeholder).toBe("回复，/ 命令");
    expect(symbols).toEqual(["/"]);
  });

  test("NewThread never advertises @ or $, only / when model picker is available", () => {
    const withModel = verifyPlaceholderMatchesLiveMenus({
      name: "new-thread-with-model",
      kind: "new",
      threadId: null,
      readOnly: false,
      scratch: false,
      liveFiles: [],
      commandsCaps: { canModel: true, canMode: false, canNew: false, stopState: "omit", canTerminal: false },
    });
    expect(withModel.placeholder).toBe("描述任务，/ 输入命令");
    expect(withModel.symbols).toEqual(["/"]);

    const withoutModel = verifyPlaceholderMatchesLiveMenus({
      name: "new-thread-no-model",
      kind: "new",
      threadId: null,
      readOnly: false,
      scratch: false,
      liveFiles: [],
      commandsCaps: { canModel: false, canMode: false, canNew: false, stopState: "omit", canTerminal: false },
    });
    expect(withoutModel.placeholder).toBe("描述任务");
    expect(withoutModel.symbols).toEqual([]);
  });

  test("read-only thread advertises neither @ nor /", () => {
    const { placeholder, symbols } = verifyPlaceholderMatchesLiveMenus({
      name: "readonly-thread",
      kind: "thread",
      threadId: "thr_0123456789abcdef0123456789",
      readOnly: true,
      scratch: false,
      liveFiles: sampleTree,
      commandsCaps: { canModel: false, canMode: false, canNew: false, stopState: "omit", canTerminal: false },
    });
    expect(placeholder).toBe("回复");
    expect(symbols).toEqual([]);
  });
});

describe("P4 honest error classification", () => {
  test("classifies offline, machine offline, denied, not_found, busy, and expired specifically", () => {
    expect(fileListErrorMessage({ code: "offline" }, { machineName: "Mac mini", machineOnline: true, connection: "offline" }))
      .toEqual({ message: "当前离线，恢复连接后可引用文件", retryable: true });
    expect(fileListErrorMessage(new Error("boom"), { machineName: "Mac mini", machineOnline: false, connection: "connected" }))
      .toEqual({ message: "Mac mini 离线，上线后可引用文件", retryable: true });
    expect(fileListErrorMessage({ code: "denied" }, { machineName: "Mac mini", machineOnline: true, connection: "connected" }))
      .toEqual({ message: "没有权限读取该项目的文件列表", retryable: true });
    expect(fileListErrorMessage({ code: "not_found" }, { machineName: "Mac mini", machineOnline: true, connection: "connected" }))
      .toEqual({ message: "当前线程没有已登记的项目目录", retryable: false });
    expect(fileListErrorMessage({ code: "busy" }, { machineName: "Mac mini", machineOnline: true, connection: "connected" }))
      .toEqual({ message: "正在处理其他文件读取，请稍后重试", retryable: true });
    expect(fileListErrorMessage({ code: "expired" }, { machineName: "Mac mini", machineOnline: true, connection: "connected" }))
      .toEqual({ message: "等待 Mac mini 返回文件列表超时", retryable: true });
  });
});

describe("R5-H5: after-caret inspection & spaces in directory names", () => {
  test("rejects / when trailing non-whitespace or / follows caret, and rejects @ when trailing @ or inside tracked MentionToken", () => {
    expect(detectComposerTrigger("/Users/tester", 3)).toBeNull();
    expect(detectComposerTrigger("/model", 2)).toBeNull();
    expect(detectComposerTrigger("/mod extra", 4)).toEqual({ kind: "command", start: 0, end: 4, query: "mod" });

    expect(detectComposerTrigger("@foo@bar", 4)).toBeNull();
    expect(detectComposerTrigger("check @a@b", 8)).toBeNull();

    const tracked = [{ path: "src/store.ts", start: 6, end: 19, atomicSpace: false }];
    expect(detectComposerTrigger("check @src/store.ts now", 19, { mentions: tracked })).toBeNull();
    expect(detectComposerTrigger("check @src/store.ts now", 12, { mentions: tracked })).toBeNull();
  });

  test("supports directory drill-in when directory names contain spaces", () => {
    const spaceTree: FileNode[] = [
      {
        name: "My Folder",
        path: "My Folder",
        kind: "directory",
        children: [
          {
            name: "Sub Dir",
            path: "My Folder/Sub Dir",
            kind: "directory",
            children: [{ name: "notes.md", path: "My Folder/Sub Dir/notes.md", kind: "file" }],
          },
          { name: "readme.md", path: "My Folder/readme.md", kind: "file" },
        ],
      },
    ];
    const dirs = collectDirectoryPaths(spaceTree);
    expect(dirs).toEqual(["My Folder", "My Folder/Sub Dir"]);

    // Recognized via knownDirectories
    expect(detectComposerTrigger("see @My Folder/", 15, { knownDirectories: dirs }))
      .toEqual({ kind: "file", start: 4, end: 15, query: "My Folder/" });
    expect(detectComposerTrigger("see @My Folder/read", 19, { knownDirectories: dirs }))
      .toEqual({ kind: "file", start: 4, end: 19, query: "My Folder/read" });
    expect(detectComposerTrigger("see @My Folder/Sub Dir/", 23, { knownDirectories: dirs }))
      .toEqual({ kind: "file", start: 4, end: 23, query: "My Folder/Sub Dir/" });
    // Trailing space after directory prefix closes trigger
    expect(detectComposerTrigger("see @My Folder/ ", 16, { knownDirectories: dirs })).toBeNull();
    // Recognized via activeFileStart even before subtree metadata arrives
    expect(detectComposerTrigger("see @My Folder/", 15, { activeFileStart: 4 }))
      .toEqual({ kind: "file", start: 4, end: 15, query: "My Folder/" });

    const listing = buildFileMenuEntries(spaceTree, "My Folder/");
    expect(listing.mode).toBe("browse");
    expect(listing.directory).toBe("My Folder");
    expect(listing.items.map((i) => i.path)).toEqual(["My Folder/Sub Dir", "My Folder/readme.md"]);
  });
});

describe("R5-M1: navigateParentDirectoryPrefix shifts subsequent MentionTokens", () => {
  test("shifts tokens after the active directory trigger when moving up to parent or root", () => {
    const text = "@src/ui/ @README.md ";
    const tokens = [{ path: "README.md", start: 9, end: 19, atomicSpace: true }];
    const up1 = navigateParentDirectoryPrefix(text, { start: 0, end: 8 }, "src/ui", tokens);
    expect(up1.text).toBe("@src/ @README.md ");
    expect(up1.cursor).toBe(5);
    expect(up1.parentDir).toBe("src");
    expect(up1.tokens).toEqual([{ path: "README.md", start: 6, end: 16, atomicSpace: true }]);

    const up2 = navigateParentDirectoryPrefix(up1.text, { start: 0, end: 5 }, "src", up1.tokens);
    expect(up2.text).toBe("@ @README.md ");
    expect(up2.cursor).toBe(1);
    expect(up2.parentDir).toBe("");
    expect(up2.tokens).toEqual([{ path: "README.md", start: 2, end: 12, atomicSpace: true }]);
  });
});

describe("R5-M2 & R5-L2: Unicode surrogate pairs, duplicate-char cursor disambiguation, and UTF-8 byte length", () => {
  test("collapses mention with 1 Backspace on 2-unit surrogate pair code points", () => {
    const inserted = insertFileMention("see @r", { start: 4, end: 6 }, "notes/🚀", []);
    expect(inserted.text).toBe("see @notes/🚀 ");
    // Move past atomicSpace by typing more text
    const typed = reconcileMentionEdit(inserted.text, "see @notes/🚀 ok", inserted.tokens, { prevCursor: inserted.cursor });
    expect(typed.tokens).toHaveLength(1);
    // Backspace deletes `🚀` (2 UTF-16 code units)
    const afterBs = reconcileMentionEdit(typed.text, "see @notes/ ok", typed.tokens, { prevCursor: typed.tokens[0]!.end });
    expect(afterBs.collapsed).toBe(true);
    expect(afterBs.text).toBe("see  ok");
    expect(afterBs.cursor).toBe(4);
    expect(afterBs.tokens).toEqual([]);

    // Emoji sharing the same high surrogate (`😀` \uD83D\uDE00 and `😃` \uD83D\uDE03)
    const twoEmoji = insertFileMention("@e", { start: 0, end: 2 }, "a/😀😃", []);
    const typedTwo = reconcileMentionEdit(twoEmoji.text, "@a/😀😃 x", twoEmoji.tokens, { prevCursor: twoEmoji.cursor });
    const delFirst = reconcileMentionEdit(typedTwo.text, "@a/😃 x", typedTwo.tokens);
    expect(delFirst.collapsed).toBe(true);
    expect(delFirst.text).toBe(" x");
    expect(delFirst.tokens).toEqual([]);
  });

  test("disambiguates duplicate-character prefix insertions and deletions using prevCursor", () => {
    const inserted = insertFileMention("@s", { start: 0, end: 2 }, "src/store.ts", []);
    expect(inserted.text).toBe("@src/store.ts ");
    // Insert duplicate `@` at index 0 BEFORE the tracked mention -> must shift token to [1, 14], NOT drop it!
    const prefixed = reconcileMentionEdit(inserted.text, "@@src/store.ts ", inserted.tokens, { prevCursor: 0 });
    expect(prefixed.collapsed).toBeUndefined();
    expect(prefixed.tokens).toEqual([{ path: "src/store.ts", start: 1, end: 14, atomicSpace: false }]);
    expect(inferCursorAfterEdit(inserted.text, "@@src/store.ts ", 0)).toBe(1);

    // Backspace at index 1 deletes the extra leading `@` (outside token) -> shifts token back to [0, 13]!
    const unprefixed = reconcileMentionEdit("@@src/store.ts ", "@src/store.ts ", prefixed.tokens, { prevCursor: 1 });
    expect(unprefixed.collapsed).toBeUndefined();
    expect(unprefixed.tokens).toEqual([{ path: "src/store.ts", start: 0, end: 13, atomicSpace: false }]);
  });

  test("fuzzyMatch matches whole Unicode code points without splitting surrogate pairs", () => {
    const match = fuzzyMatch("🚀a", "src/🚀_a.ts");
    expect(match).not.toBeNull();
    expect(match!.ranges).toEqual([{ start: 4, end: 6 }, { start: 7, end: 8 }]);
    const segs = splitHighlightSegments("src/🚀_a.ts", match!.ranges);
    expect(segs).toEqual([
      { text: "src/", match: false },
      { text: "🚀", match: true },
      { text: "_", match: false },
      { text: "a", match: true },
      { text: ".ts", match: false },
    ]);
    // Different emoji sharing high surrogate `\uD83D` must NOT match
    expect(fuzzyMatch("😃a", "src/😀_a.ts")).toBeNull();
  });

  test("isSafeProjectRelativePath enforces 4096 UTF-8 byte limit on multibyte characters", () => {
    const multibyte = "中".repeat(1400); // 1400 UTF-16 units, 4200 UTF-8 bytes
    expect(multibyte.length).toBeLessThan(4096);
    expect(isSafeProjectRelativePath(multibyte)).toBe(false);
    expect(isSafeProjectRelativePath("中".repeat(1000))).toBe(true); // 3000 UTF-8 bytes
  });
});

describe("R5-M4: hardened parseRecentFilesMap and shared recentFilesStore", () => {
  test("parseRecentFilesMap returns null-prototype map, strips __proto__, deduplicates, and caps at 10 per scope & 40 scopes", () => {
    const raw = JSON.stringify({
      "__proto__": ["evil.ts"],
      "scope-1": ["a.ts", "a.ts", ".env", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts", "h.ts", "i.ts", "j.ts", "k.ts", "l.ts"],
      ...Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`s-${i}`, [`f-${i}.ts`]])),
    });
    const parsed = parseRecentFilesMap(raw);
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect("__proto__" in parsed).toBe(false);
    expect(parsed["scope-1"]).toEqual(["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts", "h.ts", "i.ts", "j.ts"]);
    expect(Object.keys(parsed).length).toBe(40);
  });

  test("recentFilesStore awaits initial getItem before writing and clears cleanly on sign-out", async () => {
    let resolveLoad!: (value: string | null) => void;
    const disk = new Map<string, string>();
    const writes: string[] = [];
    let removed = 0;
    const store = createRecentFilesStore({
      getItem: () => new Promise<string | null>((resolve) => { resolveLoad = resolve; }),
      setItem: async (key, value) => { disk.set(key, value); writes.push(value); },
      removeItem: async (key) => { disk.delete(key); removed++; },
    });
    const unregister = registerRecentFilesStore(store);
    try {
      const updates: Record<string, string[]>[] = [];
      const unsub = store.subscribe((map) => updates.push(map));

      // Record BEFORE initial load resolves: must NOT write over persisted disk scopes!
      const rec = store.record("mac:projB", "src/b.ts");
      expect(writes).toEqual([]);
      expect(store.snapshot()["mac:projB"]).toEqual(["src/b.ts"]);

      // Initial load resolves with existing persisted scope
      resolveLoad(JSON.stringify({ "mac:projA": ["src/a.ts"] }));
      await rec;
      expect(writes).toHaveLength(1);
      const persisted = parseRecentFilesMap(disk.get(RECENT_FILES_KEY));
      expect(persisted["mac:projA"]).toEqual(["src/a.ts"]);
      expect(persisted["mac:projB"]).toEqual(["src/b.ts"]);

      // Sign-out clears in-memory state and persisted storage
      await clearAllRecentFiles();
      expect(removed).toBe(1);
      expect(Object.keys(store.snapshot())).toEqual([]);
      expect(disk.has(RECENT_FILES_KEY)).toBe(false);
      unsub();
    } finally {
      unregister();
    }
  });
});
