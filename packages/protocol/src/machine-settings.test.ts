import { describe, expect, test } from "bun:test";
import { parseMachineSettingsCommand, readMachineSettings } from "./machine-settings";

const EXPIRES_AT = 1_900_000_000_000;

describe("machine_usage_consent_set protocol validation", () => {
  test("parses valid subset and empty deny commands", () => {
    const allowSubset = parseMachineSettingsCommand({
      op: "machine_usage_consent_set",
      allowedRuntimes: ["claude", "agy"],
      ifRevision: 0,
      expiresAt: EXPIRES_AT,
    });
    expect(allowSubset).toEqual({
      op: "machine_usage_consent_set",
      allowedRuntimes: ["claude", "agy"],
      ifRevision: 0,
      expiresAt: EXPIRES_AT,
    });

    const denyAll = parseMachineSettingsCommand({
      op: "machine_usage_consent_set",
      allowedRuntimes: [],
      ifRevision: 2,
      expiresAt: EXPIRES_AT,
    });
    expect(denyAll).toEqual({
      op: "machine_usage_consent_set",
      allowedRuntimes: [],
      ifRevision: 2,
      expiresAt: EXPIRES_AT,
    });
  });

  test("rejects duplicate, invalid, or oversized allowedRuntimes", () => {
    expect(() =>
      parseMachineSettingsCommand({
        op: "machine_usage_consent_set",
        allowedRuntimes: ["claude", "claude"],
        ifRevision: 0,
        expiresAt: EXPIRES_AT,
      }),
    ).toThrow("Invalid machine settings command");

    expect(() =>
      parseMachineSettingsCommand({
        op: "machine_usage_consent_set",
        allowedRuntimes: ["../bad"],
        ifRevision: 0,
        expiresAt: EXPIRES_AT,
      }),
    ).toThrow("Invalid machine settings command");

    expect(() =>
      parseMachineSettingsCommand({
        op: "machine_usage_consent_set",
        allowedRuntimes: Array.from({ length: 17 }, (_, i) => `rt_${i}`),
        ifRevision: 0,
        expiresAt: EXPIRES_AT,
      }),
    ).toThrow("Invalid machine settings command");

    expect(() =>
      parseMachineSettingsCommand({
        op: "machine_usage_consent_set",
        allowedRuntimes: ["claude"],
        ifRevision: -1,
        expiresAt: EXPIRES_AT,
      }),
    ).toThrow("Invalid machine settings command");

    expect(() =>
      parseMachineSettingsCommand({
        op: "machine_usage_consent_set",
        allowedRuntimes: ["claude"],
        ifRevision: 0,
      }),
    ).toThrow("Invalid machine settings command");
  });

  test("round-trips usageConsent inside readMachineSettings and drops malformed entries", () => {
    const valid = readMachineSettings({
      daemonVersion: "0.1.4",
      registeredProjects: 1,
      labelRevision: 0,
      usageConsent: { decided: true, allowedRuntimes: ["claude"], revision: 3 },
    });
    expect(valid?.usageConsent).toEqual({
      decided: true,
      allowedRuntimes: ["claude"],
      revision: 3,
    });

    const malformed = readMachineSettings({
      daemonVersion: "0.1.4",
      registeredProjects: 1,
      labelRevision: 0,
      usageConsent: { decided: "yes", allowedRuntimes: ["claude"], revision: 1 },
    });
    expect(malformed?.usageConsent).toBeUndefined();
  });
});
