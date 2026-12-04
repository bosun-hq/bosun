// Device-list and grant reads use a separate §11.10 device socket.
import { type Checkpoint, type DeviceIdentity, DeviceList, PairSocket } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { deviceAuth, relayEndpoint, type RelayMessage } from "./relay-client.ts";

export { WebSocketRendezvous } from "@bosun/identity";

interface PairDeviceSocket {
  send(message: object): void;
  receive(types: readonly string[]): Promise<RelayMessage>;
}

export async function withPairDevice<T>(
  relay: string, account: string, device: DeviceIdentity, signal: AbortSignal,
  work: (socket: PairDeviceSocket) => Promise<T>,
): Promise<T> {
  const socket = new PairSocket(relayEndpoint(relay), [{ v: 0, t: "hello", account, device: device.device, mode: "device" }]);
  try {
    const challenge = await socket.receive(signal);
    socket.send(deviceAuth(challenge, relay, account, device));
    const welcome = await socket.receive(signal);
    if (welcome.t !== "welcome" || welcome.device !== device.device) {
      throw new ProtocolError("unauthorized", "relay did not authenticate the joining device");
    }
    return await work({
      send: (message) => socket.send(message),
      async receive(types) {
        for (;;) {
          const message = await socket.receive(signal);
          if (typeof message.t === "string" && types.includes(message.t)) return message;
          // Discard unsolicited traffic without applying or acknowledging it.
          // The bootstrap uses only dev/devs_end and closes this socket on exit.
        }
      },
    });
  } finally {
    socket.close();
  }
}

// Bound this bootstrap read independently of the relay's page hints and the socket timeout.
const MAX_PAIR_LIST_BYTES = 32 * 1024 * 1024;
const MAX_DEVICE_LIST_PAGES = 1_000;

export async function readPairDeviceList(
  relay: string, account: string, device: DeviceIdentity, trusted: Checkpoint, signal: AbortSignal,
): Promise<readonly unknown[]> {
  return withPairDevice(relay, account, device, signal, async (socket) => {
    const list = new DeviceList(account);
    const encoder = new TextEncoder();
    let bytes = 0;
    for (let page = 0; page < MAX_DEVICE_LIST_PAGES; page++) {
      const after = list.entries.length;
      socket.send({ v: 0, t: "devs", account, after });
      for (;;) {
        const msg = await socket.receive(["dev", "devs_end"]);
        const length = list.entries.length;
        if (msg.t === "dev" && msg.account === account && msg.seq === length + 1 && length - after < 200) {
          bytes += encoder.encode(JSON.stringify(msg)).length;
          if (bytes > MAX_PAIR_LIST_BYTES) throw new ProtocolError("pair_limit", "device list is too large for pairing");
          try { list.append(msg); }
          catch (error) {
            if (!(error instanceof ProtocolError)) throw error;
            throw new ProtocolError(error.code, "relay sent an invalid device-list entry");
          }
          if (list.entries.length === trusted.seq) list.checkTrusted(trusted);
          continue;
        }
        if (msg.t !== "devs_end" || msg.account !== account || msg.after !== after || msg.count !== length - after ||
            msg.next !== length || typeof msg.more !== "boolean" || (msg.more && length === after)) {
          throw new ProtocolError("invalid", "invalid device list page during pairing");
        }
        if (!msg.more) {
          list.checkTrusted(trusted);
          const head = list.checkpoint();
          if (!msg.head || typeof msg.head !== "object" || !("seq" in msg.head) || !("hash" in msg.head) ||
              msg.head.seq !== head.seq || msg.head.hash !== head.hash) {
            throw new ProtocolError("invalid", "device list page does not match its reported head");
          }
          return list.entries;
        }
        break;
      }
    }
    throw new ProtocolError("pair_limit", "device list page limit reached during pairing");
  });
}
