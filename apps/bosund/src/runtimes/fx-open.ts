// Opens the fx CLI adapter for one thread (descriptor: `fx.ts`).
import { fxStateKey, openFxAdapter, openFxState } from "../adapters/fx/adapter.ts";
import { NativeSessionMissing } from "../adapters/types.ts";
import type { OpenContext } from "./registry.ts";

let fallbackState: ReturnType<typeof openFxState> | undefined;

export async function openFx({ config, mode, options: opts, status: statusOf }: OpenContext) {
  const entry = opts.managedAcp?.fx;
  const status = await statusOf();
  const binary = entry?.binary ?? status?.path;
  if (!binary || mode !== "approval_required") throw new Error("fx is unavailable for this permission mode");
  const env = { ...process.env, ...entry?.env };
  const nativeStateKey = fxStateKey(env);
  if (config.resume && config.expectedSession && config.expectedSession.state !== nativeStateKey) throw new NativeSessionMissing();
  const state = entry?.state ?? (fallbackState ??= openFxState({ cacheDirectory: null }));
  const { state: _state, env: _env, ...rest } = entry ?? {};
  return openFxAdapter({
    ...config, ...rest, binary, env, state, nativeStateKey,
    ...(status && { discoveredVersion: status.version }),
  });
}
