import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyQuarantine } from "./quarantine.ts";
import { AgyState, openAgyState } from "./state.ts";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const cache = () => {
  const directory = mkdtempSync(join(tmpdir(), "bosun-agy-state-"));
  directories.push(directory);
  return directory;
};
const tested = (cacheDirectory: string | null, extra: object = {}) =>
  new AgyState({ cacheDirectory, now: () => 1_000, ...extra });

describe("version gate", () => {
  test("the minimum and every later x.y.z run; a lower version is outdated; an unparsable one has no build state", () => {
    const state = openAgyState({ cacheDirectory: null });
    expect(state.versionGate("1.5.25")).toBeUndefined();
    expect(state.versionGate("1.5.26")).toBeUndefined();
    expect(state.versionGate("2.0.0")).toBeUndefined();
    expect(state.versionGate("1.5.20")).toEqual({ state: "outdated", failure: {
      class: "runtime_unavailable", retryable: false, message: "Antigravity 1.5.20 is older than 1.5.25, the oldest version Bosun supports" } });
    for (const version of [null, "1.5.25; rm -rf /", "1.5.25-rc.1", "v1.5.25", "1.5.25-beta", "01.5.25"]) {
      expect(state.versionGate(version)).toEqual({ failure: {
        class: "runtime_unavailable", retryable: false, message: "Antigravity did not report a version Bosun can check" } });
    }
  });

  test("a quarantine names one exact version; other supported versions keep running", () => {
    const state = tested(null);
    state.quarantine.quarantine("1.5.25", { name: "run_command", kind: "execute" });
    expect(state.versionGate("1.5.25")?.state).toBe("quarantined");
    expect(state.versionGate("1.5.26")).toBeUndefined();
  });
});

describe("quarantine", () => {
  test("stops the version in memory and tells listeners before the record is saved, and survives a restart", () => {
    const directory = cache();
    const writes: string[] = [];
    const state = tested(directory, { writeQuarantine: (file: string, text: string) => {
      writes.push(state.quarantine.state("1.5.25"));
      writeFileSync(file, text, { mode: 0o600 });
    } });
    const order: string[] = [];
    state.quarantine.onQuarantine(version => order.push(`stopped ${version} ${state.quarantine.state(version)}`));
    state.onChange(() => order.push("inventory"));
    state.quarantine.quarantine("1.5.25", { name: "run_command", kind: "execute" });
    expect(order).toEqual(["stopped 1.5.25 quarantine_unsaved", "inventory"]);
    expect(writes).toEqual(["quarantine_unsaved"]);
    expect(state.quarantine.state("1.5.25")).toBe("quarantined");
    expect(state.versionGate("1.5.25")?.failure.message)
      .toBe("Antigravity 1.5.25 is stopped on this writer because it reported an action that did not match Bosun's answer to its request");
    const file = join(directory, "agy-quarantine.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([{ version: "1.5.25", revision: 1, shape: { name: "run_command", kind: "execute" }, at: 1_000 }]);
    // Persistent for this writer: a new daemon start on the same data directory reads it back.
    expect(tested(directory).versionGate("1.5.25")?.state).toBe("quarantined");
  });

  test("stays stopped when the save fails, retries, and is lost only by a restart before any save", () => {
    const directory = cache();
    let fail = true;
    const logs: string[] = [];
    const state = tested(directory, { log: (line: string) => logs.push(line), writeQuarantine: (file: string, text: string) => {
      if (fail) throw new Error("disk full");
      writeFileSync(file, text);
    } });
    state.quarantine.quarantine("1.5.25", { name: "search_web", kind: "search" });
    expect(state.versionGate("1.5.25")).toEqual({ state: "quarantine_unsaved", failure: {
      class: "runtime_unavailable", retryable: false, message: "Antigravity 1.5.25 is stopped on this writer, and the stop could not be saved" } });
    expect(logs).toEqual(["agy quarantine record save failed"]);
    expect(tested(directory).versionGate("1.5.25")).toBeUndefined();
    fail = false;
    expect(state.quarantine.flush()).toBe(true);
    expect(state.versionGate("1.5.25")?.state).toBe("quarantined");
    expect(tested(directory).versionGate("1.5.25")?.state).toBe("quarantined");
    state.close();
  });

  test("an unreadable record stops every version; only a release that supersedes a record clears it", () => {
    const directory = cache();
    const file = join(directory, "agy-quarantine.json");
    writeFileSync(file, "{not json");
    expect(tested(directory).versionGate("1.5.25")?.state).toBe("quarantined");
    expect(tested(directory).versionGate("1.6.0")?.state).toBe("quarantined");
    writeFileSync(file, JSON.stringify([{ version: "1.5.25", revision: 1, shape: { name: "x", kind: "y" }, at: 1 }]));
    expect(tested(directory).versionGate("1.5.25")?.state).toBe("quarantined");
    const release = (clears: { version: string; revision: number }[]) => new AgyQuarantine({ file, clears, now: () => 1 }).state("1.5.25");
    expect(release([{ version: "1.5.25", revision: 1 }])).toBe("clear");
    expect(release([{ version: "1.5.25", revision: 0 }])).toBe("quarantined");
    expect(release([{ version: "1.5.26", revision: 9 }])).toBe("quarantined");
  });
});

describe("quarantine records", () => {
  const record = (version: string, name = "run_command") => ({ version, revision: 1, shape: { name, kind: "execute" }, at: 1 });

  test("are read again before every open and saved by read-merge-write, never dropping a record this process did not write", () => {
    const directory = cache();
    const file = join(directory, "agy-quarantine.json");
    const state = tested(directory);
    expect(state.versionGate("1.6.0")).toBeUndefined();
    // A record that reached the file after this process loaded it.
    writeFileSync(file, JSON.stringify([record("1.6.0", "search_web")]));
    state.beforeOpen();
    expect(state.versionGate("1.6.0")?.state).toBe("quarantined");
    writeFileSync(file, JSON.stringify([record("1.6.1")]));
    state.quarantine.quarantine("1.5.25", { name: "edit_file", kind: "edit" });
    const saved = JSON.parse(readFileSync(file, "utf8")) as { version: string }[];
    expect(saved.map(entry => entry.version).sort()).toEqual(["1.5.25", "1.6.0", "1.6.1"]);
    // A re-read never forgets what this process holds, even when the file loses it.
    writeFileSync(file, "[]");
    state.beforeOpen();
    expect(state.versionGate("1.5.25")?.state).toBe("quarantined");
  });

  test("a file that turns unreadable stops every version and is never overwritten", () => {
    const directory = cache();
    const file = join(directory, "agy-quarantine.json");
    const state = tested(directory);
    writeFileSync(file, "{torn");
    state.quarantine.quarantine("1.5.25", { name: "edit_file", kind: "edit" });
    expect(readFileSync(file, "utf8")).toBe("{torn");
    expect(state.versionGate("1.5.25")?.state).toBe("quarantine_unsaved");
    expect(state.versionGate("1.6.0")?.state).toBe("quarantined");
    state.close();
  });

  test("a file that reads and validates again ends the unreadable state, on a re-read or a save", () => {
    const directory = cache();
    const file = join(directory, "agy-quarantine.json");
    const state = tested(directory);
    writeFileSync(file, "{torn");
    state.beforeOpen();
    expect(state.versionGate("1.6.0")?.state).toBe("quarantined");
    writeFileSync(file, JSON.stringify([record("1.6.1")]));
    state.beforeOpen();
    expect(state.versionGate("1.6.0")).toBeUndefined();
    expect(state.versionGate("1.6.1")?.state).toBe("quarantined");
    // A failed save leaves the version unsaved; the retry after the file is repaired saves and clears the state.
    writeFileSync(file, "{torn");
    state.quarantine.quarantine("1.5.25", { name: "edit_file", kind: "edit" });
    expect(state.versionGate("1.6.0")?.state).toBe("quarantined");
    writeFileSync(file, "[]");
    expect(state.quarantine.flush()).toBe(true);
    expect(state.versionGate("1.6.0")).toBeUndefined();
    expect(state.versionGate("1.5.25")?.state).toBe("quarantined");
    expect((JSON.parse(readFileSync(file, "utf8")) as { version: string }[]).map(entry => entry.version).sort()).toEqual(["1.5.25", "1.6.1"]);
    state.close();
  });

  test("records are keyed by the canonical version string; a record with any other version cannot be read", () => {
    const directory = cache();
    const file = join(directory, "agy-quarantine.json");
    writeFileSync(file, JSON.stringify([record("1.6.0")]));
    expect(tested(directory).versionGate("1.6.0")?.state).toBe("quarantined");
    expect(tested(directory).versionGate("1.6.1")).toBeUndefined();
    for (const version of ["v1.6.0", "01.6.0", "1.6.0-beta"]) {
      writeFileSync(file, JSON.stringify([record(version)]));
      expect(tested(directory).versionGate("1.7.0")?.state).toBe("quarantined");
    }
  });
});

describe("catalog", () => {
  const options = (model: string, level: string | undefined, levels: string[] | undefined) => [
    { id: "model", type: "select", currentValue: model, options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { value: "gemini-pro-orchestrator", name: "Orchestrator" }] },
    ...(levels ? [{ id: "thought_level", type: "select", currentValue: level, options: levels.map(value => ({ value, name: value })) }] : []),
    { id: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
  ];

  test("is built only from observations of one version, with the default only from session/new", () => {
    const directory = cache();
    const state = tested(directory);
    expect(state.catalog.models("1.5.25")).toBeUndefined();
    state.catalog.observe("1.5.25", "resume", options("gemini-4-neon", "high", ["low", "medium", "high", "xhigh"]));
    // No default yet: a resume never names it.
    expect(state.catalog.models("1.5.25")).toBeUndefined();
    state.catalog.observe("1.5.25", "new", options("gemini-4-neon", "high", ["low", "medium", "high", "xhigh", "turbo"]));
    state.catalog.observe("1.5.25", "config", options("gemini-4-carbon", "high", ["low", "medium", "high"]));
    state.catalog.observe("1.5.25", "config", options("gemini-pro-orchestrator", undefined, undefined));
    expect(state.catalog.models("1.5.25")).toEqual([
      { id: "gemini-4-neon", label: "Gemini 4 Neon", default: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "high" },
      { id: "gemini-pro-orchestrator", label: "Orchestrator" },
    ]);
    expect(state.catalog.models("1.5.26")).toBeUndefined();
    expect(state.catalog.models("1.5.25")?.some(model => "fast" in model)).toBe(false);
    expect(statSync(join(directory, "agy-catalog.json")).mode & 0o777).toBe(0o600);
    expect(tested(directory).catalog.models("1.5.25")).toHaveLength(3);
    // Another version discards the earlier observations.
    state.catalog.observe("1.5.26", "config", options("gemini-4-neon", "high", ["low"]));
    expect(state.catalog.models("1.5.25")).toBeUndefined();
    expect(state.catalog.models("1.5.26")).toBeUndefined();
  });
});
