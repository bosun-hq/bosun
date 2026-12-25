// The web app's data source against two real Rust daemons, through a real relay.
// Build one first with `cargo build` in crates/bosund, or name it in BOSUND_RUST_BIN.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testAccountAuth } from "../../apps/api/src/access-fixture.ts";
import { startRelay } from "../../apps/api/src/server.ts";
import { linkedThreads, newTicketId, openTickets, shownContext, type WebLiveSession } from "../../packages/client-core/src/index.ts";
import { startLocalBlobStore } from "../../scripts/local-blob-store.ts";
import { createSignedInWebSession, waitUntil } from "./web-session.ts";

const BOSUND = process.env.BOSUND_RUST_BIN ?? join(import.meta.dir, "../../crates/bosund/target/debug/bosund");
const EMAIL = "projects@example.test";

async function until<T>(label: string, read: () => T | undefined | null | false, ms = 15_000): Promise<T> {
  let value: T | undefined | null | false;
  await waitUntil(() => Boolean((value = read())), ms, label);
  return value as T;
}

function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.toString().trim();
}

describe.skipIf(!existsSync(BOSUND))("projects in the web app with Rust daemons", () => {
  const root = mkdtempSync(join(tmpdir(), "bosun-rust-projects-"));
  const origin = join(root, "origin.git");
  const auth = testAccountAuth("open");
  // The relay names its upload address before it listens, so its port is chosen here.
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = free.port!;
  free.stop(true);
  const webOrigin = "http://localhost:5173";
  const store = startLocalBlobStore({ folder: join(root, "blobs"), relayOrigin: `http://127.0.0.1:${port}`, webOrigin });
  const relay = startRelay({
    hostname: "127.0.0.1", port, dbPath: ":memory:", accountAuth: auth.options, webOrigins: [webOrigin], blobs: store.blobs,
  });
  let session: WebLiveSession;

  /** A computer with its own home, a clone of the repository and a daemon that joined the account. */
  class Computer {
    readonly home: string;
    readonly repo: string;
    readonly env: Record<string, string>;
    id = "";
    private proc: Bun.Subprocess | undefined;

    constructor(readonly name: string) {
      this.home = join(root, name);
      this.repo = join(this.home, "app");
      this.env = {
        HOME: this.home, BOSUN_HOME: join(this.home, ".bosun"), CODEX_HOME: join(this.home, ".codex"),
        XDG_RUNTIME_DIR: join(this.home, "run"), PATH: `${join(this.home, "bin")}:${process.env.PATH}`,
        RUST_LOG: process.env.RUST_LOG ?? "warn",
      };
      for (const dir of ["bin", ".codex", "run"]) mkdirSync(join(this.home, dir), { recursive: true });
      writeFileSync(join(this.home, ".codex/auth.json"), "{}");
      symlinkSync(join(import.meta.dir, "rust-daemon.fixture.ts"), join(this.home, "bin/codex"));
      git(root, "clone", "-q", origin, this.repo);
    }

    async join() {
      const invite = await session.inviteMachine();
      let screen = "";
      const answers: [RegExp, string][] = [[/match the approving device\?/, "y"], [/Join account acc_\w+ through/, "y"]];
      const args = invite.command.replaceAll("'", "").split(" ").slice(1);
      const joining = Bun.spawn([BOSUND, ...args], {
        env: this.env,
        terminal: {
          cols: 120, rows: 60,
          data(term, bytes) {
            screen += new TextDecoder().decode(bytes);
            while (answers[0]?.[0].test(screen)) term.write(`${answers.shift()![1]}\r`);
          },
        },
      });
      const candidate = await (await invite.compare()).confirm(true);
      this.id = (await candidate!.confirm()).device;
      expect(await joining.exited).toBe(0);
      expect(Bun.spawnSync([BOSUND, "project", "add", this.repo], { env: this.env }).exitCode).toBe(0);
    }

    async start() {
      const log = process.env.BOSUND_LOG;
      this.proc = Bun.spawn([BOSUND, "daemon"], { env: this.env, stdout: "ignore", stderr: log ? Bun.file(`${log}.${this.name}`) : "ignore" });
      await until(`${this.name} with a runtime and its repository`, () => {
        void session.refreshMachines().catch(() => {});
        const machine = this.machine();
        return machine?.online && machine.projects.length > 0 && machine.runtimes.some(r => r.id === "codex" && r.login === "logged_in");
      });
    }

    async stop() {
      this.proc?.kill();
      await this.proc?.exited;
      this.proc = undefined;
    }

    machine = () => session.machines().find(m => m.id === this.id);
    project = () => this.machine()!.projects[0]!.id;
  }

  let studio: Computer;
  let server: Computer;

  beforeAll(async () => {
    await relay.ready;
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    const seed = join(root, "seed");
    git(root, "clone", "-q", origin, seed);
    writeFileSync(join(seed, "README.md"), "hello\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "first");
    git(seed, "push", "-q", "origin", "HEAD:main");
    ({ session } = await createSignedInWebSession(relay.port!, EMAIL, auth.sent));
    studio = new Computer("studio");
    server = new Computer("server");
    for (const computer of [studio, server]) await computer.join();
    await Promise.all([studio.start(), server.start()]);
  }, 60_000);

  afterAll(async () => {
    session?.close();
    await Promise.all([studio?.stop(), server?.stop()]);
    await relay.stop();
    await store.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const text = (id: string) =>
    (session.thread(id)?.items ?? []).flatMap(i => (i.kind === "assistant" ? [i.md] : [])).join("\n");
  const base = (on: Computer) => ({ machineId: on.id, runtimeId: "codex", permissionMode: "approval_required" }) as const;
  const inRepo = (on: Computer) => ({ ...base(on), projectId: on.project(), workspaceMode: "worktree" }) as const;
  const worktree = (id: string) => until("the worktree", () => {
    const path = session.thread(id)?.summary.location.path;
    return path && existsSync(path) && path;
  });
  const listed = () => session.threads().map(t => t.id);

  test("talks in a project's main chat", async () => {
    expect(studio.machine()?.supportsProjectChat).toBe(true);
    const chat = await session.createThread({ ...base(studio), workspaceMode: "scratch", role: "project", title: "接口性能", text: "" });
    await session.sendMessage(chat, "第一步做什么", []);
    await until("a reply in the main chat", () => text(chat).includes("第一步做什么"));
    expect(session.thread(chat)?.summary).toMatchObject({ role: "project", title: "接口性能" });
  }, 40_000);

  test("shares a project's goal, rules and decisions with its Threads on both computers", async () => {
    expect([studio, server].map(c => c.machine()?.supportsProjectContext)).toEqual([true, true]);
    const chat = await session.createThread({ ...base(studio), workspaceMode: "scratch", role: "project", title: "结账", text: "" });
    const context = { rev: 0, goal: "结账页两秒内打开", rules: "不改数据库", decisions: [{ id: "dec_1", text: "用乐观锁", ts: Date.now() }] };
    await session.setProjectContext(chat, context);
    await until("the saved context", () => session.thread(chat)?.summary.projectContext?.rev === 1);
    await expect(session.setProjectContext(chat, { ...context, goal: "过期的修改" })).rejects.toThrow();
    const threads: string[] = [];
    for (const on of [studio, server]) {
      const thread = await session.createThread({ ...inRepo(on), home: chat, title: "加锁", text: "开始做" });
      threads.push(thread);
      await until("a reply", () => text(thread).includes("开始做"));
      const prompt = readFileSync(join(on.home, ".codex/fake-codex.log"), "utf8").split("\n").find(line => line.includes("开始做"));
      for (const shared of [context.goal, context.rules, "用乐观锁"]) expect(prompt).toContain(shared);
      expect(session.thread(thread)?.summary).toMatchObject({ homeThreadId: chat, title: "加锁" });
    }
    expect(session.thread(chat)?.summary.projectContext?.goal).toBe(context.goal);

    const prompts = (on: Computer, ask: string) =>
      readFileSync(join(on.home, ".codex/fake-codex.log"), "utf8").split("\n").filter(line => line.includes(ask));
    const askBoth = async (ask: string) => {
      for (const [i, on] of [studio, server].entries()) {
        await session.sendMessage(threads[i]!, ask, []);
        await until("a reply", () => text(threads[i]!).includes(ask));
        await until("an idle thread", () => session.thread(threads[i]!)?.summary.running === false);
        expect(prompts(on, ask).some(line => line.includes(rules))).toBe(true);
      }
    };
    let rules = "先写测试";
    await session.setProjectContext(chat, { ...context, rev: 1, rules });
    await askBoth("按新规则做");

    // Threads follow the main chat to another computer.
    const { machineId, runtimeId, permissionMode } = base(server);
    const { threadId: moved } = await session.moveThread(chat, { machineId, runtimeId, permissionMode });
    await until("the context there", () => session.thread(moved)?.summary.projectContext);
    rules = "接口不变";
    await session.setProjectContext(moved, { ...session.thread(moved)!.summary.projectContext!, rules });
    await askBoth("搬家以后");
  }, 90_000);

  test("changes a project's context while the computer of its main chat is off", async () => {
    const chat = await session.createThread({ ...base(studio), workspaceMode: "scratch", role: "project", title: "离线", text: "" });
    await session.setProjectContext(chat, { rev: 0, goal: "旧目标", rules: "", decisions: [] });
    await until("the saved context", () => session.thread(chat)?.summary.projectContext?.rev === 1);
    const thread = await session.createThread({ ...inRepo(server), home: chat, title: "离线继续", text: "离线前" });
    await until("a reply", () => text(thread).includes("离线前"));
    await studio.stop();
    await until("the computer to be offline", () => studio.machine()?.online === false);

    const shown = () => shownContext(session.threads().find(t => t.id === chat)!);
    const before = shown().context;
    await session.editProjectContext(chat, before, { ...before, goal: "离线写的目标", decisions: [{ id: "dec_off", text: "离线写的决定", ts: Date.now() }] });
    expect(shown()).toMatchObject({ waiting: 1, context: { goal: "离线写的目标" } });
    await session.sendMessage(thread, "离线时问", []);
    await until("a reply", () => text(thread).includes("离线时问"));
    const prompt = readFileSync(join(server.home, ".codex/fake-codex.log"), "utf8").split("\n").find(line => line.includes("离线时问"));
    for (const shared of ["离线写的目标", "离线写的决定"]) expect(prompt).toContain(shared);

    await studio.start();
    await until("the edit to be saved", () => shown().waiting === 0, 30_000);
    expect(session.thread(chat)?.summary.projectContext).toMatchObject({ rev: 2, goal: "离线写的目标", decisions: [{ id: "dec_off" }] });
    await until("the list to be taken back", () => !session.thread(chat)?.summary.contextEdits);
  }, 90_000);

  test("keeps tickets for later, and gives each Thread its brief on whichever computer it runs", async () => {
    expect([studio, server].map(c => [c.machine()?.supportsThreadBrief, c.machine()?.supportsProjectTickets])).toEqual([[true, true], [true, true]]);
    const prompt = (on: Computer, ask: string) =>
      readFileSync(join(on.home, ".codex/fake-codex.log"), "utf8").split("\n").findLast(line => line.includes(ask));
    const chat = await session.createThread({ ...base(studio), workspaceMode: "scratch", role: "project", title: "导出", text: "" });
    const tickets = (id: string) => openTickets(session.threads().find(t => t.id === id), session.threads()).map(t => t.title).sort();

    // Written on this device, stored by the main chat's computer.
    const [later, dropped, kept] = [newTicketId(), newTicketId(), newTicketId()];
    await session.saveTicket(chat, { id: later, rev: 0, title: "导出表格", text: "财务每月要用" });
    await session.saveTicket(chat, { id: dropped, rev: 0, title: "不做了", text: "" });
    await session.saveTicket(chat, { id: kept, rev: 0, title: "导出图片", text: "" });
    await session.saveTicket(chat, { id: later, rev: 1, title: "导出 CSV", text: "财务每月要用 CSV" });
    await expect(session.saveTicket(chat, { id: later, rev: 1, title: "过期的修改", text: "" })).rejects.toMatchObject({ code: "conflict" });
    await session.deleteTicket(chat, dropped);
    expect(tickets(chat)).toEqual(["导出 CSV", "导出图片"]);

    // Started on the other computer.
    const thread = await session.createThread({
      ...inRepo(server), home: chat, ticket: later, title: "导出 CSV", brief: { text: "财务每月要用 CSV", by: "user" }, text: "开始导出",
    });
    expect(tickets(chat)).toEqual(["导出图片"]);
    await until("a reply", () => text(thread).includes("开始导出"));
    expect(prompt(server, "开始导出")).toContain("财务每月要用 CSV");
    await until("the stored brief", () => session.thread(thread)?.summary.brief?.rev === 1);
    expect(session.thread(thread)?.summary).toMatchObject({ ticketId: later, brief: { by: "user", text: "财务每月要用 CSV" } });
    await until("the closed ticket", () => session.thread(chat)?.summary.tickets?.find(t => t.id === later)?.closed);

    // A new version reaches the agent before its next turn, and only once.
    await until("an idle thread", () => session.thread(thread)?.summary.running === false);
    await session.setThreadBrief(thread, { rev: 1, text: "改成导出 Excel" });
    await expect(session.setThreadBrief(thread, { rev: 1, text: "过期的修改" })).rejects.toMatchObject({ code: "conflict" });
    for (const [ask, told] of [["第二轮", true], ["第三轮", false]] as const) {
      await session.sendMessage(thread, ask, []);
      await until("a reply", () => text(thread).includes(ask));
      await until("an idle thread", () => session.thread(thread)?.summary.running === false);
      expect(prompt(server, ask)!.includes("改成导出 Excel")).toBe(told);
    }
    await until("the version before", () => session.thread(thread)?.summary.briefBefore);
    expect(session.thread(thread)?.summary.briefBefore?.text).toBe("财务每月要用 CSV");

    // Both go along to another computer.
    const { machineId, projectId, runtimeId, permissionMode } = inRepo(studio);
    const moved = await session.moveThread(thread, { machineId, projectId, runtimeId, permissionMode });
    await until("the brief there", () => session.thread(moved.threadId)?.summary.brief?.rev === 1);
    await session.sendMessage(moved.threadId, "搬家后继续导出", []);
    await until("a reply there", () => text(moved.threadId).includes("搬家后继续导出"));
    expect(prompt(studio, "搬家后继续导出")).toContain("改成导出 Excel");

    const { threadId: newChat } = await session.moveThread(chat, { ...base(server) });
    await until("the tickets there", () => session.thread(newChat)?.summary.tickets?.some(t => t.rev === 1));
    expect(tickets(newChat)).toEqual(["导出图片"]);
    await session.saveTicket(newChat, { id: kept, rev: 1, title: "导出 PNG", text: "" });
    expect(tickets(newChat)).toEqual(["导出 PNG"]);
  }, 90_000);

  test("links Threads on two computers, tells their agents, and follows a move", async () => {
    expect([studio, server].map(c => c.machine()?.supportsThreadLinks)).toEqual([true, true]);
    const chat = await session.createThread({ ...base(studio), workspaceMode: "scratch", role: "project", title: "搜索", text: "" });
    const open = async (on: Computer, title: string, links: string[] = []) => {
      const id = await session.createThread({ ...inRepo(on), home: chat, title, text: `${title}开始`, links });
      await until("a reply", () => text(id).includes(`${title}开始`));
      await until("an idle thread", () => session.thread(id)?.summary.running === false);
      return id;
    };
    const links = (id: string) => linkedThreads(session.threads(), id).map(t => t.id);
    const prompts = (on: Computer, ask: string) =>
      readFileSync(join(on.home, ".codex/fake-codex.log"), "utf8").split("\n").filter(line => line.includes(ask)).join("\n");
    const prompt = async (on: Computer, id: string, ask: string) => {
      await session.sendMessage(id, ask, []);
      await until("a reply", () => text(id).includes(ask));
      await until("an idle thread", () => session.thread(id)?.summary.running === false);
      return prompts(on, ask);
    };
    const index = await open(studio, "建索引");
    const ranking = await open(server, "调排序");
    await session.linkThread(index, ranking, true);
    expect([links(index), links(ranking)]).toEqual([[ranking], [index]]);
    await until("both halves", () => [index, ranking].every(id => session.thread(id)?.summary.links?.length));
    expect(await prompt(studio, index, "看看关联")).toContain("调排序");
    expect(await prompt(server, ranking, "看看另一边")).toContain("建索引");
    const third = await open(studio, "写文档", [ranking]);
    // Its first turn already had it, and the next one does not repeat it.
    expect(prompts(studio, "写文档开始")).toContain("调排序");
    expect(await prompt(studio, third, "从头就关联")).not.toContain("调排序");

    const { machineId, projectId, runtimeId, permissionMode } = inRepo(server);
    const { threadId: moved } = await session.moveThread(index, { machineId, projectId, runtimeId, permissionMode });
    await until("the link of the Thread that moved", () => links(ranking).includes(moved) && links(moved).includes(ranking));
    expect(await prompt(server, moved, "搬家后还在")).toContain("调排序");
    await session.linkThread(ranking, moved, false);
    await until("the link to go", () => !links(moved).includes(ranking));
    expect(links(ranking)).toEqual([third]);
  }, 120_000);

  test("approves a command", async () => {
    const thread = await session.createThread({ ...base(studio), workspaceMode: "scratch", text: "需要审批" });
    const request = await until("the approval", () => session.attentionItems().find(a => a.threadId === thread));
    await session.approve(thread, request.itemId, "approve_once");
    await until("the command's result", () => text(thread).includes("命令已运行"));
    expect(session.attentionItems().filter(a => a.threadId === thread)).toEqual([]);
  }, 40_000);

  test("clones over an SSH alias as the same project that other computers know", async () => {
    // Stands in for `ssh` with `Host github-work` in its config: it names the real host, and serves the repository.
    const ssh = join(server.home, "bin/ssh");
    writeFileSync(ssh, `#!/bin/sh
case " $* " in
  *" -G "*) case "$*" in *github-work) echo "hostname github.com";; *) echo "hostname none.invalid";; esac;;
  *) exec git-upload-pack '${origin}';;
esac
`);
    chmodSync(ssh, 0o755);
    const { folder } = await session.browseFolders(server.id);
    const id = await session.cloneProject(server.id, { folder, remote: "git@github-work:team/app.git", name: "aliased" });
    const project = await until("the clone", () => server.machine()?.projects.find(p => p.id === id));
    expect(project.remote).toBe("github.com/team/app");
    const path = join(server.home, "aliased");
    expect(git(path, "remote", "get-url", "origin")).toBe("git@github-work:team/app.git");

    // The same for a repository that is already there.
    const other = join(server.home, "other");
    git(root, "clone", "-q", origin, other);
    git(other, "remote", "set-url", "origin", "git@github-work:team/other.git");
    const added = Bun.spawnSync([BOSUND, "project", "add", other], { env: server.env });
    expect(added.exitCode).toBe(0);
    expect(readFileSync(join(server.home, ".bosun/projects.json"), "utf8")).toContain('"github.com/team/other"');
    for (const at of [path, other]) expect(Bun.spawnSync([BOSUND, "project", "remove", at], { env: server.env }).exitCode).toBe(0);
  }, 60_000);

  test("lists, reads and stops the web servers of a Thread once the machine allows it", async () => {
    expect(studio.machine()!.developmentPorts).toEqual({ enabled: false });
    const id = await session.createThread({ ...inRepo(studio), text: "启动网页" });
    await until("the reply", () => text(id).includes("启动网页"));
    await expect(session.developmentServers(id)).rejects.toThrow();

    await session.setDevelopmentPorts(studio.id, true);
    await until("the setting", () => studio.machine()?.developmentPorts?.enabled);
    let servers = await session.developmentServers(id);
    for (const end = Date.now() + 15_000; servers.length === 0 && Date.now() < end; await Bun.sleep(300)) servers = await session.developmentServers(id);
    expect(servers).toEqual([{ port: expect.any(Number), process: { name: expect.stringContaining("bun"), pid: expect.any(Number) } }]);
    expect(await session.readDevelopmentServer(id, servers[0]!)).toEqual({ path: "/zh", status: 200, html: true, text: "<title>x</title><h1>开发中的网页</h1>" });
    if (process.platform === "linux") {
      await session.stopDevelopmentServer(id, servers[0]!);
      await until("the server to end", () => !existsSync(`/proc/${servers[0]!.process!.pid}`));
    }

    await session.setDevelopmentPorts(studio.id, false);
    await until("the setting", () => studio.machine()?.developmentPorts?.enabled === false);
    await expect(session.developmentServers(id)).rejects.toThrow();
  }, 60_000);

  test("changes what a computer allows other computers, and forgets a rule", async () => {
    const policy = () => server.machine()!.taskPolicy!;
    expect(server.machine()!.supportsTaskPolicyReset).toBe(true);
    const before = policy().default.decision;
    const peer = (decision: "accept" | "default") => session.setTaskPolicy(server.id, { peer: { source: studio.id, decision } });
    await peer("accept");
    await until("the rule", () => policy().peers.some(p => p.source === studio.id && p.decision === "accept"));
    await session.setTaskPolicy(server.id, { cap: "read_only" });
    await until("the cap", () => policy().cap === "read_only");
    await session.setTaskPolicy(server.id, { default: { projects: [server.project()] } });
    await until("the projects", () => Array.isArray(policy().default.projects));
    await peer("default");
    await until("the rule to go", () => policy().peers.length === 0);
    expect(policy().default.decision).toBe(before);
  }, 60_000);

  test("moves a Thread with its unfinished work to another computer", async () => {
    const old = await session.createThread({ ...inRepo(studio), text: "先看看代码" });
    await until("the first reply", () => text(old).includes("先看看代码"));
    const from = await worktree(old);
    writeFileSync(join(from, "done.txt"), "committed\n");
    git(from, "add", ".");
    git(from, "commit", "-qm", "not pushed");
    writeFileSync(join(from, "README.md"), "half done\n");
    writeFileSync(join(from, ".env"), "TOKEN=1\n");

    const { machineId, projectId, runtimeId, permissionMode } = inRepo(server);
    const moved = await session.moveThread(old, { machineId, projectId, runtimeId, permissionMode });
    expect(moved).toMatchObject({ skipped: [".env"], offline: false });
    await until("one Thread in the list", () => listed().includes(moved.threadId) && !listed().includes(old));
    const to = await worktree(moved.threadId);
    expect(to.startsWith(server.home)).toBe(true);
    expect(git(to, "log", "-1", "--format=%s")).toBe("not pushed");
    expect(readFileSync(join(to, "README.md"), "utf8")).toBe("half done\n");
    expect(existsSync(join(to, ".env"))).toBe(false);

    await session.sendMessage(old, "接着做", []);
    await until("a reply on the new computer", () => text(moved.threadId).includes("接着做"));
    expect(text(old)).not.toContain("接着做");
  }, 60_000);

  test("goes on elsewhere while its computer is off, and the old one stays closed", async () => {
    const old = await session.createThread({ ...inRepo(studio), text: "开始" });
    await until("the first reply", () => text(old).includes("开始"));
    await studio.stop();
    await until("the computer to be offline", () => studio.machine()?.online === false);
    await expect(session.setTaskPolicy(studio.id, { cap: "read_only" })).rejects.toThrow("不在线");
    await expect(session.setDevelopmentPorts(studio.id, true)).rejects.toThrow("不在线");
    const { machineId, projectId, runtimeId, permissionMode } = inRepo(server);
    const moved = await session.moveThread(old, { machineId, projectId, runtimeId, permissionMode });
    expect(moved.offline).toBe(true);
    await session.sendMessage(moved.threadId, "离线时继续", []);
    await until("a reply on the new computer", () => text(moved.threadId).includes("离线时继续"));

    await studio.start();
    await until("the old one to close", () => session.thread(old)?.summary.move?.state === "moved");
    expect(session.thread(old)?.summary.move?.to).toBe(moved.threadId);
    expect(listed()).not.toContain(old);
  }, 60_000);

  test("shows the token history of each computer until its owner refuses it", async () => {
    // Two turns as Codex 0.177.4 writes them: each request is in the file twice.
    const now = Date.now();
    for (const on of [studio, server]) {
      const dir = join(on.home, ".codex/sessions", new Date(now).toISOString().slice(0, 10).replaceAll("-", "/"));
      mkdirSync(dir, { recursive: true });
      const id = `01a2ab68-7623-7df3-9ae5-${on.name === "studio" ? "a" : "b"}5766a38659c`;
      const count = (n: number) => ({
        input_tokens: 1000 * n, cached_input_tokens: 600 * n, cache_write_input_tokens: 0, output_tokens: 50 * n, reasoning_output_tokens: 10 * n, total_tokens: 1050 * n,
      });
      const lines = [
        { type: "session_meta", payload: { account_scoped: true, session_id: id, id, cwd: on.repo, originator: "codex_exec", cli_version: "0.177.4", source: "exec", model_provider: "openai" } },
        ...[1, 2].flatMap(n => [
          { type: "turn_context", payload: { turn_id: `turn-${n}`, cwd: on.repo, model: "gpt-6-astra", summary: "none" } },
          { type: "token_usage_record", payload: { thread_id: id, turn_id: `turn-${n}`, session_id: id, response_id: `resp_${n}`, model: "gpt-6-astra", usage: count(1), turn_token_usage: count(1), thread_token_usage: count(n) } },
          { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: count(n), last_token_usage: count(1), last_usage_includes_reasoning: true, model_context_window: 258400 }, rate_limits: null } },
        ]),
      ];
      writeFileSync(join(dir, `rollout-2026-12-25T04-14-39-${id}.jsonl`),
        lines.map((line, i) => JSON.stringify({ timestamp: new Date(now - 60_000 + i * 1000).toISOString(), ordinal: i, ...line })).join("\n") + "\n");
    }
    const usage = (machineId: string | null = null, range: "24h" | "7d" = "7d") => session.usage({ range, machineId, runtime: "Codex" });

    // These agents have no quota to tell, which says nothing about their history.
    await session.refreshUsage().catch(() => {});
    await until("the history of the studio", () => usage(studio.id).totalTokens > 0, 30_000);
    expect(usage(studio.id)).toMatchObject({
      totalTokens: 2100,
      tokenSplit: { cacheRead: 1200, uncachedInput: 800, output: 100 },
      models: [{ model: "gpt-6-astra", runtime: "Codex", tokens: 2100, shareTokens: 1 }],
      capabilities: { historyAvailable: true, costAvailable: true },
    });
    expect(usage(studio.id).totalCostUsd).toBeGreaterThan(0);
    expect(usage(studio.id).models[0]!.costUsd).toBeCloseTo(usage(studio.id).totalCostUsd, 5);
    // At the list price of gpt-6-astra, and no cache was written.
    const costs = usage(studio.id).tokenCosts!;
    expect(costs.cacheWrite).toBeNull();
    for (const [part, usd] of [[costs.uncachedInput, 0.008], [costs.cacheRead, 0.0012], [costs.output, 0.005], [costs.other, 0]] as const) {
      expect(part).toBeCloseTo(usd, 5);
    }
    expect(usage(studio.id, "24h").totalTokens).toBe(2100);
    await until("the history of both", () => usage().totalTokens === 4200, 30_000);
    expect(usage().consent).toBeUndefined();

    await session.allowUsage(studio.id, ["codex"], false);
    await until("the history without the studio", () => usage().totalTokens === 2100, 30_000);
    expect(usage(studio.id).totalTokens).toBe(0);
    await session.allowUsage(studio.id, ["codex"], true);
    await until("the history of both again", () => usage().totalTokens === 4200, 30_000);
  }, 120_000);

  test("counts each turn of every agent soon after it ends, exactly as its log says", async () => {
    const script = (name: string, file: string, ...args: string[]) =>
      writeFileSync(join(server.home, "bin", name), `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, file)} ${args.join(" ")} "$@"\n`, { mode: 0o755 });
    script("claude", "rust-daemon/scripted-claude.ts", server.home);
    script("agy", "scripted-agy.fixture.ts");
    await session.refreshRuntimes(server.id);
    await until("three agents", () => server.machine()?.runtimes.filter(r => r.login === "logged_in").length === 3);
    await session.allowUsage(server.id, ["codex", "claude", "agy"]);
    await until("the first report", () => server.machine()?.usage?.history && server.machine()?.usageImport === "complete", 30_000);
    // The page after a reload reads the same inventory.
    const usage = (runtime: "Codex" | "Claude Code" | "Antigravity") => session.usage({ range: "24h", machineId: server.id, runtime });

    for (const { runtimeId, runtime, turn, model } of [
      { runtimeId: "codex", runtime: "Codex", turn: { cacheRead: 600, cacheWrite: 0, uncachedInput: 400, output: 50 }, model: "gpt-6.2-sol" },
      { runtimeId: "claude", runtime: "Claude Code", turn: { cacheRead: 300, cacheWrite: 200, uncachedInput: 100, output: 40 }, model: "claude-opus-5-5" },
      { runtimeId: "agy", runtime: "Antigravity", turn: { cacheRead: 200, cacheWrite: 0, uncachedInput: 300, output: 30 }, model: "gemini-4-neon" },
    ] as const) {
      const before = usage(runtime);
      const total = turn.cacheRead + turn.cacheWrite + turn.uncachedInput + turn.output;
      const thread = await session.createThread({ ...base(server), runtimeId, workspaceMode: "scratch", title: runtime, text: "记用量 1" });
      for (const n of [1, 2]) {
        if (n > 1) await session.sendMessage(thread, `记用量 ${n}`, []);
        await until(`a reply of ${runtime}`, () => text(thread).includes(`记用量 ${n}`));
        await until(`turn ${n} of ${runtime} in the usage`, () => usage(runtime).totalTokens === before.totalTokens + n * total, 10_000);
      }
      const { tokenSplit, models, totalCostUsd } = usage(runtime);
      for (const [kind, tokens] of Object.entries(turn))
        expect([kind, tokenSplit[kind as keyof typeof turn] - before.tokenSplit[kind as keyof typeof turn]]).toEqual([kind, 2 * tokens]);
      expect(models.find(row => row.model === model)).toMatchObject({ runtime, tokens: 2 * total });
      expect(totalCostUsd).toBeGreaterThan(before.totalCostUsd);
    }

    // A new daemon counts nothing twice.
    const all = () => session.usage({ range: "7d", machineId: server.id, runtime: null });
    const [totalTokens, at] = [all().totalTokens, server.machine()!.usage!.history!.at];
    await server.stop();
    await server.start();
    await until("the report of the new daemon", () => server.machine()!.usage!.history!.at > at, 30_000);
    expect(all().totalTokens).toBe(totalTokens);
  }, 120_000);
});
