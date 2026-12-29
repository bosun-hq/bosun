import { afterEach, describe, expect, test } from "bun:test";
import { DesktopBridgeDataSource } from "./desktop-bridge.ts";

const LOCATOR = "A".repeat(22);
const MACHINE = { device: "dev_box", name: "build-box", platform: "linux" };
type Reply = { invite: Record<string, unknown> } | { code: string };

let bridge: DesktopBridgeDataSource;
afterEach(() => bridge?.close());

/** A host that goes through `stages`, one for each poll. The last poll waits, as in the engine. */
function open(stages: Reply[] = [], options: { machineInvites?: boolean; authState?: unknown; relayUrl?: string; connectionState?: string } = {}) {
  const actions: Record<string, any>[] = [];
  const keptAlive: string[] = [];
  let answered = () => {};
  let answer = new Promise<void>(resolve => { answered = resolve; });
  bridge = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:45679", token: "t", client: "bosun-desktop", machineInvites: options.machineInvites ?? true },
    {
      state: {
        connectionState: options.connectionState ?? "connected",
        authState: "authState" in options ? options.authState : { accountId: "acc_desk", deviceId: "dev_desk" },
        machines: [], projects: [], threads: [], attention: [], subtasks: [],
        usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
      },
      threadDetails: {},
    } as any,
    {
      fetchImpl: async (_url, init) => {
        const action = JSON.parse(String(init?.body));
        actions.push(action);
        if (init?.keepalive) keptAlive.push(action.kind);
        if (action.kind === "createMachineInvite") {
          return Response.json({ ok: true, outcome: {
            kind: "machineInviteCreated", id: "inv_1", locator: LOCATOR, relayUrl: options.relayUrl ?? "wss://relay.bosun.test/ws", expiresAt: Date.now() + 300_000,
          } });
        }
        if (action.kind === "answerMachineInvite") answered();
        if (action.kind !== "pollMachineInvite") return Response.json({ ok: true, outcome: { kind: "ok" } });
        const next = stages.shift() ?? await new Promise<Reply>(() => {});
        // Only an answer leads from a question to the next stage. A failure can come at any time.
        if (["digits", "confirm"].includes(action.seen) && "invite" in next && (next.invite.stage !== "failed" || next.invite.code === "declined")) {
          await answer;
          answer = new Promise(resolve => { answered = resolve; });
        }
        if ("code" in next) return Response.json({ ok: false, error: `Machine invite failed (${next.code})`, code: next.code }, { status: 400 });
        return Response.json({ ok: true, outcome: { kind: "machineInvite", ...next } });
      },
    },
  );
  const kinds = () => actions.map(({ kind }) => kind);
  return { actions, keptAlive, kinds };
}

const digits: Reply = { invite: { stage: "digits", digits: "012345" } };
const confirm: Reply = { invite: { stage: "confirm", ...MACHINE } };
const failed = (code: string): Reply => ({ invite: { stage: "failed", code } });

describe("inviting a machine from the desktop app", () => {
  test("needs a host that can do it and a signed-in account", () => {
    open();
    expect(bridge.inviteMachine).toBeFunction();
    open([], { machineInvites: false });
    expect(bridge.inviteMachine).toBeUndefined();
    open([], { authState: "local_only" });
    expect(bridge.inviteMachine).toBeUndefined();
    open([], { connectionState: "demo" });
    expect(bridge.inviteMachine).toBeUndefined();
  });

  test("walks through both questions and names the machine in the second answer", async () => {
    const { actions, kinds } = open([
      { invite: { stage: "waiting" } }, digits, confirm, { invite: { stage: "paired", ...MACHINE } },
    ]);
    const invite = await bridge.inviteMachine!();
    expect(invite).toMatchObject({
      locator: LOCATOR, relayOrigin: "wss://relay.bosun.test",
      command: `bosun join --invite ${LOCATOR} --relay 'wss://relay.bosun.test'`,
    });
    const prompt = await invite.compare();
    await expect(invite.compare()).rejects.toMatchObject({ code: "invalid" });
    expect(prompt.sas).toBe("012345");
    expect(kinds()).not.toContain("answerMachineInvite");

    const candidate = await prompt.confirm(true);
    expect(candidate).toMatchObject({ ...MACHINE, role: "machine" });
    await expect(prompt.confirm(true)).rejects.toMatchObject({ code: "invalid" });
    expect(actions.filter(({ kind }) => kind === "answerMachineInvite")).toEqual([
      { kind: "answerMachineInvite", id: "inv_1", accept: true },
    ]);

    expect(await candidate!.confirm()).toEqual(MACHINE);
    expect(actions.findLast(({ kind }) => kind === "answerMachineInvite")).toEqual(
      { kind: "answerMachineInvite", id: "inv_1", machine: "dev_box", accept: true },
    );
  });

  test("a no is told to the machine before the room closes", async () => {
    const first = open([digits, failed("declined")]);
    expect(await (await (await bridge.inviteMachine!()).compare()).confirm(false)).toBeNull();
    expect(first.actions.at(-2)).toEqual({ kind: "answerMachineInvite", id: "inv_1", accept: false });
    expect(first.kinds().slice(-3)).toEqual(["pollMachineInvite", "answerMachineInvite", "cancelMachineInvite"]);

    const second = open([digits, confirm, failed("declined")]);
    const candidate = await (await (await bridge.inviteMachine!()).compare()).confirm(true);
    await candidate!.decline();
    expect(second.actions.at(-2)).toEqual({ kind: "answerMachineInvite", id: "inv_1", machine: "dev_box", accept: false });
  });

  test("any failure ends the invite and keeps its code for the dialog", async () => {
    for (const [stage, code] of [
      [failed("expired"), "expired"], [failed("wrong_role"), "wrong_role"], [{ code: "cancelled" }, "cancelled"],
      // Never skip a question that the person did not see.
      [confirm, "failed"], [{ invite: { stage: "paired", ...MACHINE } }, "failed"], [{ invite: { stage: "digits", digits: "12" } }, "failed"],
    ] as [Reply, string][]) {
      const { kinds } = open([stage]);
      const invite = await bridge.inviteMachine!();
      const error = await invite.compare().then(() => undefined, (err: unknown) => err as { code: string; message: string });
      expect(error?.code).toBe(code);
      expect(error?.message).not.toContain("Machine invite failed");
      expect(kinds().at(-1)).toBe("cancelMachineInvite");
    }
  });

  test("a machine that goes away during a question is reported without an answer", async () => {
    for (const [stages, asks] of [[[digits], 0], [[digits, confirm], 1]] as [Reply[], number][]) {
      const { kinds } = open([...stages, failed("pair_closed")]);
      const prompt = await (await bridge.inviteMachine!()).compare();
      const question = asks ? (await prompt.confirm(true))! : prompt;
      expect(await question.stopped).toMatchObject({ code: "pair_closed" });
      expect(kinds().filter(kind => kind === "answerMachineInvite")).toHaveLength(asks);
      expect(kinds().at(-1)).toBe("cancelMachineInvite");
      await expect((question.confirm as () => Promise<unknown>)()).rejects.toMatchObject({ code: "pair_closed" });
    }
  });

  test("another machine than the approved one is not reported as paired", async () => {
    open([digits, confirm, { invite: { stage: "paired", ...MACHINE, device: "dev_other" } }]);
    const candidate = await (await (await bridge.inviteMachine!()).compare()).confirm(true);
    await expect(candidate!.confirm()).rejects.toMatchObject({ code: "failed" });
  });

  test("closing the dialog, the page or the session revokes the invite once", async () => {
    const page = new EventTarget();
    const { addEventListener, removeEventListener } = globalThis;
    Object.assign(globalThis, {
      addEventListener: page.addEventListener.bind(page), removeEventListener: page.removeEventListener.bind(page),
    });
    try {
      for (const end of [
        (invite: { close(): void }) => invite.close(),
        () => page.dispatchEvent(new Event("pagehide")),
        () => bridge.close(),
      ]) {
        const { kinds, keptAlive } = open();
        const invite = await bridge.inviteMachine!();
        const comparing = invite.compare();
        end(invite);
        await expect(comparing).rejects.toBeDefined();
        invite.close();
        page.dispatchEvent(new Event("pagehide"));
        expect(kinds().filter(kind => kind === "cancelMachineInvite")).toHaveLength(1);
        expect(keptAlive).toEqual(["cancelMachineInvite"]);
      }
    } finally {
      Object.assign(globalThis, { addEventListener, removeEventListener });
    }
  });

  test("a relay address that does not fit a shell command is not shown", async () => {
    const { kinds } = open([], { relayUrl: "wss://relay.bosun.test/other" });
    await expect(bridge.inviteMachine!()).rejects.toMatchObject({ code: "invalid_relay" });
    expect(kinds()).toEqual(["createMachineInvite", "cancelMachineInvite"]);
  });
});
