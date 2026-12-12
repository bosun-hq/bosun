// Opens the Kiro CLI adapter for one thread (descriptor: `kiro.ts`).
import { kiroStateKey, openKiroAdapter, openKiroState } from "../adapters/kiro/adapter.ts";
import { NativeSessionMissing } from "../adapters/types.ts";
import type { OpenContext } from "./registry.ts";

let fallbackState: ReturnType<typeof openKiroState> | undefined;

export async function openKiro({ config, mode, options: opts, status: statusOf }: OpenContext) {
  const entry = opts.managedAcp?.kiro;
  const status = await statusOf();
  const binary = entry?.binary ?? status?.path;
  if (!binary || mode !== "approval_required") throw new Error("Kiro is unavailable for this permission mode");
  const env = { ...process.env, ...entry?.env };
  const nativeStateKey = kiroStateKey(env);
  if (config.resume && config.expectedSession && config.expectedSession.state !== nativeStateKey) throw new NativeSessionMissing();
  const state = entry?.state ?? (fallbackState ??= openKiroState({ cacheDirectory: null }));
  const { state: _state, env: _env, ...rest } = entry ?? {};
  return openKiroAdapter({
    ...config, ...rest, binary, env, state, nativeStateKey,
    ...(status && { discoveredVersion: status.version }),
  });
}
