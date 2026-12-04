// Shared digest vectors for both adapters (#89, #90). Every fixed digest here was cross-checked with an
// independent implementation (Python json.dumps(sort_keys, separators) + hashlib; no non-ASCII, no exponents).
import { describe, expect, test } from "bun:test";
// No Bun-native mkdtemp, realpath, mkdir or symlink: test fixtures for the path cases only.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeBind, computePlanBind, computeQuestionBind, jsonValue, planHash, sameBind, sha256B64u } from "./bind.ts";
import { approvalAction, fileChanges } from "./claude/map.ts";

const approval = {
  request: "apr_1",
  type: "command" as const,
  action: { server: "claude", name: "Bash", input: { command: "pytest -q", timeout: 1.5e3, ratio: 0.1 }, cwd: "/w" },
  choices: ["approve_once", "decline"],
  scope: ["once"],
  native: { provider: "claude", thread: "s", item: "tu_1", requestId: "req_9" },
  runtimeGen: "gen_1",
};

describe("bind vectors", () => {
  test("approval tuple", () => {
    expect(computeBind(approval)).toBe("-Dyk7bKDMzXNpELRmrEGt3MzeRdoVt6FK2CrcJz3j3E");
  });

  test("reordered keys and equivalent number spellings hash the same", () => {
    const reordered = {
      runtimeGen: "gen_1",
      native: { requestId: "req_9", item: "tu_1", thread: "s", provider: "claude" },
      scope: ["once"],
      choices: ["approve_once", "decline"],
      action: { cwd: "/w", input: { ratio: 0.1, timeout: 1500, command: "pytest -q" }, name: "Bash", server: "claude" },
      type: "command" as const,
      request: "apr_1",
    };
    expect(computeBind(reordered)).toBe(computeBind(approval));
  });

  test("a different runtimeGen, decimal or array order changes the bind", () => {
    expect(computeBind({ ...approval, runtimeGen: "gen_2" })).toBe("bXqrW-68c2Qrdr4kNe6P4gNg7O7cAv0mizObBjDSRSw");
    expect(computeBind({ ...approval, action: { ...approval.action, input: { ...approval.action.input, ratio: 0.10000000000000002 } } })).not.toBe(
      computeBind(approval),
    );
    expect(computeBind({ ...approval, choices: ["decline", "approve_once"] })).not.toBe(computeBind(approval));
  });

  test("question and plan_review", () => {
    expect(
      computeQuestionBind({ request: "qst_1", questions: [{ id: "q1", prompt: "Which?", options: [{ label: "A" }] }], runtimeGen: "gen_1" }),
    ).toBe("VDlJlHCItJHlUtpp1CMGCRGHPTrWVJ-iO47rRX7eOjY");
    const hash = planHash("## Plan\n1. Fix");
    expect(hash).toBe("vBsMcDfnsjaTLTRfgvkWng7B6Vn4QtNxO-RmUq0W2hQ");
    const plan = { request: "pln_1", planHash: hash, modes: ["read_only", "approval_required"], runtimeGen: "gen_1" };
    expect(computePlanBind(plan)).toBe("MYINUq8_z7exctW3x79Sk_-sy2BBQ8o7jMVoxMnUEAA");
    // The offered modes are bound (#99): a wider or different offer is a different bind.
    expect(computePlanBind({ ...plan, modes: ["read_only", "approval_required", "auto"] })).not.toBe(computePlanBind(plan));
    expect(computePlanBind({ ...plan, modes: ["read_only"] })).not.toBe(computePlanBind(plan));
  });
});

describe("Claude approval actions (#102)", () => {
  const native = { provider: "claude", thread: "s", item: "tu_1", requestId: "req_1" };
  const bindOf = (a: ReturnType<typeof approvalAction>) => {
    if ("unsupported" in a) throw new Error(a.unsupported);
    return computeBind({ request: "apr_1", type: a.type, action: a.action, choices: ["approve_once", "decline"], scope: ["once"], native, runtimeGen: "gen_1" });
  };
  const source = `git commit -m "it's \\"done\\"" && echo 'a  b' | grep -F "$HOME"`;

  test("Bash shell source is bound byte for byte as { shell }, with quoting intact", () => {
    const a = approvalAction("Bash", { command: source, description: "Commit", timeout: 60000 }, "/w", sha256B64u);
    expect(a).toEqual({ type: "command", action: { command: { shell: source }, cwd: "/w", options: { timeout: 60000 } } });
    expect(bindOf(a)).toBe("V25o-jOWSJv63Bg_5edPdTB-p_3GJckEcLg7rwJFGzM");
  });

  test("a changed shell source, or an execution option, invalidates the bind; the description does not", () => {
    const a = bindOf(approvalAction("Bash", { command: source, description: "Commit", timeout: 60000 }, "/w", sha256B64u));
    expect(bindOf(approvalAction("Bash", { command: `${source} `, description: "Commit", timeout: 60000 }, "/w", sha256B64u))).not.toBe(a);
    expect(bindOf(approvalAction("Bash", { command: source.replace("'a  b'", "'a b'"), description: "Commit", timeout: 60000 }, "/w", sha256B64u))).not.toBe(a);
    expect(bindOf(approvalAction("Bash", { command: source, description: "Commit", timeout: 60000, run_in_background: true }, "/w", sha256B64u))).not.toBe(a);
    expect(bindOf(approvalAction("Bash", { command: source, description: "Something else", timeout: 60000 }, "/w", sha256B64u))).toBe(a);
  });

  test("file_change binds the native tool, the diff hash and replace_all; a changed patch or replace_all invalidates the bind", () => {
    const edit = { file_path: "/w/src/a.ts", old_string: "let x = 1;", new_string: "const x = 1;" };
    const a = approvalAction("Edit", edit, "/w", sha256B64u);
    expect(a).toEqual({
      type: "file_change",
      action: {
        tool: "Edit",
        changes: [{ path: "/w/src/a.ts", kind: "update", diffSha256: "9e-xuuMz82CWGuh6Wi2P91OmDGsd8dtibNtIucz3-Hs" }],
        grantRoot: "/w",
        options: { replace_all: null },
      },
    });
    expect(bindOf(a)).toBe("b-E7goP4axok6QAOTCGJoWqLcqkMTo9BmWXKTvCLRdg");
    expect(bindOf(approvalAction("Edit", { ...edit, new_string: "const x = 2;" }, "/w", sha256B64u))).not.toBe(bindOf(a));
    expect(bindOf(approvalAction("Edit", { ...edit, replace_all: true }, "/w", sha256B64u))).not.toBe(bindOf(a));
    expect(bindOf(approvalAction("Edit", { ...edit, replace_all: true }, "/w", sha256B64u))).not.toBe(
      bindOf(approvalAction("Edit", { ...edit, replace_all: false }, "/w", sha256B64u)),
    );
    expect(bindOf(approvalAction("Edit", { ...edit, file_path: "/w/src/b.ts" }, "/w", sha256B64u))).not.toBe(bindOf(a));
  });

  test("Write over an existing notebook and NotebookEdit with the same text bind different actions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bosun-bind-"));
    try {
      const nb = join(dir, "nb.ipynb");
      await Bun.write(nb, "{}");
      const write = approvalAction("Write", { file_path: nb, content: "print(1)" }, dir, sha256B64u);
      const cell = approvalAction("NotebookEdit", { notebook_path: nb, new_source: "print(1)" }, dir, sha256B64u);
      if ("unsupported" in write || "unsupported" in cell) throw new Error("unexpected unsupported");
      // Same displayed change (path, kind, diff), different native operation.
      expect(write.action.changes).toEqual(cell.action.changes);
      expect(write.action).toMatchObject({ tool: "Write", options: {} });
      expect(cell.action).toMatchObject({ tool: "NotebookEdit", options: { cell_id: null, cell_type: null, edit_mode: null } });
      expect(bindOf(write)).not.toBe(bindOf(cell));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("NotebookEdit binds cell_id, cell_type and edit_mode", () => {
    const base = { notebook_path: "/w/nb.ipynb", new_source: "x = 1", cell_id: "c1", cell_type: "code", edit_mode: "replace" };
    const a = approvalAction("NotebookEdit", base, "/w", sha256B64u);
    expect(a).toEqual({
      type: "file_change",
      action: {
        tool: "NotebookEdit",
        changes: [{ path: "/w/nb.ipynb", kind: "update", diffSha256: sha256B64u("--- a/nb.ipynb\n+++ b/nb.ipynb\n@@\n+x = 1\n") }],
        grantRoot: "/w",
        options: { cell_id: "c1", cell_type: "code", edit_mode: "replace" },
      },
    });
    const ref = bindOf(a);
    for (const patch of [{ cell_id: "c2" }, { cell_type: "markdown" }, { edit_mode: "insert" }, { edit_mode: "delete" }]) {
      expect(bindOf(approvalAction("NotebookEdit", { ...base, ...patch }, "/w", sha256B64u))).not.toBe(ref);
    }
  });

  test("MultiEdit binds each edit's replace_all, in order", () => {
    const edits = [
      { old_string: "a", new_string: "b" },
      { old_string: "c", new_string: "d", replace_all: false },
    ];
    const a = approvalAction("MultiEdit", { file_path: "/w/f.ts", edits }, "/w", sha256B64u);
    expect(a).toMatchObject({ type: "file_change", action: { tool: "MultiEdit", options: { edits: [{ replace_all: null }, { replace_all: false }] } } });
    const ref = bindOf(a);
    const toggled = [edits[0], { ...edits[1], replace_all: true }];
    // The rendered diff is identical; only the nested replace_all differs.
    expect(bindOf(approvalAction("MultiEdit", { file_path: "/w/f.ts", edits: toggled }, "/w", sha256B64u))).not.toBe(ref);
    expect(bindOf(approvalAction("MultiEdit", { file_path: "/w/f.ts", edits: [{ ...edits[0], replace_all: true }, edits[1]] }, "/w", sha256B64u))).not.toBe(ref);
    // The same edits as an Edit + MultiEdit of one are different operations.
    expect(bindOf(approvalAction("MultiEdit", { file_path: "/w/f.ts", edits: [edits[0]] }, "/w", sha256B64u))).not.toBe(
      bindOf(approvalAction("Edit", { file_path: "/w/f.ts", ...edits[0] }, "/w", sha256B64u)),
    );
  });

  test("file tool inputs whose effect Bosun cannot bind are unsupported", () => {
    const cases: [string, Record<string, unknown>][] = [
      ["Edit", { file_path: "/w/a.ts", old_string: "a", new_string: "b", fuzzy: true }],
      ["Edit", { file_path: "/w/a.ts", old_string: "a", new_string: "b", replace_all: "yes" }],
      ["Edit", { file_path: "a.ts", old_string: "a", new_string: "b" }],
      ["Edit", { file_path: "/w/a.ts", new_string: "b" }],
      ["MultiEdit", { file_path: "/w/a.ts", edits: [{ old_string: "a", new_string: "b", occurrence: 2 }] }],
      ["MultiEdit", { file_path: "/w/a.ts", edits: [] }],
      ["MultiEdit", { file_path: "/w/a.ts", edits: ["a"] }],
      ["MultiEdit", { file_path: "/w/a.ts", edits: [{ old_string: "a", new_string: "b" }], dry_run: false }],
      ["Write", { file_path: "/w/a.ts", content: "x", mode: "0755" }],
      ["NotebookEdit", { notebook_path: "/w/nb.ipynb", new_source: "x", edit_mode: "append" }],
      ["NotebookEdit", { notebook_path: "/w/nb.ipynb", new_source: "x", cell_type: "raw" }],
      ["NotebookEdit", { notebook_path: "/w/nb.ipynb", new_source: "x", cell_index: 3 }],
    ];
    for (const [tool, input] of cases) {
      expect(approvalAction(tool, input, "/w", sha256B64u)).toEqual({ unsupported: expect.stringContaining(tool) });
    }
  });

  test("other tools keep { server, name, input }", () => {
    expect(approvalAction("mcp__bosun__spawn_task", { machine: "dev_vm" }, "/w", sha256B64u)).toEqual({
      type: "tool",
      action: { server: "bosun", name: "spawn_task", input: { machine: "dev_vm" } },
    });
  });

  test("jsonValue drops undefined and stringifies unsafe integers; sameBind compares exactly", () => {
    expect(jsonValue({ a: undefined, b: 2 ** 60, c: [1, undefined] })).toEqual({ b: String(2 ** 60), c: [1, null] });
    expect(sameBind("abc", "abc")).toBe(true);
    expect(sameBind("abc", "abd")).toBe(false);
    expect(sameBind("abc", "ab")).toBe(false);
  });
});

describe("Claude file paths: the bind carries the exact native path (#89)", () => {
  const native = { provider: "claude", thread: "s", item: "tu_1", requestId: "req_1" };
  const bindOf = (a: ReturnType<typeof approvalAction>) => {
    if ("unsupported" in a) throw new Error(a.unsupported);
    return computeBind({ request: "apr_1", type: a.type, action: a.action, choices: ["approve_once", "decline"], scope: ["once"], native, runtimeGen: "gen_1" });
  };
  const edit = (file_path: string) => ({ file_path, old_string: "a", new_string: "b" });
  const pathOf = (a: ReturnType<typeof approvalAction>) => {
    if ("unsupported" in a) throw new Error(a.unsupported);
    return (a.action.changes as { path: string }[])[0]!.path;
  };

  /** root/proj (cwd) with link -> root/other/sub; root/proj/a.ts and root/other/a.ts have the same text. */
  async function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-path-")));
    const proj = join(root, "proj");
    mkdirSync(join(root, "other", "sub"), { recursive: true });
    mkdirSync(proj);
    await Bun.write(join(proj, "a.ts"), "a\n");
    await Bun.write(join(root, "other", "a.ts"), "a\n");
    await Bun.write(join(root, "other", "sub", "b.ts"), "a\n");
    symlinkSync(join(root, "other", "sub"), join(proj, "link"));
    return { root, proj, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  test("review reproduction: a direct path and a symlink + .. path to a different file never share a bind", async () => {
    const { root, proj, cleanup } = await fixture();
    try {
      const direct = join(proj, "a.ts");
      const traversal = `${proj}/link/../a.ts`;
      // The OS reaches two different files, although a lexical label shows both as `a.ts`.
      expect(statSync(direct).ino).not.toBe(statSync(traversal).ino);
      expect(statSync(traversal).ino).toBe(statSync(join(root, "other", "a.ts")).ino);
      // The lexical label says `a.ts`; the card also shows the file the OS actually reaches.
      expect(fileChanges("Edit", edit(traversal), proj)[0]).toMatchObject({ path: "a.ts", target: join(root, "other", "a.ts") });
      // The direct path binds its exact string; the traversal cannot be bound unambiguously and is declined.
      expect(pathOf(approvalAction("Edit", edit(direct), proj, sha256B64u))).toBe(direct);
      expect(approvalAction("Edit", edit(traversal), proj, sha256B64u)).toEqual({ unsupported: expect.stringContaining("normalized") });
    } finally {
      cleanup();
    }
  });

  test("ordinary absolute paths bind as given; the display label stays cwd-relative and outside the bind", () => {
    const a = approvalAction("Edit", edit("/w/src/a.ts"), "/w", sha256B64u);
    expect(pathOf(a)).toBe("/w/src/a.ts");
    expect(fileChanges("Edit", edit("/w/src/a.ts"), "/w")[0]).toMatchObject({ path: "src/a.ts" });
    expect(fileChanges("Edit", edit("/w/src/a.ts"), "/w")[0]!.target).toBeUndefined();
    // Same label, different native string (outside vs inside the project) → different binds.
    expect(bindOf(approvalAction("Edit", edit("/w/src/a.ts"), "/w", sha256B64u))).not.toBe(bindOf(approvalAction("Edit", edit("/w/src/a.ts"), "/x", sha256B64u)));
  });

  test("relative paths are declined; only the absolute form binds", () => {
    for (const p of ["src/a.ts", "./src/a.ts", "a.ts", ""]) {
      expect(approvalAction("Edit", edit(p), "/w", sha256B64u)).toEqual({ unsupported: expect.stringContaining("absolute") });
    }
    expect(approvalAction("NotebookEdit", { notebook_path: "nb.ipynb", new_source: "x" }, "/w", sha256B64u)).toEqual({
      unsupported: expect.stringContaining("notebook_path must be an absolute path"),
    });
  });

  test("paths the OS would resolve differently from their text (. and .. segments, //, trailing /, NUL) are declined", () => {
    for (const p of ["/w/src/../a.ts", "/w/./a.ts", "/w/link/..", "/w//a.ts", "/w/src/", "/w/a.ts\0.txt"]) {
      expect(approvalAction("Edit", edit(p), "/w", sha256B64u)).toHaveProperty("unsupported");
    }
    // Dots inside a name are ordinary.
    expect(pathOf(approvalAction("Edit", edit("/w/..a/b..ts"), "/w", sha256B64u))).toBe("/w/..a/b..ts");
  });

  test("symlinks: the bind keeps the unresolved string; the card shows the real target", async () => {
    const { root, proj, cleanup } = await fixture();
    try {
      const viaLink = join(proj, "link", "b.ts");
      const real = join(root, "other", "sub", "b.ts");
      expect(pathOf(approvalAction("Edit", edit(viaLink), proj, sha256B64u))).toBe(viaLink);
      expect(bindOf(approvalAction("Edit", edit(viaLink), proj, sha256B64u))).not.toBe(bindOf(approvalAction("Edit", edit(real), proj, sha256B64u)));
      expect(fileChanges("Edit", edit(viaLink), proj)[0]).toMatchObject({ path: "link/b.ts", target: real });
      // A new file through the link resolves via its nearest existing ancestor.
      expect(fileChanges("Write", { file_path: join(proj, "link", "new.ts"), content: "x" }, proj)[0]).toMatchObject({
        path: "link/new.ts",
        kind: "add",
        target: join(root, "other", "sub", "new.ts"),
      });
      // A plain file in the project shows no target, also when cwd itself is reached through a symlink.
      expect(fileChanges("Edit", edit(join(proj, "a.ts")), proj)[0]!.target).toBeUndefined();
      symlinkSync(proj, join(root, "proj-link"));
      expect(fileChanges("Edit", edit(join(root, "proj-link", "a.ts")), join(root, "proj-link"))[0]!.target).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test("case is not folded: spellings that may name one file on a case-insensitive volume bind separately", () => {
    const lower = approvalAction("Edit", edit("/w/src/a.ts"), "/w", sha256B64u);
    const upper = approvalAction("Edit", edit("/w/Src/A.ts"), "/w", sha256B64u);
    expect(pathOf(upper)).toBe("/w/Src/A.ts");
    expect(bindOf(upper)).not.toBe(bindOf(lower));
  });

  test("Unicode: NFC paths bind byte for byte; NFD (or other non-NFC) paths are declined", () => {
    const nfc = "/w/caf\u00e9.ts";
    const nfd = "/w/cafe\u0301.ts";
    expect(nfc).not.toBe(nfd);
    expect(pathOf(approvalAction("Edit", edit(nfc), "/w", sha256B64u))).toBe(nfc);
    expect(approvalAction("Edit", edit(nfd), "/w", sha256B64u)).toEqual({ unsupported: expect.stringContaining("NFC") });
    expect(approvalAction("Write", { file_path: nfd, content: "x" }, "/w", sha256B64u)).toHaveProperty("unsupported");
  });
});
