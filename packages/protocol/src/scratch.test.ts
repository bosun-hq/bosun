import { expect, test } from "bun:test";
import { parseCommandResult } from "./envelopes.ts";
import { MAX_SCRATCH_BYTES, MAX_SCRATCH_DIRECTORIES, parseScratchCommand } from "./scratch.ts";

const thread = "thr_abcdefghijklmnopqrstuvwxyz";

test("scratch commands and list entries accept only their closed shapes", () => {
  expect(parseScratchCommand({ op: "scratch_list" })).toEqual({ op: "scratch_list" });
  expect(parseScratchCommand({ op: "scratch_remove", thread, expiresAt: 1 })).toEqual({ op: "scratch_remove", thread, expiresAt: 1 });
  for (const body of [{ op: "scratch_list", thread }, { op: "scratch_remove", thread, expiresAt: 1, path: "/private" },
    { op: "scratch_remove", thread, expiresAt: "1" }, { op: "scratch_remove", thread, expiresAt: 1.5 }]) {
    expect(() => parseScratchCommand(body)).toThrow("Invalid scratch command");
  }
  const body = { op: "command_result", replyTo: "scratch-list", outcome: "accepted", disposition: "applied", at: 1 };
  const entry = { thread, bytes: MAX_SCRATCH_BYTES, state: "idle" } as const;
  expect(parseCommandResult({ ...body, scratchDirectories: [entry] }).scratchDirectories).toEqual([entry]);
  for (const scratchDirectories of [[entry, entry], [{ ...entry, path: "/private" }], [{ ...entry, bytes: MAX_SCRATCH_BYTES + 1 }],
    [{ ...entry, state: "unknown" }], Array.from({ length: MAX_SCRATCH_DIRECTORIES + 1 }, () => entry)]) {
    expect(() => parseCommandResult({ ...body, scratchDirectories })).toThrow();
  }
  expect(() => parseCommandResult({ ...body, thread, scratchDirectories: [entry] })).toThrow();
  expect(() => parseCommandResult({ ...body, disposition: "queued", scratchDirectories: [entry] })).toThrow();
});
