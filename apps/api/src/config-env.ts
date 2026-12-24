import { readSecretFile } from "./secret-file.ts";

export type EnvMap = Record<string, string | undefined>;

/**
 * Resolves a primary `BOSUN_API_*` setting with compatibility fallback to its
 * non-gateway `BOSUN_ACCOUNT_*` counterpart. Rejects conflicting values without
 * revealing any setting values in diagnostics.
 */
export function envSetting(env: EnvMap, primary: string, legacy: string): string | undefined {
  const next = env[primary];
  const compat = env[legacy];
  if (next !== undefined && compat !== undefined && next !== compat) {
    throw new Error(`Conflicting settings for ${primary} and ${legacy}; set only ${primary}`);
  }
  return next ?? compat;
}

/**
 * Resolves a secret-file path from `primary` (`BOSUN_API_*`) or `legacy`
 * (`BOSUN_ACCOUNT_*`), rejecting conflicting paths before reading.
 */
export async function readSecretSetting(
  primary: string,
  legacy: string,
  exact = false,
  env: EnvMap = Bun.env,
): Promise<string | undefined> {
  const next = env[primary];
  const compat = env[legacy];
  if (next !== undefined && compat !== undefined && next !== compat) {
    throw new Error(`Conflicting settings for ${primary} and ${legacy}; set only ${primary}`);
  }
  if (next !== undefined) return readSecretFile(primary, exact, env);
  if (compat !== undefined) return readSecretFile(legacy, exact, env);
  return undefined;
}
