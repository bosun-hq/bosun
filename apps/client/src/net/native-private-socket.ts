import { privateWebSocket } from "bosun/private-websocket";
import type { OpenPrivateSocket } from "./private-direct";
import { isObject } from "./relay-pages";

let permissionAvailable = false;
export const nativePrivatePermissionAvailable = () => permissionAvailable;

export const openNativePrivateSocket: OpenPrivateSocket = async ({ origin, spkiSha256 }, timeoutMs) => {
  const opened = await privateWebSocket.connect(origin, spkiSha256, timeoutMs);
  if (!isObject(opened)) return { state: "unavailable" };
  if (opened.state === "permission_waiting") permissionAvailable = false;
  if (opened.state === "pin_mismatch" || opened.state === "permission_waiting") return { state: opened.state };
  if (opened.state !== "connected" || typeof opened.socket !== "number") return { state: "unavailable" };
  permissionAvailable = true;
  const id = opened.socket;
  return {
    state: "connected",
    socket: {
      send: text => privateWebSocket.send(id, text),
      async next() {
        const frame = await privateWebSocket.next(id);
        return isObject(frame) && frame.t === "text" && typeof frame.text === "string"
          ? { t: "text", text: frame.text } : { t: "close" };
      },
      close: () => privateWebSocket.close(id),
    },
  };
};
