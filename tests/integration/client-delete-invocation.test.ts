// SignedCommandDataSource.deleteThread re-checks the route when it is invoked (§5.2.4): nothing is signed for a writer that no
// longer advertises threadDeletion, a service that does not offer it, an offline writer, a closed connection or a revoked writer.
import { describe, expect, test } from "bun:test";
import { SignedCommandDataSource } from "../../apps/client/src/commands/data-source.ts";
import { hasThreadDeleteWelcome } from "@bosun/identity";
import type { Machine } from "../../apps/client/src/data/types.ts";

const THREAD = "thr_abcdefghijklmnopqrstuvwxyz";
const WRITER = "dev_writer";

function fixture(options: { machine?: Partial<Machine> | null; service?: boolean | undefined; connection?: "connected" | "offline"; revoked?: boolean; unverifiedWriter?: boolean; unknownThread?: boolean } = {}) {
  const sent: [string, string][] = [];
  const machine: Machine | null = options.machine === null ? null
    : { id: WRITER, name: "Mini", online: true, lastSeen: "", threadDeletion: true, ...options.machine };
  const source = {
    connection: () => options.connection ?? "connected",
    machines: async () => machine ? [machine] : [],
    thread: async (id: string) => {
      if (options.unknownThread) throw new Error("unknown");
      return { summary: { id, location: { machineId: WRITER }, ...(options.revoked && { writerRevoked: true as const }) } };
    },
    ...("service" in options ? { accountThreadDeletion: () => options.service as boolean } : { accountThreadDeletion: () => true }),
  };
  const client = { threadDelete: async (target: string, thread: string) => { sent.push([target, thread]); return { kind: "deleted" as const }; } };
  const data = new SignedCommandDataSource(source as never, { canDeleteThread: () => !options.unverifiedWriter } as never, client as never);
  return { data, sent };
}

describe("deleteThread invocation-time checks", () => {
  test("a verified capable writer and an authenticated, synchronized account route produce one command", async () => {
    const f = fixture();
    expect(await f.data.deleteThread(THREAD)).toEqual({ kind: "deleted" });
    expect(f.sent).toEqual([[WRITER, THREAD]]);
  });

  test.each([
    ["the writer's inventory no longer advertises it", { machine: { threadDeletion: undefined } }, { kind: "unsupported" }],
    ["the machine is no longer listed", { machine: null }, { kind: "unsupported" }],
    ["the account service did not advertise threadDelete", { service: false }, { kind: "unsupported" }],
    ["account capability is absent", { service: undefined }, { kind: "unsupported" }],
    ["the writer pin is unverified", { unverifiedWriter: true }, { kind: "failed" }],
    ["the connection is not live", { connection: "offline" }, { kind: "not_sent" }],
    ["the writer is offline", { machine: { online: false } }, { kind: "offline" }],
    ["the writer was revoked", { revoked: true }, { kind: "failed" }],
    ["the thread is not known", { unknownThread: true }, { kind: "failed" }],
  ] as const)("%s: nothing is signed", async (_name, options, outcome) => {
    const f = fixture(options as never);
    expect(await f.data.deleteThread(THREAD)).toEqual(outcome);
    expect(f.sent).toEqual([]);
  });

  test("presence not known yet is not offline", async () => {
    const f = fixture({ machine: { online: false, presenceUnknown: true } });
    expect(await f.data.deleteThread(THREAD)).toEqual({ kind: "deleted" });
  });
});

describe("the account service's welcome", () => {
  test("counts only the literal true on an authenticated socket, never the legacy mailbox", () => {
    const welcome = { v: 0, t: "welcome" };
    expect(hasThreadDeleteWelcome({ ...welcome, threadDelete: true }, "device")).toBe(true);
    expect(hasThreadDeleteWelcome({ ...welcome, threadDelete: true }, "dev")).toBe(false);
    for (const threadDelete of [undefined, false, "true", 1, {}, null]) {
      expect(hasThreadDeleteWelcome({ ...welcome, threadDelete }, "device")).toBe(false);
    }
  });
});
