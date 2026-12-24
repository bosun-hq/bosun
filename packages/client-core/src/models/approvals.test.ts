import { describe, expect, it } from "bun:test";
import { DesktopBridgeDataSource, type ApprovalItem } from "../index.ts";
import { approvalGrants, isCompleteCommandApproval } from "./diff-parser.ts";

describe("isCompleteCommandApproval", () => {
  it("accepts a command in every recorded form", () => {
    expect(isCompleteCommandApproval({ type: "command", command: "ls" })).toBe(true);
    expect(isCompleteCommandApproval({ type: "command", command: { shell: "ls | wc" } })).toBe(true);
    expect(isCompleteCommandApproval({ type: "command", action: { command: ["ls"], env: null, network: null } })).toBe(true);
  });

  it("rejects everything whose text leaves something out", () => {
    for (const data of [
      { command: "ls" },
      { type: "future_kind", command: "ls" },
      { type: "command", title: "Run something" },
      { type: "command", command: ["ls", { hidden: true }] },
      { type: "command", command: "curl a.test", hosts: ["a.test"] },
      { type: "command", command: "ls", action: { env: { TOKEN: "x" } } },
      { type: "command", command: "ls", action: { additionalPermissions: { fileSystem: ["/"] } } },
      { type: "command", command: "ls", action: { network: { host: "a.test" } } },
    ]) {
      expect(isCompleteCommandApproval(data)).toBe(false);
    }
  });
});

describe("approvalGrants", () => {
  it("names everything that approving gives besides the command", () => {
    expect(approvalGrants({ permissions: { network: { enabled: true }, fileSystem: { read: ["/etc"], write: ["/srv", "/tmp"] } } })).toEqual([
      "访问网络", "读取 /etc", "写入 /srv", "写入 /tmp",
    ]);
    expect(approvalGrants({ grantRoot: "/srv", env: { TOKEN: "x" } })).toEqual(["写入 /srv", "环境变量 TOKEN"]);
    expect(approvalGrants({ command: ["ls"], env: {}, additionalPermissions: { network: null, fileSystem: null } })).toEqual([]);
  });

  it("shows a form it does not know as it is", () => {
    const fileSystem = { entries: [{ path: "/srv", access: "write" }] };
    const lines = approvalGrants({ additionalPermissions: { network: { enabled: true, ports: [22] }, fileSystem, macos: { x: 1 } } });
    expect(lines).toEqual(['网络：{"enabled":true,"ports":[22]}', '文件权限：entries [{"path":"/srv","access":"write"}]', 'macos：{"x":1}']);
  });
});

describe("approvals from the desktop engine", () => {
  const approval = (raw: Record<string, unknown>): ApprovalItem => {
    const thread = {
      id: "thr_1",
      title: "t",
      machineId: "dev_1",
      machineName: "Mac",
      projectId: "prj_1",
      projectName: "bosun",
      runtime: "codex",
      model: "",
      permissionMode: "auto_edit",
      workspaceMode: "main",
      branch: "main",
      badge: "done",
      unreadCount: 0,
      pendingAttentionCount: 0,
      pinned: false,
      archived: false,
      preview: "",
      updatedAtMs: 1,
    };
    const bridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:1", token: "tok", client: "bosun-desktop" },
      {
        state: { connectionState: { kind: "connected" }, authState: { kind: "signed_in" }, machines: [], projects: [], threads: [thread], attention: [], subtasks: [], usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] } },
        threadDetails: {
          thr_1: {
            summary: thread,
            timeline: [{ kind: "approval_request", id: "i", request_id: "r", bind: "b", tool: "Bash", status: "pending", ts_ms: 1, ...raw }],
            isRunning: false,
            queuedMessages: [],
          },
        },
      },
    );
    const item = bridge.thread("thr_1")!.items[0] as ApprovalItem;
    bridge.close();
    return item;
  };

  it("keeps the type, the directory, the hosts and whether the command is complete", () => {
    expect(
      approval({ approval_type: "command", title: "make a", command: "make a", command_complete: true, cwd: "/repo" }),
    ).toMatchObject({ type: "command", command: "make a", commandComplete: true, cwd: "/repo", reason: "" });
    const network = approval({ approval_type: "network", title: "访问网络", command: null, hosts: ["a.test"], command_complete: false });
    expect(network).toMatchObject({ type: "network", hosts: ["a.test"], cwd: "" });
    expect(network.commandComplete).toBeUndefined();
  });

  it("does not call a request complete that an older engine sent without saying so", () => {
    expect(approval({ title: "Run", command: "make a" }).commandComplete).toBeUndefined();
    expect(approval({ approval_type: "command", title: "Run", command: null, command_complete: true }).commandComplete).toBeUndefined();
  });
});
