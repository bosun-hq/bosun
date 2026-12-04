// Every state of the local-service port, the 17 typed codes, and two a newer host could send (a state and a code this client has never
// seen). The headless fixture steps through them with `fixture-next`, in this order.
import type { StagingLocalServiceState } from "../src/enrollment/staging-local-service";

export const fixtureDevice = `dev_${"a".repeat(26)}`;

export const fixtureStates: StagingLocalServiceState[] = [
  { state: "not_installed" }, { state: "checking_bundle" }, { state: "installing" }, { state: "starting" }, { state: "pairing" },
  { state: "restart_pending" }, { state: "broken" }, { state: "activation_pending", device: fixtureDevice },
  { state: "ready", device: fixtureDevice, paired: false }, { state: "ready", device: fixtureDevice, paired: true },
  ...["unsupported", "bundle_missing", "signature_invalid", "wrong_architecture", "build_mismatch", "foreign_installation",
    "account_mismatch", "operation_in_progress", "downgrade_refused", "background_items_disabled", "service_manager_unavailable",
    "bootstrap_failed", "startup_timeout", "rollback_pending", "pairing_failed", "invalid_request", "unavailable"]
    .map(code => ({ state: "error", code }) as StagingLocalServiceState),
  { state: "migrating" } as never, { state: "error", code: "disk_full" } as never,
];
