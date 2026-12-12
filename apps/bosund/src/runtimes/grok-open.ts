// Opens the Grok Build CLI adapter for one thread (descriptor: `grok.ts`).
import { grokStateKey, openGrokAdapter, openGrokState } from "../adapters/grok/adapter.ts";
import { NativeSessionMissing } from "../adapters/types.ts";
import type { OpenContext } from "./registry.ts";

let fallbackState: ReturnType<typeof openGrokState> | undefined;

export async function openGrok({ config, mode, options: opts, status: statusOf }: OpenContext) {
  const entry = opts.managedAcp?.grok;
  const status = await statusOf();
  const binary = entry?.binary ?? status?.path;
  if (!binary || mode !== "approval_required") throw new Error("Grok is unavailable for this permission mode");
  const env = { ...process.env, ...entry?.env };
  const nativeStateKey = grokStateKey(env);
  if (config.resume && config.expectedSession && config.expectedSession.state !== nativeStateKey) throw new NativeSessionMissing();
  const state = entry?.state ?? (fallbackState ??= openGrokState({ cacheDirectory: null }));
  const { state: _state, env: _env, ...rest } = entry ?? {};
  return openGrokAdapter({
    ...config, ...rest, binary, env, state, nativeStateKey,
    ...(status && { discoveredVersion: status.version }),
  });
}
