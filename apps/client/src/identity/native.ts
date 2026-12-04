import { localStore } from "bosun/local-store";
import { secureStore } from "bosun/native";
import { ClientIdentity } from "./index";

/** Open the single native identity for a previously joined client. */
export function loadNativeIdentity(): Promise<ClientIdentity> {
  return ClientIdentity.load({ secureStore, localStore });
}

/** Development-only bootstrap until #26. The native runtime must explicitly expose BOSUN_DEV_JOIN. */
export function loadNativeIdentityForDevJoin(devJoinAccount: string): Promise<ClientIdentity> {
  return ClientIdentity.load({
    secureStore,
    localStore,
    devJoin: { enabled: process.env.BOSUN_DEV_JOIN === "1", account: devJoinAccount },
  });
}
