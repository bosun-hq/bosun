import { describe, expect, test } from "bun:test";
import { ArtifactReadFailure, LATE_MACHINE_BYTES, readStorageOrMachine } from "./artifact-source.ts";

const GOOD = new Uint8Array([1, 2, 3]);
const BAD = new Uint8Array([9]);
const verify = (bytes: Uint8Array) => { if (bytes !== GOOD) throw new Error("integrity"); };
const after = async (ms: number, answer: Uint8Array | Error): Promise<Uint8Array> => {
  await Bun.sleep(ms);
  if (answer instanceof Error) throw answer;
  return answer;
};

function read(storage: () => Promise<Uint8Array>, machine: (() => Promise<Uint8Array>) | undefined, bytes = 3) {
  let asked = 0;
  const result = readStorageOrMachine({
    bytes, storage, verify, headStartMs: 30,
    machine: () => machine && (() => { asked++; return machine(); }),
  });
  return { result, asked: () => asked };
}

describe("storage or machine", () => {
  test.each([
    ["a prompt storage is the only one asked", () => after(5, GOOD), () => after(0, GOOD), "storage", 0, undefined],
    ["a failed storage is not waited for", () => after(0, new Error("gone")), () => after(0, GOOD), "machine", 1, "storage_failed"],
    ["a silent storage loses to the machine", () => after(400, GOOD), () => after(5, GOOD), "machine", 1, "storage_slow"],
    ["a machine that fails leaves it to the storage", () => after(80, GOOD), () => after(0, new Error("gone")), "storage", 1, "storage_slow"],
    ["a damaged copy of the machine does not win", () => after(80, GOOD), () => after(0, BAD), "storage", 1, "storage_slow"],
    ["a damaged object of the storage does not win", () => after(0, BAD), () => after(5, GOOD), "machine", 1, "storage_failed"],
    ["a storage that fails later uses the request under way", () => after(50, new Error("gone")), () => after(60, GOOD), "machine", 1, "storage_slow"],
  ] as const)("%s", async (_, storage, machine, source, asked, reason) => {
    const run = read(storage, machine);
    const { plaintext, timing } = await run.result;
    expect(plaintext).toBe(GOOD);
    expect(timing.source).toBe(source);
    expect(timing.machine).toBe(reason as never);
    expect(run.asked()).toBe(asked);
  });

  test("a large file is not asked for twice", async () => {
    const run = read(() => after(80, GOOD), () => after(0, GOOD), LATE_MACHINE_BYTES + 1);
    expect((await run.result).timing.source).toBe("storage");
    expect(run.asked()).toBe(0);
  });

  test("when both fail, both reasons are there", async () => {
    const failure = await read(() => after(0, BAD), () => after(0, new Error("gone"))).result.catch(error => error);
    expect(failure).toBeInstanceOf(ArtifactReadFailure);
    expect(failure.storage.message).toBe("integrity");
    expect(failure.machine.error.message).toBe("gone");
    const alone = await read(() => after(0, new Error("gone")), undefined).result.catch(error => error);
    expect(alone.machine).toBeUndefined();
  });
});
