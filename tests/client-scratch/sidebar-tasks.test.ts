// Pure unit tests for high-volume sidebar task organization (apps/client/src/data/sidebar-tasks.ts):
// local ticket extraction (no external API permissions), workflow states, in-place filtering, project/machine/status
// grouping, multi-machine project consolidation, collapsed status summaries, and per-group folding.
import { describe, expect, test } from "bun:test";
import {
  buildSidebarGroups, DEFAULT_GROUP_LIMIT, DEFAULT_SIDEBAR_FILTER, extractTaskFromPrompt, extractTicketFromBranch,
  extractTicketFromText, groupSummaryBadges, machineFilterChoices, matchesSidebarQuery, matchesStatusFilter,
  multiMachineLine, shortBranchLabel, statusFilterCounts, taskDisplayTitle, threadTaskStatus, threadTicket, ticketEdit,
} from "../../apps/client/src/data/sidebar-tasks";
import type { Machine, ThreadSummary } from "../../apps/client/src/data/types";

const NOW = 1_700_000_000_000;

function makeThread(over: Partial<ThreadSummary> & { id: string }): ThreadSummary {
  const { location, ...rest } = over;
  return {
    title: "默认标题",
    updatedAt: NOW,
    badge: null,
    messageCount: 2,
    waiting: [],
    subtasks: [],
    location: {
      machineId: "mac-studio",
      runtime: "Claude Code",
      project: "bosun",
      path: "/work/bosun",
      model: "Opus",
      branch: "main",
      mode: "需审批",
      ...location,
    },
    ...rest,
  };
}

describe("local ticket extraction (zero external permissions)", () => {
  test("extracts Linear/Jira/GitHub keys from text and pasted issue URLs, ignoring CSS hex colors", () => {
    expect(extractTicketFromText("BOS-412 修复侧边栏筛选")).toBe("BOS-412");
    expect(extractTicketFromText("看下 https://linear.app/team/issue/eng-342/fix-login-timeout")).toBe("ENG-342");
    expect(extractTicketFromText("Jira https://acme.atlassian.net/browse/PAY-77")).toBe("PAY-77");
    expect(extractTicketFromText("Issue https://github.com/bosun-hq/bosun/issues/456", true)).toBe("#456");
    expect(extractTicketFromText("修复 #234，清理残留", true)).toBe("#234");
    expect(extractTicketFromText("背景色改为 #333333 测试", true)).toBeNull();
    expect(extractTicketFromText("修复 #234 退出清理", false)).toBeNull();
  });

  test("ignores common technical acronyms that look like PREFIX-NUMBER", () => {
    expect(extractTicketFromText("使用 UTF-8 和 SHA-256 签名")).toBeNull();
    expect(extractTicketFromText("升级 GPT-5 与 HTTP-2 支持")).toBeNull();
    expect(extractTicketFromText("BIP-39 恢复词和 ISO-8601 时间")).toBeNull();
  });

  test("extracts ticket keys from git branch names while ignoring default, generated, and ordinary version branches", () => {
    expect(extractTicketFromBranch("feat/bos-412-sidebar-filter")).toBe("BOS-412");
    expect(extractTicketFromBranch("fix/ENG-99_auth_refresh")).toBe("ENG-99");
    expect(extractTicketFromBranch("main")).toBeNull();
    expect(extractTicketFromBranch("master")).toBeNull();
    expect(extractTicketFromBranch("bosun/thr_abc123def456")).toBeNull();
    expect(extractTicketFromBranch("feat/node-22-upgrade")).toBeNull();
    expect(extractTicketFromBranch("fix/ios-18-keyboard")).toBeNull();
    expect(extractTicketFromBranch("feat/phase-2-sidebar")).toBeNull();
    expect(extractTicketFromBranch("fix/retry-3-times")).toBeNull();
  });

  test("threadTicket respects explicit override and explicit null clear, else falls back to title then branch", () => {
    const base = makeThread({ id: "t1", title: "BOS-100 标题", location: { machineId: "m", runtime: "Codex", project: "p", path: "/", model: "GPT-5", branch: "feat/eng-200", mode: "需审批" } });
    expect(threadTicket({ ...base, ticket: "CUSTOM-9" })).toBe("CUSTOM-9");
    expect(threadTicket({ ...base, ticket: null })).toBeNull();
    expect(threadTicket(base)).toBe("BOS-100");
    expect(threadTicket({ ...base, title: "普通标题" })).toBe("ENG-200");
  });

  test("taskDisplayTitle strips duplicate leading ticket key while never producing an empty title", () => {
    expect(taskDisplayTitle("BOS-412 修复登录超时", "BOS-412")).toBe("修复登录超时");
    expect(taskDisplayTitle("[BOS-412] 修复登录超时", "BOS-412")).toBe("修复登录超时");
    expect(taskDisplayTitle("BOS-412: 修复登录超时", "BOS-412")).toBe("修复登录超时");
    expect(taskDisplayTitle("BOS-412", "BOS-412")).toBe("BOS-412");
  });

  test("extractTaskFromPrompt cleans pasted Linear URLs and conversational filler", () => {
    expect(extractTaskFromPrompt("https://linear.app/acme/issue/ENG-342/fix-login-timeout")).toEqual({
      ticket: "ENG-342",
      title: "fix login timeout",
    });
    expect(extractTaskFromPrompt("请帮我修复一下 BOS-412 侧边栏找不到任务的问题")).toEqual({
      ticket: "BOS-412",
      title: "侧边栏找不到任务的问题",
    });
  });

  test("ticketEdit trims, clears on blank, and rejects control characters or oversize keys", () => {
    expect(ticketEdit("  BOS-412  ")).toEqual({ ok: true, ticket: "BOS-412" });
    expect(ticketEdit("   ")).toEqual({ ok: true, ticket: null });
    expect(ticketEdit("BOS\n412")).toEqual({ ok: false, reason: "invalid" });
    expect(ticketEdit("A".repeat(65))).toEqual({ ok: false, reason: "too_long" });
  });

  test("shortBranchLabel hides default branches, generated branches and duplicates of ticket badge", () => {
    const t = (branch: string) => makeThread({ id: "b", location: { machineId: "m", runtime: "Codex", project: "p", path: "/", model: "GPT-5", branch, mode: "需审批" } });
    expect(shortBranchLabel(t("main"), null)).toBeUndefined();
    expect(shortBranchLabel(t("bosun/thr_abcdef123456"), null)).toBeUndefined();
    expect(shortBranchLabel(t("BOS-412"), "BOS-412")).toBeUndefined();
    expect(shortBranchLabel(t("feat/bos-412-sidebar"), "BOS-412")).toBe("feat/bos-412-sidebar");
  });
});

describe("workflow status & filtering", () => {
  test("derives waiting > running > review > todo > idle consistently", () => {
    expect(threadTaskStatus(makeThread({ id: "w", waiting: ["approval"], workStatus: "todo" }))).toBe("waiting");
    expect(threadTaskStatus(makeThread({
      id: "w-sub",
      subtasks: [{ id: "st1", title: "提问", machine: "dev-vm", runtime: "Codex", state: "waiting_input" }],
    }))).toBe("waiting");
    expect(threadTaskStatus(makeThread({ id: "r", badge: "running", workStatus: "todo" }))).toBe("running");
    expect(threadTaskStatus(makeThread({ id: "rev1", badge: "new_result" }))).toBe("review");
    expect(threadTaskStatus(makeThread({ id: "rev2", workStatus: "review" }))).toBe("review");
    expect(threadTaskStatus(makeThread({ id: "rev3" }), { retainedReview: true })).toBe("review");
    expect(threadTaskStatus(makeThread({ id: "todo1", workStatus: "todo" }))).toBe("todo");
    expect(threadTaskStatus(makeThread({ id: "todo2", messageCount: 0 }))).toBe("todo");
    expect(threadTaskStatus(makeThread({ id: "idle1" }))).toBe("idle");
    // Imported historical threads stay idle.
    expect(threadTaskStatus(makeThread({ id: "imp", messageCount: 0, imported: null }))).toBe("idle");
  });

  test("statusFilterCounts groups waiting + review under attention (待处理)", () => {
    const list = [
      makeThread({ id: "1", waiting: ["approval"] }),
      makeThread({ id: "2", badge: "new_result" }),
      makeThread({ id: "3", badge: "running" }),
      makeThread({ id: "4", workStatus: "todo" }),
      makeThread({ id: "5" }),
    ];
    expect(statusFilterCounts(list, (t) => threadTaskStatus(t))).toEqual({ all: 5, attention: 2, running: 1, todo: 1 });
    expect(matchesStatusFilter("waiting", "attention")).toBe(true);
    expect(matchesStatusFilter("review", "attention")).toBe(true);
    expect(matchesStatusFilter("running", "attention")).toBe(false);
    expect(matchesStatusFilter("todo", "todo")).toBe(true);
  });

  test("matchesSidebarQuery searches across ticket, title, branch, project, machine and status", () => {
    const t = makeThread({
      id: "t1",
      title: "修复推送唤醒",
      ticket: "BOS-419",
      workStatus: "review",
      location: { machineId: "dev-vm", runtime: "Codex", project: "bosun", path: "/", model: "GPT-5", branch: "fix/push-wake", mode: "需审批" },
    });
    const ctx = { machineLabel: (id: string) => id === "dev-vm" ? "dev-vm" : id, status: "review" as const };
    expect(matchesSidebarQuery(t, "419", ctx)).toBe(true);
    expect(matchesSidebarQuery(t, "bos-419 dev-vm", ctx)).toBe(true);
    expect(matchesSidebarQuery(t, "push-wake 待验收", ctx)).toBe(true);
    expect(matchesSidebarQuery(t, "419 mac-mini", ctx)).toBe(false);
  });
});

describe("grouping, multi-machine project merging, summaries, and folding", () => {
  const machines: Machine[] = [
    { id: "mac-studio", name: "Mac Studio", online: true, lastSeen: "刚刚" },
    { id: "dev-vm", name: "dev-vm", online: true, lastSeen: "刚刚" },
    { id: "mbp", name: "MacBook Pro", online: false, lastSeen: "1 小时前" },
  ];
  const machineLabel = (id: string) => machines.find(m => m.id === id)?.name ?? id;

  test("same project across two machines merges into one group in project mode and shows machine on rows", () => {
    const threads = [
      makeThread({ id: "a", title: "BOS-1", updatedAt: NOW - 10, location: { machineId: "mac-studio", runtime: "Claude Code", project: "bosun", path: "/", model: "Opus", branch: "main", mode: "需审批" } }),
      makeThread({ id: "b", title: "BOS-2", updatedAt: NOW - 5, badge: "running", location: { machineId: "dev-vm", runtime: "Codex", project: "bosun", path: "/", model: "GPT-5", branch: "main", mode: "需审批" } }),
      makeThread({ id: "c", title: "单机任务", updatedAt: NOW - 20, location: { machineId: "mbp", runtime: "Claude Code", project: "billing", path: "/", model: "Opus", branch: "main", mode: "需审批" } }),
    ];
    const groups = buildSidebarGroups({
      threads, machines, machineLabel, statusOf: (t) => threadTaskStatus(t), filter: DEFAULT_SIDEBAR_FILTER,
    });
    expect(groups.map(g => g.name)).toEqual(["bosun", "billing"]);
    expect(groups[0]!.machineId).toBeUndefined();
    expect(groups[0]!.machineIds).toEqual(["dev-vm", "mac-studio"]);
    expect(groups[0]!.showMachineOnRows).toBe(true);
    expect(groups[1]!.machineId).toBe("mbp");
    expect(groups[1]!.showMachineOnRows).toBe(false);
    expect(multiMachineLine(groups[0]!.machineIds, (id) => machines.find(m => m.id === id))).toEqual({
      text: "dev-vm · Mac Studio",
      anyOnline: true,
    });
  });

  test("distinct projectIds sharing a folder name on the same machine stay separate", () => {
    const threads = [
      makeThread({ id: "a", updatedAt: NOW - 10, location: { machineId: "mac-studio", runtime: "Claude Code", project: "api", projectId: "prj_a", path: "/work/a/api", model: "Opus", branch: "main", mode: "需审批" } }),
      makeThread({ id: "b", updatedAt: NOW - 5, location: { machineId: "mac-studio", runtime: "Claude Code", project: "api", projectId: "prj_b", path: "/work/b/api", model: "Opus", branch: "main", mode: "需审批" } }),
    ];
    const groups = buildSidebarGroups({
      threads, machines, machineLabel, statusOf: (t) => threadTaskStatus(t), filter: DEFAULT_SIDEBAR_FILTER,
    });
    expect(groups.length).toBe(2);
    expect(groups.map(g => g.key).sort()).toEqual(["prj_a@mac-studio", "prj_b@mac-studio"]);
  });

  test("machine mode groups by machine (online first) and shows project on rows", () => {
    const threads = [
      makeThread({ id: "off", location: { machineId: "mbp", runtime: "Claude Code", project: "billing", path: "/", model: "Opus", branch: "main", mode: "需审批" } }),
      makeThread({ id: "on", location: { machineId: "dev-vm", runtime: "Codex", project: "bosun", path: "/", model: "GPT-5", branch: "main", mode: "需审批" } }),
    ];
    const groups = buildSidebarGroups({
      threads, machines, machineLabel, statusOf: (t) => threadTaskStatus(t),
      filter: { ...DEFAULT_SIDEBAR_FILTER, groupBy: "machine" },
    });
    expect(groups.map(g => [g.name, g.showProjectOnRows, g.showMachineOnRows])).toEqual([
      ["dev-vm", true, false],
      ["MacBook Pro", true, false],
    ]);
  });

  test("status mode orders waiting -> review -> running -> todo -> other", () => {
    const threads = [
      makeThread({ id: "idle" }),
      makeThread({ id: "todo", workStatus: "todo" }),
      makeThread({ id: "run", badge: "running" }),
      makeThread({ id: "rev", workStatus: "review" }),
      makeThread({ id: "wait", waiting: ["question"] }),
    ];
    const groups = buildSidebarGroups({
      threads, machines, machineLabel, statusOf: (t) => threadTaskStatus(t),
      filter: { ...DEFAULT_SIDEBAR_FILTER, groupBy: "status" },
    });
    expect(groups.map(g => [g.key, g.name])).toEqual([
      ["status:waiting", "等你处理"],
      ["status:review", "待验收"],
      ["status:running", "运行中"],
      ["status:todo", "待做"],
      ["status:idle", "其他"],
    ]);
    expect(groups[0]!.showMachineOnRows).toBe(true);
    expect(groups[0]!.showProjectOnRows).toBe(true);
  });

  test("folds older idle threads past DEFAULT_GROUP_LIMIT while keeping active, pinned and selected threads visible", () => {
    const threads: ThreadSummary[] = [
      ...Array.from({ length: 8 }, (_, i) => makeThread({ id: `old-${i}`, title: `旧任务 ${i}`, updatedAt: NOW - (i + 10) * 1000 })),
      makeThread({ id: "active-run", badge: "running", updatedAt: NOW - 100_000 }),
      makeThread({ id: "pinned-old", pinned: true, updatedAt: NOW - 200_000 }),
    ];
    const groups = buildSidebarGroups({
      threads, machines, machineLabel, statusOf: (t) => threadTaskStatus(t),
      filter: DEFAULT_SIDEBAR_FILTER, selectedId: "old-7",
    });
    expect(groups[0]!.threads.length).toBe(10);
    // Priority: pinned-old, active-run, selected old-7 (3) + 2 newest idle (old-0, old-1) = 5 visible, 5 folded.
    expect(groups[0]!.visibleThreads.length).toBe(DEFAULT_GROUP_LIMIT);
    expect(groups[0]!.hiddenCount).toBe(5);
    expect(groups[0]!.visibleThreads.map(t => t.id)).toContain("active-run");
    expect(groups[0]!.visibleThreads.map(t => t.id)).toContain("pinned-old");
    expect(groups[0]!.visibleThreads.map(t => t.id)).toContain("old-7");

    // Expanding the group reveals all 10.
    const expanded = buildSidebarGroups({
      threads, machines, machineLabel, statusOf: (t) => threadTaskStatus(t),
      filter: DEFAULT_SIDEBAR_FILTER, expandedGroups: new Set([groups[0]!.key]),
    });
    expect(expanded[0]!.visibleThreads.length).toBe(10);
    expect(expanded[0]!.hiddenCount).toBe(0);
  });

  test("keeps a recent failed thread visible in All threads after switching away even when priority items fill DEFAULT_GROUP_LIMIT", () => {
    const threads: ThreadSummary[] = [
      makeThread({ id: "failed-claude", title: "Build36 Claude", updatedAt: NOW, lastRunFailed: true }),
      ...Array.from({ length: DEFAULT_GROUP_LIMIT }, (_, i) =>
        makeThread({ id: `review-${i}`, title: `待验收 ${i}`, workStatus: "review", updatedAt: NOW - (i + 1) * 1000 }),
      ),
      makeThread({ id: "old-idle", title: "旧已完成", updatedAt: NOW - 100_000 }),
    ];
    const groups = buildSidebarGroups({
      threads, machines, machineLabel, statusOf: (t) => threadTaskStatus(t),
      filter: DEFAULT_SIDEBAR_FILTER, selectedId: "review-0",
    });
    expect(groups[0]!.visibleThreads.map(t => t.id)).toContain("failed-claude");
    expect(groups[0]!.visibleThreads.map(t => t.id)).not.toContain("old-idle");
  });

  test("groupSummaryBadges & machineFilterChoices compute accurate counts", () => {
    expect(groupSummaryBadges({ waiting: 2, running: 1, review: 3, todo: 4, total: 12 }).map(b => b.text)).toEqual([
      "2等", "1跑", "3验", "4待",
    ]);
    const threads = [
      makeThread({ id: "1", location: { machineId: "dev-vm", runtime: "Codex", project: "bosun", path: "/", model: "GPT-5", branch: "main", mode: "需审批" } }),
      makeThread({ id: "2", location: { machineId: "dev-vm", runtime: "Codex", project: "bosun", path: "/", model: "GPT-5", branch: "main", mode: "需审批" } }),
      makeThread({ id: "3", location: { machineId: "mbp", runtime: "Claude Code", project: "bosun", path: "/", model: "Opus", branch: "main", mode: "需审批" } }),
    ];
    const choices = machineFilterChoices(machines, threads, machineLabel);
    expect(choices.map(c => [c.id, c.label, c.count])).toEqual([
      [null, "全部机器", 3],
      ["dev-vm", "dev-vm", 2],
      ["mac-studio", "Mac Studio", 0],
      ["mbp", "MacBook Pro", 1],
    ]);
  });
});
