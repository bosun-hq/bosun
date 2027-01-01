import { describe, expect, test } from "bun:test";
import { commandDigest } from "./envelopes.ts";
import {
  CHILD_PROFILES, headerProfileState, implementedProfileRuntime, IMPLEMENTED_PROFILES, isProfileRuntime, parseHeaderProfile,
  parsePolicyProfiles, parseProfileList, parseTaskRequestProfile, PROFILE_IDS, profileRuntime, readRuntimeProfiles,
  readTaskProfilePolicy, runtimeProfile,
} from "./profiles.ts";
import {
  parseAnyRetryAction, parseRetryAction, parseRetryActionV2, RETRY_ACTION_KEYS, RETRY_ACTION_V2_KEYS, retryActionDigest,
  type RetryAction, type RetryActionV2,
} from "./task-orchestration.ts";
import { parseTaskRequest } from "./task-policy.ts";
import type { RecordBody } from "./types.ts";
import { parseRecordBody } from "./validate.ts";

describe("profile ids", () => {
  test("each profile belongs to one runtime; native runtimes are implemented, the visible ones are child-capable", () => {
    expect(PROFILE_IDS).toEqual([
      "dsh_native_default", "agy_native_default",
      "cursor_native_default", "opencode_native_default", "grok_native_default",
      "kiro_native_default", "pi_native_default", "muse_native_default", "fx_native_default", "devin_native_default",
    ]);
    expect(profileRuntime("dsh_native_default")).toBe("dsh");
    expect(profileRuntime("agy_native_default")).toBe("agy");
    expect(profileRuntime("cursor_native_default")).toBe("cursor");
    expect(profileRuntime("opencode_native_default")).toBe("opencode");
    expect(profileRuntime("grok_native_default")).toBe("grok");
    expect(profileRuntime("kiro_native_default")).toBe("kiro");
    expect(profileRuntime("pi_native_default")).toBe("pi");
    expect(profileRuntime("muse_native_default")).toBe("muse");
    expect(profileRuntime("fx_native_default")).toBe("fx");
    expect(profileRuntime("devin_native_default")).toBe("devin");
    expect(profileRuntime("claude_default")).toBeUndefined();
    expect(runtimeProfile("dsh")).toBe("dsh_native_default");
    expect(runtimeProfile("claude")).toBeUndefined();
    expect(runtimeProfile("codex")).toBeUndefined();
    expect(isProfileRuntime("agy")).toBe(true);
    expect(implementedProfileRuntime("agy")).toBe(true);
    expect(implementedProfileRuntime("dsh")).toBe(true);
    expect(implementedProfileRuntime("opencode")).toBe(true);
    expect(implementedProfileRuntime("pi")).toBe(true);
    expect(IMPLEMENTED_PROFILES).toEqual([...PROFILE_IDS]);
    expect(runtimeProfile("agy")).toBe("agy_native_default");
    expect(CHILD_PROFILES).toEqual(["dsh_native_default", "agy_native_default", "grok_native_default", "devin_native_default"]);
  });
});

describe("header profile", () => {
  test("is closed and well formed", () => {
    expect(parseHeaderProfile({ id: "dsh_native_default", runtimeEpoch: 3 })).toEqual({ id: "dsh_native_default", runtimeEpoch: 3 });
    for (const bad of [null, "dsh_native_default", {}, { id: "dsh_native_default" }, { id: "dsh_native_default", runtimeEpoch: -1 },
      { id: "dsh_native_default", runtimeEpoch: 1.5 }, { id: "other", runtimeEpoch: 0 },
      { id: "dsh_native_default", runtimeEpoch: 0, extra: true }]) {
      expect(() => parseHeaderProfile(bad)).toThrow();
    }
  });

  test("is valid only for its runtime and the current epoch", () => {
    const profile = { id: "dsh_native_default", runtimeEpoch: 0 } as const;
    expect(headerProfileState({ runtime: "dsh" })).toEqual({ state: "absent" });
    expect(headerProfileState({ runtime: "dsh", profile })).toEqual({ state: "valid", profile });
    expect(headerProfileState({ runtime: "dsh", runtimeEpoch: 0, profile }).state).toBe("valid");
    expect(headerProfileState({ runtime: "dsh", runtimeEpoch: 2, profile }).state).toBe("invalid");
    expect(headerProfileState({ runtime: "codex", profile }).state).toBe("invalid");
    expect(headerProfileState({ runtime: "agy", profile: { id: "agy_native_default", runtimeEpoch: 0 } }).state).toBe("valid");
    expect(headerProfileState({ runtime: "dsh", profile: "dsh_native_default" }).state).toBe("invalid");
    expect(headerProfileState({ runtime: "dsh", profile: null }).state).toBe("invalid");
  });
});

describe("profile lists", () => {
  test("policy profiles are unique subtask profiles with no all form", () => {
    expect(parsePolicyProfiles(undefined)).toEqual([]);
    expect(parsePolicyProfiles([])).toEqual([]);
    expect(parsePolicyProfiles(["dsh_native_default"])).toEqual(["dsh_native_default"]);
    expect(parsePolicyProfiles(["dsh_native_default", "agy_native_default"])).toEqual(["dsh_native_default", "agy_native_default"]);
    for (const bad of ["all", ["all"], ["cursor_native_default"], ["dsh_native_default", "dsh_native_default"], [1], null]) {
      expect(() => parsePolicyProfiles(bad)).toThrow();
    }
    expect(() => parseProfileList(Array(17).fill(0).map((_, i) => "p" + i))).toThrow();
  });

  test("inventory rows keep only profiles known for their runtime", () => {
    expect(readRuntimeProfiles("dsh", ["dsh_native_default", "agy_native_default", "future"])).toEqual(["dsh_native_default"]);
    expect(readRuntimeProfiles("agy", ["agy_native_default"])).toEqual(["agy_native_default"]);
    expect(readRuntimeProfiles("claude", ["dsh_native_default"])).toBeUndefined();
    expect(readRuntimeProfiles("dsh", "dsh_native_default")).toBeUndefined();
    expect(readRuntimeProfiles("dsh", [])).toBeUndefined();
  });

  test("taskProfilePolicy is closed and sorted", () => {
    const policy = { revision: 4, default: [], peers: [{ source: "dev_a", profiles: ["dsh_native_default"] }, { source: "dev_b", profiles: [] }] };
    expect(readTaskProfilePolicy(policy)).toEqual(policy as never);
    expect(readTaskProfilePolicy({ ...policy, peers: [...policy.peers].reverse() })).toBeUndefined();
    expect(readTaskProfilePolicy({ ...policy, peers: [policy.peers[0], policy.peers[0]] })).toBeUndefined();
    expect(readTaskProfilePolicy({ ...policy, extra: 1 })).toBeUndefined();
    expect(readTaskProfilePolicy({ ...policy, default: "all" })).toBeUndefined();
    expect(readTaskProfilePolicy({ ...policy, default: ["agy_native_default"] })).toEqual({ ...policy, default: ["agy_native_default"] } as never);
    expect(readTaskProfilePolicy({ ...policy, default: ["cursor_native_default"] })).toBeUndefined();
    expect(readTaskProfilePolicy({ ...policy, revision: -1 })).toBeUndefined();
    expect(readTaskProfilePolicy({ ...policy, peers: [{ source: "dev_a", profiles: [], more: 1 }] })).toBeUndefined();
  });
});

describe("task request profile", () => {
  const data = {
    request: "req_1", source: "dev_source", task: "tsk_1", attempt: "tsk_1.a1", spawnDigest: "RSijx5xKruJCox5YY2Zlf46aPxHMjSywQNm_Yasbu2M",
    project: "prj_web", runtime: "dsh", mode: "approval_required", textPreview: "Run", expiresAt: 10, policyRevision: 1,
  };
  const record = (extra: Record<string, unknown>) =>
    ({ item: "req_1", kind: "task_request", status: "pending", ts: 1, data: { ...data, ...extra } }) as never;

  test("is read only by a reader that asks for it, and must match the runtime", () => {
    expect(() => parseTaskRequest(record({}))).not.toThrow();
    expect(parseTaskRequest(record({ text: "Run everything" })).data.text).toBe("Run everything");
    for (const text of ["Walk", 1, null]) expect(() => parseTaskRequest(record({ text }))).toThrow();
    expect(() => parseTaskRequest(record({ profile: "dsh_native_default" }))).toThrow();
    expect(parseTaskRequest(record({ profile: "dsh_native_default" }), { profiles: true }).data.profile).toBe("dsh_native_default");
    expect(parseTaskRequest(record({ runtime: "agy", profile: "agy_native_default" }), { profiles: true }).data.profile).toBe("agy_native_default");
    expect(() => parseTaskRequest(record({ profile: "agy_native_default" }), { profiles: true })).toThrow();
    expect(() => parseTaskRequest(record({ runtime: "cursor", profile: "cursor_native_default" }), { profiles: true })).toThrow();
    expect(() => parseTaskRequest(record({ runtime: "codex", profile: "dsh_native_default" }), { profiles: true })).toThrow();
    expect(() => parseTaskRequestProfile("dsh", undefined)).toThrow();
  });

  test("reaches a client with the thread record, as does a withdrawn request", () => {
    const agy = record({ runtime: "agy", profile: "agy_native_default" }) as RecordBody;
    expect(parseRecordBody(agy)).toEqual(agy);
    const withdrawn: RecordBody = { ...agy, status: "cancelled", data: { ...agy.data, reason: "withdrawn" } };
    expect(parseRecordBody(withdrawn)).toEqual(withdrawn);
    expect(() => parseRecordBody(record({ profile: "agy_native_default" }))).toThrow();
  });
});

const r1: RetryAction = {
  v: 1, orchestrationVersion: 1, thread: "thr_parent01", task: "tsk_0001", from: "tsk_0001.a1", target: "dev_machineA",
  project: "prj_web", runtime: "claude", model: "opus", modelSource: "sent", workspace: "shared", base: null, returns: null,
  text: "DPl8qRmpjuqvmQqergYerDdQolwrBhOH6hfqg5PZ29E", attachments: [], refs: [], dependencies: [], peers: [],
  includeResults: false,
};
const r5: RetryActionV2 = {
  ...r1, v: 2, orchestrationVersion: 2, task: "tsk_0005", from: "tsk_0005.a2", runtime: "dsh", model: "default",
  modelSource: "default", profile: "dsh_native_default",
};
const r6: RetryActionV2 = {
  ...r5, task: "tsk_0006", from: "tsk_0006.a1", target: "dev_machineB", project: "prj_api", model: "dsh-pro", modelSource: "sent",
  workspace: "worktree", base: "0123456789abcdef0123456789abcdef01234567", returns: "RSijx5xKruJCox5YY2Zlf46aPxHMjSywQNm_Yasbu2M",
  text: "z14CpDhxqQ_1ahv26BYPRxll2wkoLEPHDyc2iiDy_9s",
};

describe("retry action version 2", () => {
  test.each([
    ["R5", r5, "rFTFeN9fVtfmndeqBG5l58WR__CdT5oX_3c_RRWUtgc"],
    ["R6", r6, "3lR3x7LnJZpEvNK3R7mCABh1CrLuQPzS0kDY08KrJPM"],
  ] as const)("%s parses and digests to its published action", (_name, action, digest) => {
    expect(Object.keys(action)).toHaveLength(20);
    expect(RETRY_ACTION_V2_KEYS).toHaveLength(20);
    expect(parseRetryActionV2(JSON.parse(JSON.stringify(action)))).toEqual(action);
    expect(parseAnyRetryAction(action)).toEqual(action);
    expect(retryActionDigest(parseRetryActionV2(action))).toBe(digest);
    expect(retryActionDigest(action)).toBe(commandDigest(action));
    const reversed = Object.fromEntries(Object.entries(action).reverse());
    expect(retryActionDigest(parseRetryActionV2(reversed))).toBe(digest);
  });

  test("a version-1 action for the same attempt digests differently, so it cannot authorize a profile retry", () => {
    const { profile: _profile, ...rest } = r5;
    const v1 = { ...rest, v: 1, orchestrationVersion: 1 } as RetryAction;
    expect(Object.keys(v1)).toHaveLength(19);
    expect(parseRetryAction(v1)).toEqual(v1);
    expect(retryActionDigest(v1)).toBe("78UsCP6u2QsF1LHQ07hJES1955ALELd_iDe43FNyLXY");
    expect(retryActionDigest(v1)).not.toBe(retryActionDigest(r5));
  });

  test("every key is required and no other key is accepted", () => {
    for (const key of RETRY_ACTION_V2_KEYS) {
      const { [key]: _dropped, ...rest } = r5;
      expect(() => parseRetryActionV2(rest)).toThrow();
    }
    expect(() => parseRetryActionV2({ ...r5, extra: null })).toThrow();
    expect(RETRY_ACTION_V2_KEYS.slice(0, 19)).toEqual([...RETRY_ACTION_KEYS]);
  });

  test.each([
    ["version 2 with orchestration version 1", { v: 2, orchestrationVersion: 1 }],
    ["version 1 with orchestration version 2", { v: 1, orchestrationVersion: 2 }],
    ["version 1 throughout", { v: 1, orchestrationVersion: 1 }],
    ["a profile for another runtime", { runtime: "claude" }],
    ["a reserved profile that is not a subtask profile", { runtime: "cursor", profile: "cursor_native_default" }],
    ["an unknown profile", { profile: "dsh_other" }],
    ["a null profile", { profile: null }],
    ["a non-empty input list", { refs: [{ ref: "ref_1" }] }],
  ])("rejects %s", (_name, change) => {
    expect(() => parseRetryActionV2({ ...r5, ...change })).toThrow();
  });

  test("the version-1 parser rejects both crossed version pairs and any profile", () => {
    const { profile: _profile, ...rest } = r5;
    expect(() => parseRetryAction({ ...rest, v: 2, orchestrationVersion: 1 })).toThrow();
    expect(() => parseRetryAction({ ...rest, v: 1, orchestrationVersion: 2 })).toThrow();
    expect(() => parseRetryAction({ ...rest, v: 2, orchestrationVersion: 2 })).toThrow();
    expect(() => parseRetryAction(r5)).toThrow();
    expect(() => parseRetryAction({ ...r1, profile: "dsh_native_default" })).toThrow();
    expect(() => parseAnyRetryAction({ ...rest, v: 2, orchestrationVersion: 1 })).toThrow();
    expect(() => parseAnyRetryAction({ ...rest, v: 1, orchestrationVersion: 2 })).toThrow();
  });
});
