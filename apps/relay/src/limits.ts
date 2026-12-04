import { MAX_DIRECT_BYTES } from "@bosun/protocol";

const defaults = {
  maxConnections: 10_000,
  socketBufferBytes: 65_536,
  socketControlBytes: 512,
  totalBufferBytes: 268_435_456,
  accountConnections: 32,
  accountMessagesPerSecond: 250,
  accountBytesPerSecond: 1_048_576,
  messagesPerSecond: 1000,
};

export type RelayLimits = typeof defaults;

const envKeys = {
  maxConnections: "BOSUN_RELAY_MAX_CONNECTIONS",
  socketBufferBytes: "BOSUN_RELAY_SOCKET_BUFFER_BYTES",
  socketControlBytes: "BOSUN_RELAY_SOCKET_CONTROL_BYTES",
  totalBufferBytes: "BOSUN_RELAY_TOTAL_BUFFER_BYTES",
  accountConnections: "BOSUN_RELAY_ACCOUNT_CONNECTIONS",
  accountMessagesPerSecond: "BOSUN_RELAY_ACCOUNT_MESSAGES_PER_SECOND",
  accountBytesPerSecond: "BOSUN_RELAY_ACCOUNT_BYTES_PER_SECOND",
  messagesPerSecond: "BOSUN_RELAY_MESSAGES_PER_SECOND",
} satisfies Record<keyof RelayLimits, string>;

export function relayLimits(overrides?: Partial<RelayLimits>) {
  const limits = { ...defaults, ...overrides };
  if (Object.values(limits).some(value => !Number.isSafeInteger(value) || value <= 0 || value > 2 ** 31 - 1) ||
      limits.accountMessagesPerSecond > limits.messagesPerSecond / 2 ||
      limits.socketControlBytes < 256) throw new Error("Invalid live relay limits");
  const accountBufferBytes = Math.min(limits.accountConnections * limits.socketBufferBytes, Math.floor(limits.totalBufferBytes / 8));
  const accountControlBytes = Math.min(limits.accountConnections * limits.socketControlBytes, Math.floor(accountBufferBytes / 8));
  const totalControlBytes = Math.min(limits.maxConnections * limits.socketControlBytes, Math.floor(limits.totalBufferBytes / 8));
  const frameBytes = MAX_DIRECT_BYTES + 10;
  if (limits.socketBufferBytes - limits.socketControlBytes < frameBytes || accountBufferBytes - accountControlBytes < frameBytes ||
      limits.totalBufferBytes - totalControlBytes < frameBytes) throw new Error("Live relay limits cannot admit one maximum frame");
  return { ...limits, accountBufferBytes, accountControlBytes, totalControlBytes };
}

export function limitsFromEnv(env: Record<string, string | undefined>): Partial<RelayLimits> {
  const overrides: Partial<RelayLimits> = {};
  for (const key of Object.keys(envKeys) as (keyof RelayLimits)[]) {
    const raw = env[envKeys[key]];
    if (raw === undefined) continue;
    if (!/^[1-9]\d*$/.test(raw)) throw new Error(`Invalid ${envKeys[key]}`);
    overrides[key] = Number(raw);
  }
  return overrides;
}
