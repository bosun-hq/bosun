// Opens the Cursor Agent CLI adapter for one thread (descriptor: `cursor.ts`).
import { cursorStateKey, openCursorAdapter, openCursorState } from "../adapters/cursor/adapter.ts";
import { NativeSessionMissing } from "../adapters/types.ts";
import type { OpenContext } from "./registry.ts";

let fallbackState: ReturnType<typeof openCursorState> | undefined;

export async function openCursor({ config, mode, options: opts, status: statusOf }: OpenContext) {
  const entry = opts.managedAcp?.cursor;
  const status = await statusOf();
  const binary = entry?.binary ?? status?.path;
  if (!binary || mode !== "approval_required") throw new Error("Cursor is unavailable for this permission mode");
  const env = { ...process.env, ...entry?.env };
  const nativeStateKey = cursorStateKey(env);
  if (config.resume && config.expectedSession && config.expectedSession.state !== nativeStateKey) throw new NativeSessionMissing();
  const state = entry?.state ?? (fallbackState ??= openCursorState({ cacheDirectory: null }));
  const { state: _state, env: _env, ...rest } = entry ?? {};
  return openCursorAdapter({
    ...config, ...rest, binary, env, state, nativeStateKey,
    ...(status && { discoveredVersion: status.version }),
  });
}
