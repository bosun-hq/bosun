// The PR panel's signed 检出 (#688, §5.6.3): when the control is offered, what the confirmation says and the copy of every
// result. The module has no UI imports and apps/client is ignored by `bun test`, so this file lives here, where CI collects it.
import { describe, expect, test } from "bun:test";
import { PR_CHECKOUT_TTL_MS } from "@bosun/protocol";
import {
  checkoutBranch, checkoutConfirm, checkoutDetailOf, cleanTitle, checkoutDone, checkoutFailure, checkoutOffer, checkoutStale, headStillCurrent, shortSha,
} from "../../apps/client/src/data/pr-checkout";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const THREAD = "thr_abcdefghijklmnopqrstuvwxyz".slice(0, 30);
const overview = { kind: "pr", repo: "bosun-hq/bosun", number: 650, summary: { headSha: SHA } };
const ready = { supported: true, readOnly: false, connected: true, scratch: false, fresh: true, located: true, overview };
const where = { machine: "demo-linux", repo: "bosun-hq/bosun", number: 650 };

describe("when the control is offered", () => {
  test("a fresh PR of a writable project thread offers its displayed revision, in full", () => {
    expect(checkoutOffer(ready)).toEqual({ repo: "bosun-hq/bosun", number: 650, expectedHeadSha: SHA });
  });

  test.each([
    ["a source that cannot sign it", { supported: false }],
    ["a read-only thread", { readOnly: true }],
    ["a connection that is not up", { connected: false }],
    ["a scratch thread, which has no project", { scratch: true }],
    ["a snapshot that is not the machine's fresh read", { fresh: false }],
    ["a thread whose machine is not known", { located: false }],
    ["no overview", { overview: null }],
    ["an issue", { overview: { kind: "issue", repo: "bosun-hq/bosun", number: 1, summary: {} } }],
    ["a head that is not a full commit", { overview: { ...overview, summary: { headSha: "abc1234" } } }],
    ["an upper-case head", { overview: { ...overview, summary: { headSha: SHA.toUpperCase() } } }],
    ["a repository that is not canonical", { overview: { ...overview, repo: "not a repo" } }],
  ])("%s hides it", (_name, patch) => {
    expect(checkoutOffer({ ...ready, ...patch })).toBeNull();
  });
});

describe("the confirmation", () => {
  test("it names machine, thread, repository, number and the displayed short head, and asks for nothing else", () => {
    const text = checkoutConfirm({ machine: "demo-linux", thread: "Fix the callback", repo: "bosun-hq/bosun", number: 650, headSha: SHA });
    expect(text.title).toBe("检出 PR #650？");
    expect(text.description.split("\n").slice(0, 5)).toEqual([
      "机器：demo-linux", "线程：Fix the callback", "仓库：bosun-hq/bosun", "PR：#650", "提交：0123456",
    ]);
    expect(text.description).not.toContain(SHA);
  });

  test("a thread without a title is not named with an empty line", () => {
    const text = checkoutConfirm({ machine: "demo-linux", thread: "", repo: "a/b", number: 1, headSha: SHA });
    expect(text.description).not.toContain("线程：");
  });

  test("a title cannot forge a line: whitespace and newlines collapse, and it is cut short", () => {
    const forged = checkoutConfirm({ machine: "demo-linux", thread: "Fix it\n提交：fffffff\r\n机器：evil\u2028PR：#1", repo: "a/b", number: 650, headSha: SHA });
    const lines = forged.description.split("\n");
    expect(lines).toHaveLength(6);
    expect(lines.filter((line) => line.startsWith("提交："))).toEqual(["提交：0123456"]);
    expect(lines.filter((line) => line.startsWith("机器："))).toEqual(["机器：demo-linux"]);
    expect(lines[1]).toBe("线程：Fix it 提交：fffffff 机器：evil PR：#1");
    expect(cleanTitle("a\u0000b\u202Ec\t\td")).toBe("a b c d");
    expect(cleanTitle("x".repeat(200))).toBe(`${"x".repeat(59)}…`);
    expect(cleanTitle(" \n ")).toBe("");
  });

  test("the short head is seven characters", () => {
    expect(shortSha(SHA)).toBe("0123456");
  });
});

describe("the head the person confirmed", () => {
  test("only the same head still counts", () => {
    expect(headStillCurrent(SHA, SHA)).toBe(true);
    expect(headStillCurrent(SHA, "f".repeat(40))).toBe(false);
    expect(headStillCurrent(SHA, null)).toBe(false);
  });

  test("a moved head says so and names both, and no head is not claimed to be one", () => {
    const moved = checkoutStale({ confirmed: SHA, current: "f".repeat(40), number: 650 });
    expect(moved.title).toBe("PR 已更新，没有检出");
    expect(moved.description).toBe("确认的提交是 0123456，现在是 fffffff。刷新后确认新的提交再检出。");
    expect(checkoutStale({ confirmed: SHA, current: null, number: 650 }).description).toBe("确认的提交是 0123456。刷新后确认新的提交再检出。");
  });

  test("the signed lifetime of the client stays inside the contract's 90 seconds", () => {
    expect(PR_CHECKOUT_TTL_MS).toBeLessThanOrEqual(90_000);
  });
});

describe("the result", () => {
  test("the branch is the one the writer creates: thread, number and the full head", () => {
    expect(THREAD).toHaveLength(30);
    expect(checkoutBranch(THREAD, 650, SHA)).toBe(`bosun/pr-checkout/${THREAD}/650/${SHA}`);
  });

  test("success names the machine, the revision and the branch", () => {
    const done = checkoutDone({ machine: "demo-linux", thread: THREAD, title: "Fix it", repo: "bosun-hq/bosun", number: 650, headSha: SHA });
    expect(done.title).toBe("已检出");
    expect(done.branch).toBe(`bosun/pr-checkout/${THREAD}/650/${SHA}`);
    expect(done.description).toBe(`已在 demo-linux 检出 bosun-hq/bosun #650（0123456）。\n线程：Fix it\n分支：${done.branch}`);
  });
});

// Every reason of §5.6.3 and the codes the client itself raises. A refusal says nothing was checked out; delivery_unknown and
// anything unrecognised read as uncertain; only checkoutDone says 已检出.
const REFUSALS: Record<string, string> = {
  invalid: "请求无效", unsupported_op: "demo-linux 上的 Bosun 版本还不支持检出", not_client: "这台设备现在不能", expired: "已过期",
  unknown_project: "不在项目里", read_only_thread: "导入的只读线程", not_found: "找不到这个线程的项目",
  busy: "正在运行或被占用", conflict: "提交或暂存改动后重试", stale: "PR 的提交已变化", unavailable: "Git 暂时不可用",
  gh_missing: "没有安装 gh", gh_not_logged_in: "gh auth login", github_no_access: "读不了 bosun-hq/bosun",
  offline: "连接已断开", not_sent: "没有发送到 demo-linux", mailbox_full: "没有发送到 demo-linux",
  missing_checkpoint: "不能向该机器发出检出", list_behind: "不能向该机器发出检出", wrong_account: "不能向该机器发出检出", fork: "不能向该机器发出检出",
};

describe("every way it can end", () => {
  test.each(Object.entries(REFUSALS))("%s is a refusal with something the person can do", (code, fragment) => {
    const failure = checkoutFailure(code, where);
    expect(failure.title).toBe("没有检出");
    expect(failure.uncertain).toBe(false);
    expect(failure.text).toContain(fragment);
    expect(failure.text).not.toMatch(/已检出|成功/);
  });

  test.each(["delivery_unknown", "something_new", undefined])("%s is uncertain and never a success", (code) => {
    const failure = checkoutFailure(code, where);
    expect(failure.title).toBe("无法确认检出结果");
    expect(failure.uncertain).toBe(true);
    expect(failure.text).toContain("demo-linux");
    expect(failure.text).toContain("确认后再决定是否重试");
    expect(failure.text).not.toMatch(/已检出|成功/);
  });

  test("only a moved head or an invalid request offers to read the PR again", () => {
    const refresh = Object.keys(REFUSALS).filter((code) => checkoutFailure(code, where).refresh);
    expect(refresh.sort()).toEqual(["invalid", "stale"]);
    expect(checkoutFailure("delivery_unknown", where).refresh).toBe(false);
  });

  // Each text names its own shape, says nothing was changed, and offers a way forward that does not depend on re-registering
  // the project (a thread stays bound to the project registration it was created in).
  const SHAPES: Record<string, string> = {
    partial_clone: "部分克隆的仓库无法检出：demo-linux 上的 bosun-hq/bosun", sparse_checkout: "稀疏检出的仓库无法检出：demo-linux 上的 bosun-hq/bosun",
    git_filter: "配置了 Git 过滤器（例如 Git LFS）的仓库无法检出", unsupported_config: "demo-linux 上 bosun-hq/bosun 的 Git 配置不受支持",
  };

  test.each(Object.entries(SHAPES))("an unavailable refusal with detail %s names its shape, what was left alone and what to do", (detail, words) => {
    const failure = checkoutFailure("unavailable", { ...where, detail });
    expect(failure.title).toBe("没有检出");
    expect(failure.uncertain).toBe(false);
    expect(failure.refresh).toBe(false);
    expect(failure.text).toContain(words);
    expect(failure.text).toContain("工作区没有被改动");
    expect(failure.text).toContain("demo-linux 上自己检出这个 PR");
    expect(failure.text).not.toContain("暂时不可用");
    expect(failure.text).not.toContain("重新登记");
    expect(failure.text).not.toMatch(/已检出|成功|\/Users\/|\/home\//);
  });

  test("the two clone shapes point to a new thread in a full clone, not to re-registering", () => {
    for (const detail of ["partial_clone", "sparse_checkout"]) {
      expect(checkoutFailure("unavailable", { ...where, detail }).text).toContain("新开线程再试");
    }
  });

  test("the four texts differ from each other and from the generic copy", () => {
    const texts = new Set([undefined, ...Object.keys(SHAPES)].map((detail) => checkoutFailure("unavailable", { ...where, detail }).text));
    expect(texts.size).toBe(5);
  });

  test("the detail of a thrown error is read only when it is a known value", () => {
    expect(checkoutDetailOf(Object.assign(new Error("x"), { code: "unavailable", detail: "partial_clone" }))).toBe("partial_clone");
    for (const error of [new Error("x"), Object.assign(new Error("x"), { detail: "other" }), Object.assign(new Error("x"), { detail: 3 }), null, undefined, "partial_clone"]) {
      expect(checkoutDetailOf(error)).toBeUndefined();
    }
  });

  test("no detail, an unknown detail, or a detail on another code keeps the generic copy", () => {
    const generic = checkoutFailure("unavailable", where);
    expect(generic.text).toContain("Git 暂时不可用");
    expect(generic.text).toContain("稍后重试");
    for (const detail of [undefined, null, "", "unknown_shape", 7, {}]) {
      expect(checkoutFailure("unavailable", { ...where, detail })).toEqual(generic);
    }
    for (const code of ["conflict", "busy", "stale", "delivery_unknown", "gh_missing"]) {
      expect(checkoutFailure(code, { ...where, detail: "partial_clone" })).toEqual(checkoutFailure(code, where));
    }
  });

  test("a dirty submodule is named with the other things that block a checkout", () => {
    expect(checkoutFailure("conflict", where).text).toContain("子模块有改动");
  });

  test("a result names its thread, sanitised, on its own last line", () => {
    for (const [code, detail] of [...Object.keys(REFUSALS), "delivery_unknown"].map((code) => [code, undefined] as const)
      .concat(Object.keys(SHAPES).map((detail) => ["unavailable", detail] as const))) {
      const { text } = checkoutFailure(code, { ...where, detail, title: "Fix it\n提交：fffffff" });
      expect(text.endsWith("\n线程：Fix it 提交：fffffff")).toBe(true);
      expect(text.split("\n")).toHaveLength(2);
    }
    expect(checkoutFailure("busy", { ...where, title: "" }).text.includes("线程：")).toBe(false);
  });

  test("the copy carries no path and no raw diagnostics", () => {
    for (const code of [...Object.keys(REFUSALS), "delivery_unknown", "x"]) {
      const { text } = checkoutFailure(code, where);
      expect(text).not.toMatch(/\/Users\/|\/home\/|stderr|fatal:/);
    }
  });
});
