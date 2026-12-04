// "Is this machine this computer?" (#605: the reveal icon was missing for a machine reached over the relay even when
// it was this Mac). The decision is pure and lives in data/thisDevice.ts; apps/client is ignored by `bun test`
// (bunfig.toml), so this file lives here.
import { describe, expect, test } from "bun:test";
import { editorTarget } from "../../apps/client/src/editorTargets";
import { hostKnown, hostPollDelay, localIdFor } from "../../apps/client/src/data/thisDevice";

// The id bosund serves and enrolls: the machine key's device id. The inventory's `machines[].id` is the same id.
const DEVICE = "dev_3kq7m2x9a4b8c5d1";
const LEGACY = "dev_placeholder0legacy01";

describe("localIdFor", () => {
  test("a relay machine whose id is the local bosund's id is this device", () => {
    expect(localIdFor({ machineId: DEVICE }, DEVICE)).toBe(DEVICE);
    expect(localIdFor({ machineId: DEVICE, legacyMachineId: LEGACY }, DEVICE)).toBe(DEVICE);
  });

  test("another machine of the same account is never this device", () => {
    expect(localIdFor({ machineId: DEVICE, legacyMachineId: LEGACY }, "dev_another_machine")).toBeNull();
  });

  test("a thread written under the legacy placeholder id is this device and is addressed by that id", () => {
    expect(localIdFor({ machineId: DEVICE, legacyMachineId: LEGACY }, LEGACY)).toBe(LEGACY);
  });

  test("no bosund, an older bosund or a bridge answer without ids means no machine is this device", () => {
    expect(localIdFor(null, DEVICE)).toBeNull();
    expect(localIdFor(undefined, DEVICE)).toBeNull();
    expect(localIdFor({ machineId: null }, DEVICE)).toBeNull();
    expect(localIdFor({ machineId: null, legacyMachineId: LEGACY }, LEGACY)).toBeNull();
    expect(localIdFor({ machineId: LEGACY, legacyMachineId: LEGACY }, LEGACY)).toBeNull();
    expect(localIdFor({ machineId: "", legacyMachineId: "" }, "")).toBeNull();
    expect(localIdFor({ machineId: DEVICE }, "")).toBeNull();
  });

  test("a case or whitespace variant is another machine: ids are compared exactly", () => {
    expect(localIdFor({ machineId: DEVICE }, DEVICE.toUpperCase())).toBeNull();
    expect(localIdFor({ machineId: DEVICE }, ` ${DEVICE}`)).toBeNull();
  });
});

describe("hostKnown", () => {
  test("is true only once bosund reported its current id", () => {
    expect(hostKnown(null)).toBe(false);
    expect(hostKnown({ machineId: null })).toBe(false);
    expect(hostKnown({ machineId: "" })).toBe(false);
    expect(hostKnown({ machineId: DEVICE })).toBe(true);
    expect(hostKnown({ machineId: DEVICE, legacyMachineId: LEGACY })).toBe(true);
  });

  test("the bridge's legacy fallback (no editor-machine-id file yet) is not an answer", () => {
    expect(hostKnown({ machineId: LEGACY, legacyMachineId: LEGACY })).toBe(false);
    expect(hostKnown({ machineId: null, legacyMachineId: LEGACY })).toBe(false);
  });
});

describe("hostPollDelay", () => {
  test("asks again after 5 s, then every 10 s", () => {
    expect([0, 1, 2, 3, 50].map(hostPollDelay)).toEqual([5_000, 10_000, 10_000, 10_000, 10_000]);
    expect(hostPollDelay(-1)).toBe(5_000);
  });
});

describe("with the editor targets", () => {
  const location = { machineId: DEVICE, path: "~/work/app" };
  const machine = { id: DEVICE, sshHost: "mac.local", homeDirectory: "/Users/remote" };
  const target = (host: Parameters<typeof localIdFor>[0], thread = location, row = machine) =>
    editorTarget(thread, row, localIdFor(host, thread.machineId), "/Users/me");

  test("a project on this device resolves against this device's home and is local", () => {
    expect(target({ machineId: DEVICE })).toMatchObject({ local: true, root: "/Users/me/work/app", machineId: DEVICE });
  });

  test("a remote machine's path is never local, and resolves against the machine's own home", () => {
    expect(target({ machineId: "dev_this_computer_only" })).toMatchObject({ local: false, root: "/Users/remote/work/app" });
  });

  test("an unknown host is honest: nothing is local", () => {
    expect(target(null)?.local).toBe(false);
    expect(target({ machineId: null })?.local).toBe(false);
  });

  test("a thread whose machine differs from the row it is shown with has no target at all", () => {
    expect(target({ machineId: DEVICE }, location, { ...machine, id: "dev_other" })).toBeUndefined();
  });
});
