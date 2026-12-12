// Opens the native OpenCode HTTP/SSE adapter (`opencode serve`) for one thread (descriptor: `opencode.ts`).
import { openOpencodeAdapter, opencodeStateKey } from "../adapters/opencode/adapter.ts";
import { NativeSessionMissing } from "../adapters/types.ts";
import type { OpenContext } from "./registry.ts";

export async function openOpencode({ config, mode, options: opts, status: statusOf }: OpenContext) {
  const entry = opts.opencode;
  const status = await statusOf();
  const binary = entry?.binary ?? status?.path;
  if (!binary || mode !== "approval_required") throw new Error("OpenCode is unavailable for this permission mode");
  const env = { ...process.env, ...entry?.env };
  const nativeStateKey = opencodeStateKey(env);
  if (config.resume && config.expectedSession && config.expectedSession.state !== nativeStateKey) throw new NativeSessionMissing();
  return openOpencodeAdapter({ ...config, ...entry, binary, env, nativeStateKey });
}
