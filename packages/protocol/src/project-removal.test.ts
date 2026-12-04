import { expect, test } from "bun:test";
import { parseProjectRemove, parseProjectRemoveResult, projectRemoveDeadline } from "./project-removal.ts";

const project = "prj_checkout";

test("project removal has a closed exact-ID request and bounded safe-integer deadline", () => {
  const body = { op: "project_remove", project, expiresAt: 301_000 } as const;
  expect(parseProjectRemove({ ...body, ckpt: {} })).toEqual(body);
  for (const change of [{ path: "/tmp/example" }, { project: "checkout" }, { expiresAt: 1.5 },
    { expiresAt: Number.MAX_SAFE_INTEGER + 1 }]) {
    expect(() => parseProjectRemove({ ...body, ...change })).toThrow(expect.objectContaining({ code: "invalid" }));
  }
  expect(() => projectRemoveDeadline(301_000, 1_000)).not.toThrow();
  expect(() => projectRemoveDeadline(301_001, 1_000)).toThrow(expect.objectContaining({ code: "invalid" }));
  expect(() => projectRemoveDeadline(1_000, 1_000)).toThrow(expect.objectContaining({ code: "expired" }));
});

test("project removal results are closed, bound to the request, and have mutually exclusive applied flags", () => {
  const request = { id: "cmd_1", project };
  const common = { op: "command_result", replyTo: request.id, at: 10, ckpt: {} };
  const accepted = { ...common, outcome: "accepted", disposition: "applied", project };
  const rejected = { ...common, outcome: "rejected", reason: "busy" };
  const unknown = { ...common, outcome: "indeterminate", reason: "delivery_unknown" };
  for (const flags of [{ removed: true, already: false }, { removed: false, already: true }] as const) {
    expect(parseProjectRemoveResult({ ...accepted, ...flags }, request))
      .toEqual({ replyTo: request.id, at: 10, outcome: "accepted", disposition: "applied", project, ...flags });
  }
  expect(parseProjectRemoveResult(rejected, request)).toMatchObject({ outcome: "rejected", reason: "busy" });
  expect(parseProjectRemoveResult(unknown, request)).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
  for (const result of [
    { ...accepted, removed: true, already: true },
    { ...accepted, removed: false, already: false },
    { ...accepted, removed: true, already: false, project: "prj_other" },
    { ...accepted, removed: true, already: false, replyTo: "cmd_other" },
    { ...rejected, project },
    { ...rejected, reason: "list_behind" },
    { ...unknown, reason: "busy" },
  ]) expect(() => parseProjectRemoveResult(result, request)).toThrow();
});
