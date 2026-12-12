// Test app for SidebarTasks.test.tsx: simulates a high-volume multi-machine day (20+ tasks across projects & machines,
// with tickets, branches, waiting / running / review / todo / idle states, metadata edit ports, and todo creation).
import { mount, signal, Text, View } from "nsh";
import type { WorkStatus } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import type { Project, ProjectSource } from "../src/data/projects";
import type { DataEvent, Machine, ThreadIndexEntry, ThreadMetadata, ThreadSummary } from "../src/data/types";
import type { NewThread } from "../src/commands/types";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";
import { statusInventory } from "./fixtures/fakeStatus";

const NOW = Date.now();
const MIN = 60_000;

const MACHINES: Machine[] = [
  { id: "mac-studio", name: "Mac Studio", os: "macOS", online: true, lastSeen: "刚刚" },
  { id: "dev-vm", name: "dev-vm", os: "Linux", online: true, lastSeen: "刚刚" },
  { id: "mbp", name: "MacBook Pro", os: "macOS", online: false, lastSeen: "1 小时前" },
];

const PROJECTS: Project[] = [
  { id: "prj_bosun_mac", machineId: "mac-studio", name: "bosun", remote: null, branch: "main", runtimes: ["Claude Code", "Codex"], lastUsedAt: NOW },
  { id: "prj_bosun_vm", machineId: "dev-vm", name: "bosun", remote: null, branch: "main", runtimes: ["Claude Code", "Codex"], lastUsedAt: NOW - MIN },
  { id: "prj_billing", machineId: "mbp", name: "billing-api", remote: null, branch: "main", runtimes: ["Claude Code"], lastUsedAt: NOW - 2 * MIN },
];

function seed(id: string, title: string, over: Partial<ThreadSummary> & { machineId?: string; project?: string; branch?: string } = {}): ThreadIndexEntry {
  const { machineId = "mac-studio", project = "bosun", branch = "main", ...rest } = over;
  return {
    id,
    seq: 1,
    title,
    updatedAt: NOW - 5 * MIN,
    badge: null,
    messageCount: 2,
    waiting: [],
    subtasks: [],
    location: { machineId, runtime: "Claude Code", project, path: `/work/${project}`, model: "Opus", branch, mode: "需审批" },
    ...rest,
  };
}

class TaskSource extends FakeDataSource {
  private observers = new Set<(event: DataEvent) => void>();
  private rows: ThreadIndexEntry[] = [
    seed("t-wait", "BOS-412 侧栏筛选与分组", { machineId: "dev-vm", branch: "feat/bos-412-sidebar", badge: "waiting_approval", waiting: ["approval"], updatedAt: NOW - MIN }),
    seed("t-run", "BOS-419 登录推送唤醒", { machineId: "mac-studio", branch: "feat/bos-419-push", badge: "running", updatedAt: NOW - 2 * MIN }),
    seed("t-rev", "修复 worktree 自动清理", { machineId: "dev-vm", branch: "fix/bos-421-worktree", badge: "new_result", badgeText: "1 条新结果", updatedAt: NOW - 3 * MIN }),
    seed("t-todo", "补齐移动端状态筛选", { machineId: "mac-studio", ticket: "BOS-425", workStatus: "todo", messageCount: 0, updatedAt: NOW - 4 * MIN }),
    seed("t-old-1", "旧任务 1", { machineId: "mac-studio", updatedAt: NOW - 20 * MIN }),
    seed("t-old-2", "旧任务 2", { machineId: "mac-studio", updatedAt: NOW - 21 * MIN }),
    seed("t-old-3", "旧任务 3", { machineId: "dev-vm", updatedAt: NOW - 22 * MIN }),
    seed("t-old-4", "旧任务 4", { machineId: "dev-vm", updatedAt: NOW - 23 * MIN }),
    seed("t-billing", "ENG-88 账单对账任务", { machineId: "mbp", project: "billing-api", workStatus: "review", updatedAt: NOW - 30 * MIN }),
  ];
  private meta = new Map<string, ThreadMetadata>();
  private created = 0;

  override connection() { return "connected" as const; }
  override async machines(): Promise<Machine[]> { return MACHINES.map(m => ({ ...m, runtimes: statusInventory.filter(r => r.id === "claude" || r.id === "codex") })); }
  override async threads(): Promise<ThreadIndexEntry[]> { return this.rows.map(r => ({ ...r })); }
  override async thread(id: string) {
    const found = this.rows.find(r => r.id === id) ?? this.rows[0]!;
    if (found.badge === "new_result") {
      found.badge = null;
      found.badgeText = undefined;
      found.seq += 1;
      for (const o of this.observers) o({ type: "thread", summary: { ...found }, seq: found.seq });
    }
    return { summary: { ...found }, run: null, seq: found.seq, details: { scripts: [], servers: [], previousAgents: 0, pullRequests: [] }, queued: [] };
  }
  override subscribe(listener: (event: DataEvent) => void) {
    this.observers.add(listener);
    return () => { this.observers.delete(listener); };
  }
  emitMeta(threadId: string, patch: ThreadMetadata) {
    const next = { ...this.meta.get(threadId), ...patch };
    this.meta.set(threadId, next);
    for (const o of this.observers) o({ type: "thread-meta", threadId, metadata: next });
  }
  addCreated(input: NewThread): string {
    this.created += 1;
    const id = `t-created-${this.created}`;
    const project = PROJECTS.find(p => p.id === input.projectId);
    const entry = seed(id, "新线程", {
      machineId: input.machineId,
      project: project?.name ?? "无项目",
      messageCount: 0,
      updatedAt: Date.now(),
    });
    this.rows = [entry, ...this.rows];
    for (const o of this.observers) o({ type: "thread", summary: { ...entry }, seq: entry.seq });
    return id;
  }
}

mount(() => {
  const calls = signal<string[]>([]);
  const record = (line: string) => calls.set([...calls(), line]);
  const fake = new TaskSource({ connectDelayMs: 0 });
  const source = Object.assign(fake, {
    async setThreadArchived(thread: string, archived: boolean) {
      record(`archive ${thread} ${archived}`);
      fake.emitMeta(thread, { archived });
    },
    async setThreadPinned(thread: string, pinned: boolean) {
      record(`pin ${thread} ${pinned}`);
      fake.emitMeta(thread, { pinned });
    },
    async setThreadTitle(thread: string, title: string) {
      record(`title ${thread} ${title}`);
      fake.emitMeta(thread, { title });
    },
    async setThreadTicket(thread: string, ticket: string | null) {
      record(`ticket ${thread} ${ticket ?? "null"}`);
      fake.emitMeta(thread, { ticket });
    },
    async setThreadWorkStatus(thread: string, status: WorkStatus | null) {
      record(`status ${thread} ${status ?? "null"}`);
      fake.emitMeta(thread, { workStatus: status });
    },
    commandActions: {
      createThread: async (input: NewThread) => {
        const id = fake.addCreated(input);
        record(`create ${id} ${input.machineId}`);
        return id;
      },
      startProjectThread: async (input: NewThread) => {
        const id = fake.addCreated(input);
        record(`start ${id}`);
        return { thread: id, message: "accepted" as const };
      },
      promoteQueued: async () => {},
      retryQueued: async () => {},
      answer: async () => {},
      provideSecret: async () => {},
      declineSecret: async () => {},
      deleteSecret: async () => {},
    },
  });
  const store = createStore(source);
  void store.load();
  const projectSource: ProjectSource = { projects: async () => PROJECTS };
  return (
    <View class="flex-1">
      <AppShell store={store} projectSource={projectSource} />
      <Text testID="task-calls" class="h-0 text-[1px] opacity-0">{calls().join("|")}</Text>
    </View>
  );
});
