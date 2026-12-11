import { createAccount, createDevice } from "./account.ts";
import { genesisEntry, joinRequest } from "./device-list.ts";
import { randomBytes } from "./wire.ts";

export function normalizeRecoveryGroup(input: string): string {
  return input.trim().toUpperCase().replace(/[IL]/g, "1").replace(/O/g, "0");
}

/** Prepare the in-memory first-device state. Send only genesis to account registration. */
export function prepareFirstDevice(at = Date.now()) {
  const { recoveryCode, keys } = createAccount();
  const device = createDevice("client");
  const genesis = genesisEntry(keys, joinRequest(device, keys.account), at);
  const groups = recoveryCode.split("-");
  const confirmationGroup = (randomBytes(1)[0]! % groups.length) + 1;
  let expected: string | undefined = groups[confirmationGroup - 1];
  return {
    recoveryCode, keys, device, genesis, confirmationGroup,
    /** Group numbers shown to the person start at one. */
    confirmGroup(input: string): boolean {
      const normalized = normalizeRecoveryGroup(input);
      if (expected === undefined || normalized !== expected) return false;
      expected = undefined;
      return true;
    },
  };
}
