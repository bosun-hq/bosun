import type { DeviceInfo } from "@bosun/identity";
import { hasOwnName } from "../data/machine-name";
import type { ConnectionState, Machine } from "../data/types";

export interface AccountData {
  relay: { url: string; connection: ConnectionState };
  devices: { id: string; role: DeviceInfo["role"]; name?: string; revoked: boolean }[];
  signInMethods: null;
  recoveryCodeStatus: "unknown";
}

/** Device membership comes from the verified list. Only active machine inventory supplies names. */
export function accountData(
  url: string,
  connection: ConnectionState,
  devices: readonly Pick<DeviceInfo, "device" | "role" | "revokedSeq">[],
  machines: readonly Pick<Machine, "id" | "name" | "unnamed">[],
): AccountData {
  const names = new Map(machines.filter(hasOwnName).map(machine => [machine.id, machine.name]));
  return {
    relay: { url, connection },
    devices: devices.map(({ device, role, revokedSeq }) => {
      const revoked = revokedSeq !== undefined;
      const name = role === "machine" && !revoked ? names.get(device) : undefined;
      return { id: device, role, revoked, ...(name && name !== device && { name }) };
    }),
    signInMethods: null,
    recoveryCodeStatus: "unknown",
  };
}
