import { expect, test } from "bun:test";
import { matchesLimitResume, onInconclusiveLimitProbe, recoverLimitContinue } from "./limit.ts";
import { parseLimit, parseLimitResume } from "./validate.ts";

const limit = parseLimit({
  pauseId: "pause_1", account: "acct_1", window: { kind: "weekly" },
  resetAt: null, resumeAt: null, autoResume: false, postponed: 0, attempt: "tsk_3.a1",
});
const resumeBody = {
  op: "limit_resume", thread: "thr_child", pauseId: "pause_1", attempt: "tsk_3.a1",
  enabled: true, now: true, origin: "user",
};

test("a signed toggle must match this pause of the current attempt", () => {
  const resume = parseLimitResume(resumeBody);
  const current = { thread: resume.thread, status: "waiting" as const, run: "run_7", data: limit };
  expect(matchesLimitResume(resume, current)).toBe(true);
  expect(matchesLimitResume(resume, { ...current, status: "completed" })).toBe(false);
  expect(matchesLimitResume(resume, { ...current, run: "run_9", data: { ...limit, pauseId: "pause_2" } })).toBe(false);
  expect(() => parseLimitResume({ ...resumeBody, pauseId: undefined })).toThrow(/pauseId/);
  expect(() => parseLimitResume({ ...resumeBody, pauseId: "pause 1" })).toThrow(/pauseId/);
  expect(() => parseLimit({ ...limit, pauseId: undefined })).toThrow(/pauseId/);
});

test("an inconclusive early manual probe leaves the pause and its timer alone", () => {
  const scheduled = parseLimit({ ...limit, autoResume: true, resetAt: 3_600_000, resumeAt: 3_620_000, postponed: 2 });
  const uncertain = parseLimit({ ...limit, dispatch: { state: "unknown", run: "run_8" } });
  for (const current of [limit, scheduled, uncertain]) {
    const result = onInconclusiveLimitProbe(current, "manual", 0);
    expect(result.outcome).toBe("probe_unknown");
    expect(result.limit).toBe(current);
    expect(parseLimit(result.limit)).toEqual(current);
  }
  expect(onInconclusiveLimitProbe(scheduled, "timer", 0).outcome).toBe("not_due");
  const result = onInconclusiveLimitProbe(scheduled, "timer", scheduled.resumeAt!);
  expect(result.outcome).toBe("postponed");
  expect(parseLimit(result.limit)).toMatchObject({ pauseId: "pause_1", postponed: 3, resumeAt: 3_920_000 });
  expect(onInconclusiveLimitProbe(result.limit, "timer", 3_920_000)).toMatchObject({
    outcome: "stopped", limit: { autoResume: false, resumeAt: null },
  });
});

test("recovery adopts a confirmed continuation under the original run id", () => {
  const interrupted = parseLimit({ ...limit, dispatch: { state: "unknown", run: "run_8" } });
  const intent = { pauseId: "pause_1", run: "run_8" };
  const proof = { ...intent, nativeTurn: "native_1", status: "active" as const };
  expect(recoverLimitContinue(interrupted, intent, proof)).toEqual({ outcome: "adopt", run: "run_8", nativeTurn: "native_1", status: "active" });
  expect(recoverLimitContinue(interrupted, intent, { ...proof, status: "terminal" })).toMatchObject({ outcome: "adopt", run: "run_8", status: "terminal" });
  expect(recoverLimitContinue(interrupted, intent, { ...proof, pauseId: "pause_0" })).toEqual({ outcome: "unknown" });
  expect(recoverLimitContinue(interrupted, intent, { ...proof, run: "run_7" })).toEqual({ outcome: "unknown" });
  const replaced = parseLimit({ ...limit, dispatch: { state: "unknown", run: "run_9" } });
  expect(recoverLimitContinue(replaced, intent, proof)).toEqual({ outcome: "unknown" });
  // The daemon may have crashed before rewriting the public limit record with dispatch.
  expect(recoverLimitContinue(limit, intent, proof)).toMatchObject({ outcome: "adopt", run: "run_8" });
  expect(recoverLimitContinue(interrupted, intent, null)).toEqual({ outcome: "unknown" });
});
