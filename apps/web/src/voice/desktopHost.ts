import { getDesktopBridgeConfig } from "@bosun/client-core";
import type { DesktopHost } from "./models.ts";

/** Apart from `models.ts`, so that the worker does not load all of the client. */
export const desktopHost = (): DesktopHost | null => {
  const bridge = getDesktopBridgeConfig();
  return bridge && { baseUrl: bridge.baseUrl, token: bridge.token };
};
