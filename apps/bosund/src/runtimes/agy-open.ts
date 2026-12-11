// Opens the Antigravity CLI's adapter for one thread (the descriptor is `agy.ts`).
import { agyStateKey, openAgyAdapter } from "../adapters/agy/adapter.ts";
import { NativeSessionMissing } from "../adapters/types.ts";
import type { OpenContext } from "./registry.ts";

export async function openAgy({ config, mode, options: opts, status: statusOf }: OpenContext) {
  const state = opts.agy?.state;
  const status = await statusOf();
  const binary = opts.agy?.binary ?? status?.path;
  if (!state || !binary || mode !== "approval_required") throw new Error("Antigravity is unavailable for this permission mode");
  const env = { ...process.env, ...opts.agy?.env };
  const nativeStateKey = agyStateKey(env);
  if (config.resume && config.expectedSession && config.expectedSession.state !== nativeStateKey) throw new NativeSessionMissing();
  const { state: _state, env: _env, ...rest } = opts.agy!;
  return openAgyAdapter({
    ...config, ...rest, binary, env, state, nativeStateKey,
    ...(status && { discoveredVersion: status.version }),
  });
}
