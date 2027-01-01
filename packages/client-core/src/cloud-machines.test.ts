import { describe, expect, test } from "bun:test";
import { cloudMachineError, cloudMachinesPort } from "./cloud-machines.ts";

describe("cloud machines", () => {
  const answering = (status: number, body: unknown) => {
    const sent: unknown[] = [];
    return { sent, port: cloudMachinesPort(async request => { sent.push(request); return { status, body }; }) };
  };

  test("an account without the permission has none, and neither has an older server", async () => {
    expect(await answering(404, { code: "not_found" }).port.list()).toBeUndefined();
    expect(await answering(404, null).port.list()).toBeUndefined();
  });

  test("reads only what it knows", async () => {
    const { port, sent } = answering(200, { agents: ["claude", "codex", "other"], machines: [
      { agent: "claude", name: "Claude Code Sandbox", state: "running", device: "d_1" }, { agent: "codex", name: "x", state: "melting" }, { agent: "other" }, null,
    ] });
    expect(await port.change("create", "claude")).toEqual({ agents: ["claude", "codex"], machines: [
      { agent: "claude", name: "Claude Code Sandbox", state: "running", device: "d_1" }, { agent: "codex", name: "x", state: "unknown" },
    ] });
    expect(sent).toEqual([{ op: "create", agent: "claude" }]);
  });

  test("says why a change was refused", async () => {
    expect(answering(409, { code: "full" }).port.change("create", "codex")).rejects.toThrow(cloudMachineError("full"));
    expect(answering(500, null).port.list()).rejects.toThrow("请重试");
  });
});
