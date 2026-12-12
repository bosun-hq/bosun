// Opens the OpenCode CLI adapter for one thread (descriptor: `opencode.ts`).
import { openOpencodeAdapter, openOpencodeState, opencodeStateKey } from "../adapters/opencode/adapter.ts";
import { NativeSessionMissing } from "../adapters/types.ts";
import type { OpenContext } from "./registry.ts";

let fallbackState: ReturnType<typeof openOpencodeState> | undefined;

export async function openOpencode({ config, mode, options: opts, status: statusOf }: OpenContext) {
  const entry = opts.managedAcp?.opencode;
  const status = await statusOf();
  const binary = entry?.binary ?? status?.path;
  if (!binary || mode !== "approval_required") throw new Error("OpenCode is unavailable for this permission mode");
  const env = { ...process.env, ...entry?.env };
  const nativeStateKey = opencodeStateKey(env);
  if (config.resume && config.expectedSession && config.expectedSession.state !== nativeStateKey) throw new NativeSessionMissing();
  const state = entry?.state ?? (fallbackState ??= openOpencodeState({ cacheDirectory: null }));
  const { state: _state, env: _env, ...rest } = entry ?? {};
  return openOpencodeAdapter({
    ...config, ...rest, binary, env, state, nativeStateKey,
    ...(status && { discoveredVersion: status.version }),
  });
}
