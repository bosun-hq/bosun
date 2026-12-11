// The agy dialect keeps what the contract names for the Antigravity CLI (protocol §10.5): exactly `agy acp`, native mode
// `default`, the `agy_` notices, the minimum version, and the file names of its quarantine and catalog. It never gains
// permission caps, a task target or a Bosun MCP server.
import { expect, test } from "bun:test";
import { AGY } from "../../runtimes/agy.ts";
import { descriptor } from "../../runtimes/registry.ts";
import { AGY_CLOSE, AGY_DIALECT, AGY_IDLE_RELEASE_MS, AGY_LOGIN_TTL_MS, AgyUnavailable } from "./dialect.ts";
import { ManagedAcpUnavailable } from "../managed-acp/errors.ts";

test("the agy dialect keeps the contract's names, files and launch", () => {
  expect(AGY_DIALECT.runtime).toBe(AGY.id);
  expect(AGY_DIALECT.displayName).toBe("Antigravity");
  expect(AGY_DIALECT.launch.argv).toEqual(["acp"]);
  expect(AGY_DIALECT.launch.close).toEqual(AGY_CLOSE);
  expect(AGY_DIALECT.launch.env({ PATH: "/bin", ANTHROPIC_API_KEY: "x" })).toEqual({
    PATH: "/bin", DSH_TELEMETRY_DISABLED: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
  expect(AGY_DIALECT.nativeMode).toBe("default");
  expect(Object.values(AGY_DIALECT.notices).map(entry => entry.notice)).toEqual([
    "agy_permission_unavailable", "agy_config_changed", "agy_mode_changed", "agy_rules_changed", "agy_unmediated_action", "agy_quarantined"]);
  expect(AGY_DIALECT.versions).toEqual({ minimum: "1.5.25", revision: 1, clears: [] });
  expect(AGY_DIALECT.files).toEqual({ quarantine: "agy-quarantine.json", catalog: "agy-catalog.json" });
  expect([AGY_IDLE_RELEASE_MS, AGY_LOGIN_TTL_MS]).toEqual([600_000, 600_000]);
  const refused = AGY_DIALECT.unavailable({ class: "runtime_unavailable", retryable: false, message: "m" });
  expect(refused).toBeInstanceOf(AgyUnavailable);
  expect(refused).toBeInstanceOf(ManagedAcpUnavailable);
  expect(refused.name).toBe("AgyUnavailable");
  const { capabilities, profile, buildState } = descriptor(AGY.id)!;
  expect({ profile, buildState }).toEqual({ profile: "agy_native_default", buildState: true });
  expect(capabilities).toMatchObject({ permissionModes: false, subtaskTarget: false, taskTools: false, bosunMcp: false, localRoute: false });
});
