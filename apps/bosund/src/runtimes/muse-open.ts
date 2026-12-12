// Opens the Muse Code CLI adapter for one thread (descriptor: `muse.ts`).
import { museStateKey, openMuseAdapter, openMuseState } from "../adapters/muse/adapter.ts";
import { NativeSessionMissing } from "../adapters/types.ts";
import type { OpenContext } from "./registry.ts";

let fallbackState: ReturnType<typeof openMuseState> | undefined;

export async function openMuse({ config, mode, options: opts, status: statusOf }: OpenContext) {
  const entry = opts.managedAcp?.muse;
  const status = await statusOf();
  const binary = entry?.binary ?? status?.path;
  if (!binary || mode !== "approval_required") throw new Error("Muse Code is unavailable for this permission mode");
  const env = { ...process.env, ...entry?.env };
  const nativeStateKey = museStateKey(env);
  if (config.resume && config.expectedSession && config.expectedSession.state !== nativeStateKey) throw new NativeSessionMissing();
  const state = entry?.state ?? (fallbackState ??= openMuseState({ cacheDirectory: null }));
  const { state: _state, env: _env, ...rest } = entry ?? {};
  return openMuseAdapter({
    ...config, ...rest, binary, env, state, nativeStateKey,
    ...(status && { discoveredVersion: status.version }),
  });
}
