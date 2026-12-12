// Opens the Pi RPC adapter for one thread (descriptor: `pi.ts`).
import { openPiAdapter, piStateKey } from "../adapters/pi/adapter.ts";
import { NativeSessionMissing } from "../adapters/types.ts";
import type { OpenContext } from "./registry.ts";

export async function openPi({ config, mode, options: opts, status: statusOf }: OpenContext) {
  const status = await statusOf();
  const binary = opts.pi?.binary ?? status?.path;
  if (!binary || mode !== "approval_required") throw new Error("Pi is unavailable for this permission mode");
  const env = { ...process.env, ...opts.pi?.env };
  const nativeStateKey = piStateKey(env);
  if (config.resume && config.expectedSession && config.expectedSession.state !== nativeStateKey) throw new NativeSessionMissing();
  const { env: _env, ...rest } = opts.pi ?? {};
  return openPiAdapter({ ...config, ...rest, binary, env, nativeStateKey });
}
