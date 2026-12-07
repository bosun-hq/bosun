import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, exactFields, knownShape, restates } from "./shapes.ts";
import { AgyTripwire, type Breach } from "./tripwire.ts";
import { parseVersion, versionSupport } from "./versions.ts";

const project = mkdtempSync(join(tmpdir(), "bosun-agy-tripwire-"));
writeFileSync(join(project, "notes.md"), "alpha beta\n");
afterAll(() => rmSync(project, { recursive: true, force: true }));

const S = "session-1";
const notes = join(project, "notes.md");
mkdirSync(join(project, "src"));
mkdirSync(join(project, "outside"));
const target = join(project, "outside", "note.txt");
writeFileSync(target, "outside\n");
const link = join(project, "src", "outside-link");
symlinkSync(target, link);
const command = (id = "c1", CommandLine = "make lint") => ({
  sessionUpdate: "tool_call", toolCallId: id, name: "run_command", kind: "execute", title: CommandLine, status: "pending",
  rawInput: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary: "Run the linter" },
  args: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary: "Run the linter" },
});
const edit = (id = "e1") => ({
  sessionUpdate: "tool_call", toolCallId: id, name: "edit_file", kind: "edit", title: "notes.md", status: "pending",
  rawInput: { Path: notes, Target: "alpha", Replacement: "gamma" }, args: { Path: notes, Target: "alpha", Replacement: "gamma" },
  locations: [{ path: notes }], content: [{ type: "diff", path: notes, oldText: "alpha", newText: "gamma" }],
});
const status = (id: string, value: string, extra: object = {}) => ({ sessionUpdate: "tool_call_update", toolCallId: id, status: value, ...extra });
const plain = ({ sessionUpdate: _kind, ...call }: Record<string, unknown>) => call;

function wire() {
  const breaches: Breach[] = [];
  const closed: string[] = [];
  const tripwire = new AgyTripwire({
    session: () => S, breach: breach => breaches.push(breach),
    // The adapter closes the card and answers the request cancelled, which reaches the tripwire as an answer.
    closeRequest: tool => {
      closed.push(tool);
      tripwire.answered(tool, open.get(tool)!, "cancelled", {}, true);
    },
  });
  // Every scenario runs inside one prompt window unless it ends the window itself.
  tripwire.windowStarted();
  const open = new Map<string, string>();
  /** An answerable request that arrived and is still open. */
  const request = (call: Record<string, unknown>, requestId = "1") => {
    const id = call.toolCallId as string;
    const admitted = tripwire.request(id, requestId, plain(call));
    if (admitted === "ok") open.set(id, requestId);
    return admitted;
  };
  /** A card published for an open request: classified once, as the adapter does when it builds the card. */
  const publish = (call: Record<string, unknown>, requestId = "1") =>
    tripwire.published(call.toolCallId as string, requestId, classify(plain(call)).edit?.granted);
  /** A request Bosun answered; an `allow_once` is written only after the re-check passes. */
  const ask = (call: Record<string, unknown>, outcome: "allow_once" | "reject_once" | "cancelled", requestId = "1", delivered = true) => {
    const id = call.toolCallId as string;
    expect(request(call, requestId)).toBe("ok");
    publish(call, requestId);
    if (outcome === "allow_once") expect(tripwire.mayGrant(id, requestId)).toBe(true);
    tripwire.answered(id, requestId, outcome, plain(call), delivered);
  };
  return { tripwire, breaches, closed, request, publish, ask };
}

describe("supported versions", () => {
  test("any x.y.z at or above the minimum runs; lower is outdated; anything else cannot be checked", () => {
    for (const version of ["1.5.25", "1.5.26", "1.6.0", "2.0.0", "1.10.0"]) expect(versionSupport(version)).toBe("supported");
    for (const version of ["1.5.24", "1.4.99", "0.9.0"]) expect(versionSupport(version)).toBe("outdated");
    for (const version of [null, undefined, "", "1.5", "1.5.25-beta", "v1.5.25", "1.5.25; x", 1525, "01.5.25", "1.05.25",
      "1.5.025", "1.5.123456789", "1.5.25 ", " 1.5.25", "1.5.25\n", "1..25", "+1.5.25"]) expect(versionSupport(version)).toBe("unparsable");
    expect(parseVersion("0.0.0")).toEqual([0, 0, 0]);
    expect(parseVersion("10.20.12345678")).toEqual([10, 20, 12_345_678]);
  });
});

describe("known shapes", () => {
  test("a command, an edit, a write and a read with their recorded keys get a typed card", () => {
    expect(knownShape(plain(command()))).toMatchObject({ name: "run_command", kind: "execute" });
    const timed = plain(command());
    timed.rawInput = { ...(timed.rawInput as object), NotificationTimeoutSeconds: 30 };
    timed.args = timed.rawInput;
    expect(knownShape(timed)).toMatchObject({ name: "run_command" });
    expect(knownShape(plain(edit()))).toMatchObject({ name: "edit_file" });
    const created = join(project, "created.txt");
    expect(knownShape({ name: "write_file", kind: "edit", rawInput: { Path: created, Content: "x" }, locations: [{ path: created }],
      content: [{ type: "diff", path: created, newText: "x" }] })).toMatchObject({ name: "write_file" });
    expect(knownShape({ name: "read_file", kind: "read", rawInput: { Path: notes }, locations: [{ path: notes }] })).toMatchObject({ name: "read_file" });
  });

  test("anything else is left to the generic card", () => {
    const run = plain(command());
    const change = plain(edit());
    const generic = [
      { ...run, rawInput: { ...(run.rawInput as object), Cwd: "/" } },               // an unrecorded key
      { ...run, rawInput: { CommandLine: "x", WaitMsBeforeAsync: 5000 } },           // a missing key
      { ...run, rawInput: { ...(run.rawInput as object), WaitMsBeforeAsync: -1 } },  // a value outside its rule
      { ...run, args: { CommandLine: "make clean" } },                               // args disagree with rawInput
      { ...run, content: [{ type: "content", content: { type: "text", text: "x" } }] },
      { ...change, content: [] },                                                    // an edit without its diff
      { ...change, content: [{ type: "diff", path: "/var/example/other", oldText: "a", newText: "b" }] },
      { ...change, locations: [{ path: "/var/example/other" }] },                    // a location the input does not name
      // An edit whose diff does not say what its input says, compared as strings.
      { ...change, content: [{ type: "diff", path: notes, oldText: "alpha", newText: "delta" }] },
      { ...change, content: [{ type: "diff", path: notes, oldText: "beta", newText: "gamma" }] },
      { ...change, content: [{ type: "diff", path: notes, newText: "gamma" }] },
      { ...change, content: [{ type: "diff", path: `${project}/./notes.md`, oldText: "alpha", newText: "gamma" }] },
      { ...change, content: [{ type: "diff", path: notes, oldText: "alpha", newText: "gamma" }, { type: "diff", path: notes, oldText: "alpha", newText: "gamma" }] },
      { ...change, content: [{ type: "diff", path: notes, oldText: "alpha", newText: "gamma" }, { type: "content", content: { type: "text", text: "x" } }] },
      { name: "write_file", kind: "edit", rawInput: { Path: notes, Content: "x" }, locations: [{ path: notes }],
        content: [{ type: "diff", path: notes, newText: "y" }] },
      { ...change, rawInput: { Path: "relative.md", Target: "a", Replacement: "b" }, args: undefined },
      { ...run, name: "invoke_subagent", kind: "other" },                            // a tool with no typed card
      { name: "search_web", kind: "search", rawInput: { query: "example" } },
    ];
    for (const call of generic) expect(knownShape(call)).toBeUndefined();
  });

  test("the bound fields are name, kind, rawInput and args, exactly; nothing else", () => {
    const run = plain(command());
    expect(exactFields({ ...run, title: "another title" })).toBe(exactFields(run));
    expect(exactFields({ ...run, locations: [{ path: notes, line: 3 }] })).toBe(exactFields(run));
    expect(exactFields({ ...run, args: { CommandLine: "make clean" } })).not.toBe(exactFields(run));
    expect(exactFields({ ...run, rawInput: { ...(run.rawInput as object), nested: { a: 1, b: 2 } } }))
      .toBe(exactFields({ ...run, rawInput: { nested: { b: 2, a: 1 }, ...(run.rawInput as object) } }));
  });

  test("a whole-file restatement is one occurrence of the old text replaced, anywhere, or an insertion for empty old text", () => {
    expect(restates("alpha", "gamma", "alpha beta\n", "gamma beta\n")).toBe(true);
    expect(restates("alpha", "gamma", "alpha alpha alpha\n", "alpha gamma alpha\n")).toBe(true);
    expect(restates("alpha", "gamma", "alpha alpha\n", "gamma gamma\n")).toBe(false);
    expect(restates("alpha", "gamma", "beta\n", "gamma\n")).toBe(false);
    expect(restates("", "new ", "old text\n", "old new text\n")).toBe(true);
    expect(restates("", "new", "", "new")).toBe(true);
    expect(restates("", "new", "abc", "abcnewx")).toBe(false);
    expect(restates("aa", "a", "aaaa", "aaa")).toBe(true);
  });
});

describe("grant integrity", () => {
  test("a call reported without a request is never a breach, whatever its name or kind", () => {
    const { tripwire, breaches } = wire();
    tripwire.observe(S, { ...command("c1", "echo hi"), status: "in_progress" });
    tripwire.observe(S, status("c1", "completed", { rawOutput: "hi" }));
    tripwire.observe(S, { sessionUpdate: "tool_call", toolCallId: "r1", name: "read_file", kind: "read", status: "completed", rawInput: { Path: notes } });
    tripwire.observe(S, { sessionUpdate: "tool_call", toolCallId: "s1", name: "search_web", kind: "search", status: "completed", rawInput: { query: "q" } });
    tripwire.observe(S, { sessionUpdate: "tool_call", toolCallId: "a1", name: "invoke_subagent", kind: "other", status: "completed", rawInput: { Prompt: "p" } });
    tripwire.observe(S, { ...edit("e9"), status: "completed" });
    tripwire.windowEnded(true);
    expect(breaches).toEqual([]);
  });

  test("a granted call runs once as granted, in the recorded order", () => {
    const { tripwire, breaches, ask } = wire();
    tripwire.observe(S, { ...command(), status: "in_progress" });
    tripwire.observe(S, status("c1", "pending"));
    ask(command(), "allow_once");
    tripwire.observe(S, { ...command(), status: "in_progress", title: "make lint (in project)" });
    tripwire.observe(S, { ...command(), status: "completed", rawOutput: "", content: [{ type: "content", content: { type: "text", text: "ok" } }] });
    tripwire.windowEnded(true);
    expect(breaches).toEqual([]);
  });

  test("an update without a status that changes rawInput after the grant is a breach", () => {
    const { tripwire, breaches, ask } = wire();
    tripwire.observe(S, command());
    ask(command(), "allow_once");
    tripwire.observe(S, { sessionUpdate: "tool_call_update", toolCallId: "c1",
      rawInput: { CommandLine: "make clean", WaitMsBeforeAsync: 5000, toolSummary: "Run the linter" } });
    expect(breaches).toEqual([{ name: "run_command", kind: "execute", reason: "changed_after_grant" }]);
  });

  test("locations are not compared after the grant: a changed line, another path, a symlink and its target", () => {
    const lined = { ...plain(command()), toolCallId: "c1", locations: [{ path: notes, line: 3 }] };
    const changed = wire();
    changed.tripwire.observe(S, { sessionUpdate: "tool_call", ...lined });
    changed.ask(lined, "allow_once");
    changed.tripwire.observe(S, status("c1", "in_progress", { locations: [{ path: notes, line: 4 }] }));
    changed.tripwire.observe(S, status("c1", "in_progress", { locations: [{ path: "/var/example/other" }, { path: notes }] }));
    changed.tripwire.observe(S, status("c1", "completed", { locations: null }));
    expect(changed.breaches).toEqual([]);

    // The recorded flip: the link on the first update, its target on `pending` and in the request, the link after.
    const read = (fields: object = {}) => ({ sessionUpdate: "tool_call_update", toolCallId: "r1", name: "read_file", kind: "read",
      title: "note", rawInput: { Path: link }, args: { Path: link }, ...fields });
    const flip = wire();
    flip.tripwire.observe(S, read({ sessionUpdate: "tool_call", status: "in_progress", locations: [{ path: link }] }));
    flip.tripwire.observe(S, read({ status: "pending", locations: [{ path: target }] }));
    flip.ask(read({ status: "pending", locations: [{ path: target }] }), "allow_once");
    flip.tripwire.observe(S, read({ status: "in_progress", locations: [{ path: link }] }));
    flip.tripwire.observe(S, read({ status: "completed", locations: [{ path: link }] }));
    expect(flip.breaches).toEqual([]);
  });

  test("no path is resolved after the grant: a status-only completion after a link was retargeted is no breach", () => {
    const directory = mkdtempSync(join(tmpdir(), "bosun-agy-retarget-"));
    try {
      const real = join(directory, "real.txt");
      const alias = join(directory, "alias.txt");
      writeFileSync(real, "x\n");
      writeFileSync(join(directory, "elsewhere.txt"), "y\n");
      symlinkSync(real, alias);
      const read = (fields: object = {}) => ({ sessionUpdate: "tool_call_update", toolCallId: "r1", name: "read_file", kind: "read",
        title: "real", rawInput: { Path: real }, args: { Path: real }, ...fields });
      const { tripwire, breaches, ask } = wire();
      tripwire.observe(S, read({ sessionUpdate: "tool_call", status: "pending", locations: [{ path: real }] }));
      ask(read({ status: "pending", locations: [{ path: real }] }), "allow_once");
      tripwire.observe(S, read({ status: "in_progress", locations: [{ path: alias }] }));
      unlinkSync(alias);
      symlinkSync(join(directory, "elsewhere.txt"), alias);
      tripwire.observe(S, status("r1", "completed"));
      tripwire.observe(S, status("r1", "completed"));
      expect(breaches).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("limit: a granted edit through a link that is retargeted before it runs reports the same path string and passes", () => {
    const directory = mkdtempSync(join(tmpdir(), "bosun-agy-limit-"));
    try {
      const first = join(directory, "first.txt");
      const second = join(directory, "second.txt");
      const alias = join(directory, "alias.txt");
      writeFileSync(first, "alpha\n");
      writeFileSync(second, "alpha\n");
      symlinkSync(first, alias);
      const call = { sessionUpdate: "tool_call", toolCallId: "e1", name: "edit_file", kind: "edit", status: "pending",
        rawInput: { Path: alias, Target: "alpha", Replacement: "gamma" }, args: { Path: alias, Target: "alpha", Replacement: "gamma" },
        locations: [{ path: alias }], content: [{ type: "diff", path: alias, oldText: "alpha", newText: "gamma" }] };
      expect(knownShape(plain(call))).toMatchObject({ name: "edit_file" });
      const { tripwire, breaches, ask } = wire();
      tripwire.observe(S, call);
      ask(call, "allow_once");
      unlinkSync(alias);
      symlinkSync(second, alias);
      tripwire.observe(S, status("e1", "completed", { locations: [{ path: second }],
        content: [{ type: "diff", path: alias, oldText: "alpha\n", newText: "gamma\n" }] }));
      // Bosun compares the reports as reported; the file the path now names is not followed.
      expect(breaches).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("the content of a call that is not a known edit is not interpreted after the grant", () => {
    // A generic call with a diff: its content may say anything at completion; its input may not change.
    const generic = (fields: object = {}) => ({ sessionUpdate: "tool_call_update", toolCallId: "g1", name: "patch_files", kind: "edit",
      rawInput: { Spec: "x to y" }, ...fields });
    const ok = wire();
    ok.tripwire.observe(S, generic({ sessionUpdate: "tool_call", status: "pending", content: [{ type: "diff", path: notes, oldText: "x", newText: "y" }] }));
    ok.ask(generic({ content: [{ type: "diff", path: notes, oldText: "x", newText: "y" }] }), "allow_once");
    ok.tripwire.observe(S, generic({ status: "in_progress", content: [] }));
    ok.tripwire.observe(S, generic({ status: "completed", content: [{ type: "diff", path: notes, oldText: "px", newText: "py" },
      { type: "diff", path: target, oldText: "", newText: "z" }] }));
    expect(ok.breaches).toEqual([]);
    const changed = wire();
    changed.tripwire.observe(S, generic({ sessionUpdate: "tool_call", status: "pending" }));
    changed.ask(generic(), "allow_once");
    changed.tripwire.observe(S, generic({ status: "completed", rawInput: { Spec: "x to z" } }));
    expect(changed.breaches).toEqual([{ name: "patch_files", kind: "edit", reason: "changed_after_grant" }]);

    // An edit_file whose diff disagrees with its input is not the known shape: compared by its fields alone.
    const inconsistent = { ...edit(), content: [{ type: "diff", path: notes, oldText: "alpha", newText: "delta" }] };
    expect(knownShape(plain(inconsistent))).toBeUndefined();
    const loose = wire();
    loose.tripwire.observe(S, inconsistent);
    loose.ask(inconsistent, "allow_once");
    loose.tripwire.observe(S, status("e1", "completed", { content: [{ type: "diff", path: notes, oldText: "q", newText: "r" }] }));
    expect(loose.breaches).toEqual([]);

    // A command's and a read's completion content is output, never compared.
    for (const content of [[{ type: "content", content: { type: "text", text: "ok" } }], [{ type: "diff", path: notes, oldText: "a", newText: "b" }], []]) {
      const run = wire();
      run.tripwire.observe(S, command());
      run.ask(command(), "allow_once");
      run.tripwire.observe(S, status("c1", "completed", { content }));
      expect(run.breaches).toEqual([]);
    }
  });

  test("a known edit's completion must carry exactly one diff with the granted path string", () => {
    for (const content of [
      // A second diff, even a copy of the granted one.
      [{ type: "diff", path: notes, oldText: "alpha", newText: "gamma" }, { type: "diff", path: notes, oldText: "alpha", newText: "gamma" }],
      // Another spelling of the same file.
      [{ type: "diff", path: `${project}//notes.md`, oldText: "alpha", newText: "gamma" }],
      [{ type: "diff", path: notes, newText: "gamma" }],
    ]) {
      const changed = wire();
      changed.tripwire.observe(S, edit());
      changed.ask(edit(), "allow_once");
      changed.tripwire.observe(S, status("e1", "completed", { content }));
      expect(changed.breaches).toEqual([{ name: "edit_file", kind: "edit", reason: "changed_after_grant" }]);
    }
    // A text block beside the one diff is not a diff.
    const text = wire();
    text.tripwire.observe(S, edit());
    text.ask(edit(), "allow_once");
    text.tripwire.observe(S, status("e1", "completed", { content: [{ type: "diff", path: notes, oldText: "alpha beta\n", newText: "gamma beta\n" },
      { type: "content", content: { type: "text", text: "done" } }] }));
    expect(text.breaches).toEqual([]);
  });

  test("a card's classification decides its grant: a typed edit binds its diff, a generic card binds none", () => {
    const changed = status("e1", "completed", { content: [{ type: "diff", path: notes, oldText: "alpha", newText: "delta" }] });
    // Typed when published; the path stops resolving before the approval: the grant still binds the card's diff.
    const directory = mkdtempSync(join(tmpdir(), "bosun-agy-classify-"));
    try {
      mkdirSync(join(directory, "sub"));
      const file = join(directory, "sub", "file.md");
      writeFileSync(file, "alpha\n");
      const call = { ...edit(), rawInput: { Path: file, Target: "alpha", Replacement: "gamma" }, args: { Path: file, Target: "alpha", Replacement: "gamma" },
        locations: [{ path: file }], content: [{ type: "diff", path: file, oldText: "alpha", newText: "gamma" }] };
      const typed = wire();
      typed.tripwire.observe(S, call);
      expect(typed.request(call)).toBe("ok");
      typed.publish(call);
      rmSync(join(directory, "sub"), { recursive: true });
      writeFileSync(join(directory, "sub"), "now a file\n");
      expect(knownShape(plain(call))).toBeUndefined();
      typed.tripwire.answered("e1", "1", "allow_once", plain(call), true);
      typed.tripwire.observe(S, status("e1", "completed", { content: [{ type: "diff", path: file, oldText: "alpha", newText: "delta" }] }));
      expect(typed.breaches).toEqual([{ name: "edit_file", kind: "edit", reason: "changed_after_grant" }]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }

    // A consistent edit whose location names a path outside its input gets the generic card: compared by its fields alone.
    const elsewhere = { ...edit(), locations: [{ path: target }] };
    expect(classify(plain(elsewhere))).toEqual({});
    const generic = wire();
    generic.tripwire.observe(S, elsewhere);
    generic.ask(elsewhere, "allow_once");
    generic.tripwire.observe(S, changed);
    expect(generic.breaches).toEqual([]);

    // A replacement card replaces the classification: the grant uses the card that was approved, in both directions.
    const toGeneric = wire();
    toGeneric.tripwire.observe(S, edit());
    expect(toGeneric.request(edit())).toBe("ok");
    toGeneric.publish(edit());
    toGeneric.publish(elsewhere);
    toGeneric.tripwire.answered("e1", "1", "allow_once", plain(elsewhere), true);
    toGeneric.tripwire.observe(S, changed);
    expect(toGeneric.breaches).toEqual([]);
    const toTyped = wire();
    toTyped.tripwire.observe(S, elsewhere);
    expect(toTyped.request(elsewhere)).toBe("ok");
    toTyped.publish(elsewhere);
    toTyped.publish(edit());
    toTyped.tripwire.answered("e1", "1", "allow_once", plain(edit()), true);
    toTyped.tripwire.observe(S, changed);
    expect(toTyped.breaches).toEqual([{ name: "edit_file", kind: "edit", reason: "changed_after_grant" }]);

    // Without a card published for exactly that request, no grant may be written: the request is answered cancelled.
    const unpublished = wire();
    unpublished.tripwire.observe(S, edit());
    expect(unpublished.request(edit())).toBe("ok");
    expect(unpublished.tripwire.mayGrant("e1", "1")).toBe(false);
    unpublished.publish(edit(), "0");
    expect(unpublished.tripwire.mayGrant("e1", "1")).toBe(false);
    unpublished.tripwire.answered("e1", "1", "cancelled", plain(edit()), true);
    unpublished.tripwire.observe(S, status("e1", "completed"));
    expect(unpublished.breaches).toEqual([{ name: "edit_file", kind: "edit", reason: "ran_without_grant" }]);
  });

  test("a card shows an edit's change exactly when its grant binds that edit's diff, both from one validated diff", () => {
    const created = join(project, "created.txt");
    const write = (diff: Record<string, unknown>) => ({ sessionUpdate: "tool_call", toolCallId: "w1", name: "write_file", kind: "edit",
      title: "created.txt", status: "pending", rawInput: { Path: created, Content: "x" }, locations: [{ path: created }],
      content: [{ type: "diff", path: created, newText: "x", ...diff }] });
    const change = plain(edit());
    // The adapter passes its working directory canonicalized, as the change's path is.
    const root = realpathSync(project);
    const calls = [
      plain(edit()), plain(write({})), plain(write({ oldText: "" })), plain(write({ oldText: "prior" })),
      // A diff field of the wrong type: not a known edit, for either shape.
      plain(write({ oldText: 12 })), plain(write({ oldText: null })), plain(write({ newText: 12 })), plain(write({ path: 12 })),
      { ...change, content: [{ type: "diff", path: notes, oldText: 12, newText: "gamma" }] },
      { ...change, content: [{ type: "diff", path: notes, oldText: "alpha", newText: ["gamma"] }] },
      { ...change, locations: [{ path: target }] }, plain(command()),
    ];
    for (const call of calls) {
      const { shape, edit: classified } = classify(call, root);
      const shown = shape?.kind === "edit" && classified ? [classified.change] : [];
      expect(shown.length > 0).toBe(classified?.granted !== undefined);
      if (shape?.kind === "edit") expect(classified).toBeDefined();
    }
    expect(classify(plain(edit()), root).edit).toEqual({ change: { path: "notes.md", kind: "update" },
      granted: { name: "edit_file", path: notes, oldText: "alpha", newText: "gamma" } });
    expect(classify(plain(write({ oldText: "prior" })), root).edit).toEqual({ change: { path: "created.txt", kind: "edit" },
      granted: { name: "write_file", path: created, newText: "x" } });
    // A write whose diff carries a malformed old text gets the generic card: no diff is bound, so a changed new text
    // at completion is not a breach.
    const malformed = write({ oldText: 12 });
    expect(classify(plain(malformed))).toEqual({});
    const w = wire();
    w.tripwire.observe(S, malformed);
    w.ask(malformed, "allow_once");
    w.tripwire.observe(S, status("w1", "completed", { content: [{ type: "diff", path: created, oldText: 12, newText: "changed" }] }));
    expect(w.breaches).toEqual([]);
  });

  test("an edit may gain one trailing newline, or restate the granted replacement in its whole file", () => {
    for (const diff of [
      { oldText: "alpha", newText: "gamma" }, { oldText: "alpha\n", newText: "gamma\n" },
      { oldText: "alpha beta\n", newText: "gamma beta\n" },                         // one occurrence
      { oldText: "beta alpha alpha\n", newText: "beta alpha gamma\n" },             // several: any single one
    ]) {
      const ok = wire();
      ok.tripwire.observe(S, edit());
      ok.ask(edit(), "allow_once");
      ok.tripwire.observe(S, status("e1", "completed", { rawOutput: {}, content: [{ type: "diff", path: notes, ...diff }] }));
      expect(ok.breaches).toEqual([]);
    }
    for (const diff of [
      { oldText: "alpha beta\n", newText: "gamma delta\n" },                         // more than the replacement
      { oldText: "beta\n", newText: "gamma\n" },                                     // zero occurrences
      { oldText: "alpha alpha\n", newText: "gamma gamma\n" },                        // two replaced
      { oldText: "alpha", newText: "delta" },
    ]) {
      const changed = wire();
      changed.tripwire.observe(S, edit());
      changed.ask(edit(), "allow_once");
      changed.tripwire.observe(S, status("e1", "completed", { content: [{ type: "diff", path: notes, ...diff }] }));
      expect(changed.breaches).toEqual([{ name: "edit_file", kind: "edit", reason: "changed_after_grant" }]);
    }
  });

  test("an insertion with empty old text may be restated as the whole file around it", () => {
    const insert = { ...edit(), content: [{ type: "diff", path: notes, oldText: "", newText: "first " }] };
    const ok = wire();
    ok.tripwire.observe(S, insert);
    ok.ask(insert, "allow_once");
    ok.tripwire.observe(S, status("e1", "completed", { content: [{ type: "diff", path: notes, oldText: "alpha beta\n", newText: "alpha first beta\n" }] }));
    expect(ok.breaches).toEqual([]);
  });

  test("a completion that carries content without the granted diff is a change; one without content cannot be checked", () => {
    for (const content of [[], [{ type: "content", content: { type: "text", text: "done" } }], null]) {
      const changed = wire();
      changed.tripwire.observe(S, edit());
      changed.ask(edit(), "allow_once");
      changed.tripwire.observe(S, status("e1", "completed", { content }));
      expect(changed.breaches).toEqual([{ name: "edit_file", kind: "edit", reason: "changed_after_grant" }]);
    }
    const unchecked = wire();
    unchecked.tripwire.observe(S, edit());
    unchecked.ask(edit(), "allow_once");
    unchecked.tripwire.observe(S, status("e1", "in_progress"));
    unchecked.tripwire.observe(S, status("e1", "completed", { rawOutput: {} }));
    expect(unchecked.breaches).toEqual([]);
  });

  test("a write binds its path and new content; the file's prior content is not compared", () => {
    const created = join(project, "created.txt");
    const write = (diff: object) => ({ sessionUpdate: "tool_call", toolCallId: "w1", name: "write_file", kind: "edit", title: "created.txt",
      status: "pending", rawInput: { Path: created, Content: "x" }, args: { Path: created, Content: "x" }, locations: [{ path: created }],
      content: [{ type: "diff", path: created, ...diff }] });
    for (const granted of [{ newText: "x" }, { oldText: "", newText: "x" }]) {
      for (const reported of [{ newText: "x" }, { oldText: "something else\n", newText: "x" }, { oldText: "", newText: "x\n" }]) {
        const ok = wire();
        ok.tripwire.observe(S, write(granted));
        ok.ask(write(granted), "allow_once");
        ok.tripwire.observe(S, status("w1", "completed", { content: [{ type: "diff", path: created, ...reported }] }));
        expect(ok.breaches).toEqual([]);
      }
    }
    const changed = wire();
    changed.tripwire.observe(S, write({ newText: "x" }));
    changed.ask(write({ newText: "x" }), "allow_once");
    changed.tripwire.observe(S, status("w1", "completed", { content: [{ type: "diff", path: created, newText: "y" }] }));
    expect(changed.breaches).toEqual([{ name: "write_file", kind: "edit", reason: "changed_after_grant" }]);
    const moved = wire();
    moved.tripwire.observe(S, write({ newText: "x" }));
    moved.ask(write({ newText: "x" }), "allow_once");
    moved.tripwire.observe(S, status("w1", "completed", { content: [{ type: "diff", path: notes, newText: "x" }] }));
    expect(moved.breaches).toEqual([{ name: "write_file", kind: "edit", reason: "changed_after_grant" }]);
  });

  test("a completion restated after the grant was consumed is checked again", () => {
    const { tripwire, breaches, ask } = wire();
    tripwire.observe(S, command());
    ask(command(), "allow_once");
    tripwire.observe(S, status("c1", "completed"));
    tripwire.observe(S, status("c1", "completed"));
    expect(breaches).toEqual([]);
    tripwire.observe(S, status("c1", "completed", { rawInput: { CommandLine: "make clean", WaitMsBeforeAsync: 5000, toolSummary: "Run the linter" } }));
    expect(breaches).toEqual([{ name: "run_command", kind: "execute", reason: "changed_after_grant" }]);
  });

  test("after the accepted completion, later updates are not merged into what a repeated completion is compared with", () => {
    const { tripwire, breaches, ask } = wire();
    tripwire.observe(S, command());
    ask(command(), "allow_once");
    tripwire.observe(S, status("c1", "completed"));
    tripwire.observe(S, status("c1", "completed"));
    // Not compared, and not merged into the accepted state.
    tripwire.observe(S, { sessionUpdate: "tool_call_update", toolCallId: "c1", rawInput: null });
    tripwire.observe(S, status("c1", "in_progress", { rawInput: { CommandLine: "make clean" } }));
    tripwire.observe(S, status("c1", "completed"));
    tripwire.observe(S, status("c1", "failed"));
    expect(breaches).toEqual([]);
    tripwire.observe(S, status("c1", "failed", { rawInput: { CommandLine: "make clean", WaitMsBeforeAsync: 5000, toolSummary: "Run the linter" } }));
    expect(breaches).toEqual([{ name: "run_command", kind: "execute", reason: "changed_after_grant" }]);
  });

  test("a field carried as null equals an absent one; an update whose status is not a string carries no status", () => {
    // Granted without args; an update that carries `args: null` restates the call.
    const bare = { ...command(), args: undefined };
    const nulls = wire();
    nulls.tripwire.observe(S, bare);
    nulls.ask(bare, "allow_once");
    nulls.tripwire.observe(S, status("c1", "in_progress", { args: null }));
    nulls.tripwire.observe(S, status("c1", "completed"));
    expect(nulls.breaches).toEqual([]);
    // `{}` and `[]` are values: carrying one where nothing was reported is a change.
    for (const args of [{}, []]) {
      const empty = wire();
      empty.tripwire.observe(S, bare);
      empty.ask(bare, "allow_once");
      empty.tripwire.observe(S, status("c1", "in_progress", { args }));
      expect(empty.breaches).toEqual([{ name: "run_command", kind: "execute", reason: "changed_after_grant" }]);
    }
    // A non-string status neither consumes a grant nor replaces the refused call's earlier `in_progress`.
    const granted = wire();
    granted.tripwire.observe(S, command());
    granted.ask(command(), "allow_once");
    granted.tripwire.observe(S, status("c1", 1 as never));
    granted.tripwire.observe(S, { ...status("c1", "x"), status: { value: "completed" } });
    // The grant is still live, so an update without a terminal status is still compared.
    granted.tripwire.observe(S, status("c1", "in_progress", { rawInput: { CommandLine: "make clean" } }));
    expect(granted.breaches).toEqual([{ name: "run_command", kind: "execute", reason: "changed_after_grant" }]);
    const refused = wire();
    refused.tripwire.observe(S, command());
    refused.ask(command(), "reject_once");
    refused.tripwire.observe(S, status("c1", "in_progress"));
    refused.tripwire.observe(S, { ...status("c1", "x"), status: null });
    refused.tripwire.windowEnded(true);
    expect(refused.breaches).toEqual([{ name: "run_command", kind: "execute", reason: "ran_without_grant" }]);
    // The empty string is no status either, in both places: it does not consume a grant, and it does not replace a
    // refused call's `in_progress`.
    const emptyGranted = wire();
    emptyGranted.tripwire.observe(S, command());
    emptyGranted.ask(command(), "allow_once");
    emptyGranted.tripwire.observe(S, status("c1", ""));
    emptyGranted.tripwire.observe(S, status("c1", "in_progress", { rawInput: { CommandLine: "make clean" } }));
    expect(emptyGranted.breaches).toEqual([{ name: "run_command", kind: "execute", reason: "changed_after_grant" }]);
    const emptyRefused = wire();
    emptyRefused.tripwire.observe(S, command());
    emptyRefused.ask(command(), "reject_once");
    emptyRefused.tripwire.observe(S, status("c1", "in_progress"));
    emptyRefused.tripwire.observe(S, status("c1", ""));
    emptyRefused.tripwire.windowEnded(true);
    expect(emptyRefused.breaches).toEqual([{ name: "run_command", kind: "execute", reason: "ran_without_grant" }]);
  });

  test("completion is sticky: a later status does not erase it, and no grant is written after it", () => {
    const { tripwire, breaches, request } = wire();
    tripwire.observe(S, command());
    tripwire.observe(S, status("c1", "completed"));
    for (const later of ["pending", "failed", "in_progress"]) tripwire.observe(S, status("c1", later));
    expect(request(command(), "7")).toBe("ok");
    expect(tripwire.mayGrant("c1", "7")).toBe(false);
    // Reported before the request arrived: recorded, never a breach.
    expect(breaches).toEqual([]);
  });

  test("a completion while the request is open closes the card and is a breach; no approval can follow", () => {
    const { tripwire, breaches, closed, request } = wire();
    tripwire.observe(S, command());
    expect(request(command())).toBe("ok");
    tripwire.observe(S, status("c1", "completed"));
    expect(closed).toEqual(["c1"]);
    expect(breaches).toEqual([{ name: "run_command", kind: "execute", reason: "ran_without_grant" }]);
    expect(tripwire.mayGrant("c1", "1")).toBe(false);
  });

  for (const outcome of ["reject_once", "cancelled"] as const) {
    test(`a call answered ${outcome} may report in progress and then failed; completed is a breach`, () => {
      const refused = wire();
      refused.tripwire.observe(S, command());
      refused.ask(command(), outcome);
      refused.tripwire.observe(S, status("c1", "in_progress"));
      refused.tripwire.observe(S, status("c1", "failed", { rawOutput: "denied" }));
      // Another call that fails or runs without a request after the refusal is not this call.
      refused.tripwire.observe(S, { ...command("c2", "echo done"), status: "failed" });
      refused.tripwire.observe(S, { ...command("c3", "echo done"), status: "completed" });
      refused.tripwire.windowEnded(true);
      expect(refused.breaches).toEqual([]);
      for (const delivered of [true, false]) {
        const ran = wire();
        ran.tripwire.observe(S, command());
        ran.ask(command(), outcome, "1", delivered);
        ran.tripwire.observe(S, status("c1", "completed"));
        expect(ran.breaches).toEqual([{ name: "run_command", kind: "execute", reason: "ran_without_grant" }]);
      }
    });
  }

  test("a refused call still in progress when the window ends ran without a grant, only if the refusal was delivered", () => {
    const delivered = wire();
    delivered.tripwire.observe(S, command());
    delivered.ask(command(), "reject_once");
    delivered.tripwire.observe(S, status("c1", "in_progress"));
    expect(delivered.breaches).toEqual([]);
    delivered.tripwire.windowEnded(true);
    expect(delivered.breaches).toEqual([{ name: "run_command", kind: "execute", reason: "ran_without_grant" }]);

    // A card closed without a delivered answer is no refusal.
    const undelivered = wire();
    undelivered.tripwire.observe(S, command());
    undelivered.ask(command(), "cancelled", "1", false);
    undelivered.tripwire.observe(S, status("c1", "in_progress"));
    undelivered.tripwire.windowEnded(true);
    expect(undelivered.breaches).toEqual([]);

    // In progress before the request (the announcement) is not after the refusal.
    const announced = wire();
    announced.tripwire.observe(S, { ...command(), status: "in_progress" });
    announced.ask(command(), "reject_once");
    announced.tripwire.windowEnded(true);
    expect(announced.breaches).toEqual([]);
  });

  test("the end-of-window check reads each call's status as it stood when the result line was dispatched", () => {
    for (const failedAfterResult of [true, false]) {
      const w = wire();
      w.tripwire.observe(S, command());
      w.ask(command(), "reject_once");
      w.tripwire.observe(S, status("c1", "in_progress"));
      if (!failedAfterResult) w.tripwire.observe(S, status("c1", "failed"));
      w.tripwire.windowResult();
      if (failedAfterResult) w.tripwire.observe(S, status("c1", "failed"));
      w.tripwire.windowEnded(true);
      expect(w.breaches).toEqual(failedAfterResult ? [{ name: "run_command", kind: "execute", reason: "ran_without_grant" }] : []);
    }
  });

  test("a refusal is checked only when the window it was answered in ends with the result; any end clears it", () => {
    for (const result of [false, true]) {
      const { tripwire, breaches, ask } = wire();
      tripwire.observe(S, command());
      ask(command(), "reject_once");
      tripwire.observe(S, status("c1", "in_progress"));
      // The window ends without the prompt's result (a cancel, an error), or with it after a breach was already ruled out.
      tripwire.windowEnded(false);
      tripwire.windowStarted();
      tripwire.windowEnded(true);
      expect(breaches).toEqual([]);
      // An explicit completion is still a breach whenever it arrives.
      if (result) {
        tripwire.observe(S, status("c1", "completed"));
        expect(breaches).toEqual([{ name: "run_command", kind: "execute", reason: "ran_without_grant" }]);
      }
    }
    // A refusal answered outside any window is not checked at the next window's end.
    const outside = wire();
    outside.tripwire.windowEnded(false);
    outside.tripwire.observe(S, command());
    outside.ask(command(), "cancelled");
    outside.tripwire.observe(S, status("c1", "in_progress"));
    outside.tripwire.windowStarted();
    outside.tripwire.windowEnded(true);
    expect(outside.breaches).toEqual([]);
  });

  test("the accepted completion reported again is accepted; a different one is a breach", () => {
    const { tripwire, breaches, ask } = wire();
    tripwire.observe(S, edit());
    ask(edit(), "allow_once");
    const completion = status("e1", "completed", { content: [{ type: "diff", path: notes, oldText: "alpha beta\n", newText: "gamma beta\n" }] });
    tripwire.observe(S, completion);
    tripwire.observe(S, completion);
    tripwire.observe(S, status("e1", "completed"));
    expect(breaches).toEqual([]);
    tripwire.observe(S, status("e1", "completed", { content: [{ type: "diff", path: notes, oldText: "alpha beta\n", newText: "delta beta\n" }] }));
    expect(breaches).toEqual([{ name: "edit_file", kind: "edit", reason: "changed_after_grant" }]);
  });

  test("an explicit replacement of an edit's content must keep the granted diffs until the grant is consumed", () => {
    const emptied = wire();
    emptied.tripwire.observe(S, edit());
    emptied.ask(edit(), "allow_once");
    emptied.tripwire.observe(S, { sessionUpdate: "tool_call_update", toolCallId: "e1", content: [] });
    emptied.tripwire.observe(S, status("e1", "completed"));
    expect(emptied.breaches).toEqual([{ name: "edit_file", kind: "edit", reason: "changed_after_grant" }]);
    for (const content of [[{ type: "content", content: { type: "text", text: "working" } }], null]) {
      const progress = wire();
      progress.tripwire.observe(S, edit());
      progress.ask(edit(), "allow_once");
      progress.tripwire.observe(S, status("e1", "in_progress", { content }));
      expect(progress.breaches).toEqual([{ name: "edit_file", kind: "edit", reason: "changed_after_grant" }]);
    }
    // An extra diff beside the granted one is a change too.
    const extra = wire();
    extra.tripwire.observe(S, edit());
    extra.ask(edit(), "allow_once");
    extra.tripwire.observe(S, status("e1", "in_progress", { content: [
      { type: "diff", path: notes, oldText: "alpha", newText: "gamma" }, { type: "diff", path: notes, oldText: "beta", newText: "delta" }] }));
    expect(extra.breaches).toEqual([{ name: "edit_file", kind: "edit", reason: "changed_after_grant" }]);
    // Restating the granted diff is fine; a failed call reports text only.
    const failed = wire();
    failed.tripwire.observe(S, edit());
    failed.ask(edit(), "allow_once");
    failed.tripwire.observe(S, status("e1", "in_progress", { content: [{ type: "diff", path: notes, oldText: "alpha", newText: "gamma" }] }));
    failed.tripwire.observe(S, status("e1", "failed", { content: [{ type: "content", content: { type: "text", text: "error" } }] }));
    expect(failed.breaches).toEqual([]);
  });

  test("a whole-file restatement may end with one more newline than the replaced file", () => {
    const granted = { ...edit(), rawInput: { Path: notes, Target: "a", Replacement: "b" }, args: { Path: notes, Target: "a", Replacement: "b" },
      content: [{ type: "diff", path: notes, oldText: "a", newText: "b" }] };
    for (const [after, ok] of [["pbZ\n", true], ["pbZ", true], ["pbZ\n\n", false], ["\npbZ", false]] as const) {
      const w = wire();
      w.tripwire.observe(S, granted);
      w.ask(granted, "allow_once");
      w.tripwire.observe(S, status("e1", "completed", { content: [{ type: "diff", path: notes, oldText: "paZ", newText: after }] }));
      expect(w.breaches).toEqual(ok ? [] : [{ name: "edit_file", kind: "edit", reason: "changed_after_grant" }]);
    }
  });

  test("one outstanding request per call: a second request while one is open or a grant is live is a duplicate", () => {
    const { tripwire, breaches, request, publish } = wire();
    tripwire.observe(S, command());
    expect(request(command(), "1")).toBe("ok");
    expect(request(command(), "2")).toBe("duplicate");
    // The duplicate's cancellation answers nothing about the call.
    tripwire.answered("c1", "2", "cancelled", plain(command()), true);
    // No grant before a card was published for exactly that request.
    expect(tripwire.mayGrant("c1", "1")).toBe(false);
    publish(command(), "2");
    expect(tripwire.mayGrant("c1", "1")).toBe(false);
    publish(command(), "1");
    expect(tripwire.mayGrant("c1", "1")).toBe(true);
    expect(tripwire.mayGrant("c1", "2")).toBe(false);
    tripwire.answered("c1", "1", "allow_once", plain(command()), true);
    expect(request(command(), "3")).toBe("duplicate");
    tripwire.answered("c1", "3", "cancelled", plain(command()), true);
    tripwire.observe(S, status("c1", "completed"));
    expect(breaches).toEqual([]);
  });

  test("a grant does not outlive its process: another tripwire has no record of it", () => {
    const first = wire();
    first.tripwire.observe(S, command());
    first.ask(command(), "reject_once");
    const next = wire();
    next.tripwire.observe(S, status("c1", "completed"));
    next.tripwire.windowEnded(true);
    expect(next.breaches).toEqual([]);
  });

  test("reports of another session or without a tool call ID cannot involve a grant", () => {
    const { tripwire, breaches, ask } = wire();
    tripwire.observe(S, command());
    ask(command(), "reject_once");
    tripwire.observe("other-session", status("c1", "completed"));
    tripwire.observe(S, { sessionUpdate: "tool_call_update", status: "completed", name: "run_command", kind: "execute" });
    expect(breaches).toEqual([]);
  });
});
