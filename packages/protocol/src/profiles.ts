// Native-mediated execution profiles (§5.3): a runtime that decides by itself which actions ask for permission runs
// only under a named profile that a client device signed for. The ids, their runtimes and the strict readers of every
// place a profile appears.
import { ProtocolError } from "./errors.ts";

/** Every profile id a reader recognizes. A recognized id is not necessarily one this release can execute. */
export const PROFILE_IDS = [
  "dsh_native_default",
  "agy_native_default",
  "cursor_native_default",
  "opencode_native_default",
  "grok_native_default",
  "kiro_native_default",
  "pi_native_default",
  "muse_native_default",
  "fx_native_default",
  "devin_native_default",
] as const;
export type ProfileId = typeof PROFILE_IDS[number];

/** The runtime each profile belongs to. */
export const PROFILE_RUNTIMES: Readonly<Record<ProfileId, string>> = {
  dsh_native_default: "dsh",
  agy_native_default: "agy",
  cursor_native_default: "cursor",
  opencode_native_default: "opencode",
  grok_native_default: "grok",
  kiro_native_default: "kiro",
  pi_native_default: "pi",
  muse_native_default: "muse",
  fx_native_default: "fx",
  devin_native_default: "devin",
};

/**
 * Profiles this release implements: a writer can execute them, a client can offer them. A writer still advertises a
 * profile only while its runtime is usable: `agy_native_default` needs an installed Antigravity CLI whose reported
 * version the writer lists as tested and has not quarantined (§10.5).
 */
export const IMPLEMENTED_PROFILES: readonly ProfileId[] = [
  "dsh_native_default",
  "agy_native_default",
  "cursor_native_default",
  "opencode_native_default",
  "grok_native_default",
  "kiro_native_default",
  "pi_native_default",
  "muse_native_default",
  "fx_native_default",
  "devin_native_default",
];

/** Profiles a subtask can run under (§§8.4, 8.6). */
export const CHILD_PROFILES: readonly ProfileId[] = [
  "dsh_native_default", "agy_native_default", "grok_native_default", "devin_native_default",
];

/** At most this many profile ids in a list: one per profile runtime, with room for later ones. */
export const MAX_PROFILE_LIST = 16;

export type HeaderProfile = { id: ProfileId; runtimeEpoch: number };

const fail = (message: string): never => { throw new ProtocolError("invalid", message); };
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isEpoch = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const SOURCE = /^[A-Za-z0-9_.:-]{1,128}$/;

export function isProfileId(value: unknown): value is ProfileId {
  return typeof value === "string" && (PROFILE_IDS as readonly string[]).includes(value);
}

export function isImplementedProfile(value: unknown): value is ProfileId {
  return isProfileId(value) && IMPLEMENTED_PROFILES.includes(value);
}

export function isChildProfile(value: unknown): value is ProfileId {
  return isProfileId(value) && CHILD_PROFILES.includes(value);
}

/** The runtime a profile belongs to, or `undefined` for an unknown id. */
export function profileRuntime(id: unknown): string | undefined {
  return isProfileId(id) ? PROFILE_RUNTIMES[id] : undefined;
}

/** The profile a runtime runs under, or `undefined` for a runtime that needs none. */
export function runtimeProfile(runtime: unknown): ProfileId | undefined {
  return PROFILE_IDS.find(id => PROFILE_RUNTIMES[id] === runtime);
}

/** A runtime that runs only under a profile. */
export function isProfileRuntime(runtime: unknown): boolean {
  return runtimeProfile(runtime) !== undefined;
}

/** A runtime that runs only under a profile, and whose profile this release implements. */
export function implementedProfileRuntime(runtime: unknown): boolean {
  const id = runtimeProfile(runtime);
  return id !== undefined && IMPLEMENTED_PROFILES.includes(id);
}

/**
 * Strict reader of the thread header's `profile: { id, runtimeEpoch }` (§3.3): exactly those two keys, a known id and a
 * non-negative integer epoch. Whether it authorizes the thread is `headerProfileState`.
 */
export function parseHeaderProfile(value: unknown): HeaderProfile {
  if (!isObject(value) || Object.keys(value).length !== 2 || !isProfileId(value.id) || !isEpoch(value.runtimeEpoch)) {
    return fail("invalid profile");
  }
  return { id: value.id, runtimeEpoch: value.runtimeEpoch };
}

export type HeaderProfileState =
  | { state: "absent" }
  | { state: "valid"; profile: HeaderProfile }
  /** Present but malformed, for another runtime, or recorded in an earlier runtime epoch. */
  | { state: "invalid" };

/**
 * A header profile is valid only when its id belongs to the header's runtime and its epoch equals the header's
 * `runtimeEpoch` (absent counts as 0). A switch raises the epoch, so a profile left by an earlier writer is never valid.
 */
export function headerProfileState(header: { runtime?: unknown; runtimeEpoch?: unknown; profile?: unknown }): HeaderProfileState {
  if (!Object.hasOwn(header, "profile") || header.profile === undefined) return { state: "absent" };
  let profile: HeaderProfile;
  try { profile = parseHeaderProfile(header.profile); } catch { return { state: "invalid" }; }
  const epoch = header.runtimeEpoch ?? 0;
  if (!isEpoch(epoch) || PROFILE_RUNTIMES[profile.id] !== header.runtime || profile.runtimeEpoch !== epoch) return { state: "invalid" };
  return { state: "valid", profile };
}

/**
 * A list of profile ids (inventory rows, policy rules): unique, at most `MAX_PROFILE_LIST`, each accepted by `known`.
 * There is no `"all"` form.
 */
export function parseProfileList(value: unknown, known: (id: ProfileId) => boolean = () => true): ProfileId[] {
  if (!Array.isArray(value) || value.length > MAX_PROFILE_LIST || new Set(value).size !== value.length) return fail("invalid profile list");
  return value.map(id => isProfileId(id) && known(id) ? id : fail("invalid profile id"));
}

/** A task policy rule's `profiles` (§8.6): subtask profile ids only. An absent field reads as an empty list. */
export function parsePolicyProfiles(value: unknown): ProfileId[] {
  return value === undefined ? [] : parseProfileList(value, isChildProfile);
}

/**
 * The inventory row's `profiles` (§11.5) as an old-tolerant reader keeps it: only ids known for that row's runtime, and
 * nothing at all when the value is not a list. Returns `undefined` when no known profile remains.
 */
export function readRuntimeProfiles(runtime: string, value: unknown): ProfileId[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_PROFILE_LIST) return undefined;
  const ids = [...new Set(value)].filter((id): id is ProfileId => isProfileId(id) && PROFILE_RUNTIMES[id] === runtime);
  return ids.length ? ids : undefined;
}

export type TaskProfilePolicy = {
  revision: number;
  default: ProfileId[];
  peers: { source: string; profiles: ProfileId[] }[];
};

/**
 * Strict reader of the discovery field `taskProfilePolicy` (§11.5): closed, peers sorted by source without repeats, and
 * every id a subtask profile. Returns `undefined` for anything else, so a malformed value grants nothing.
 */
export function readTaskProfilePolicy(value: unknown): TaskProfilePolicy | undefined {
  try {
    if (!isObject(value) || Object.keys(value).length !== 3 || !isEpoch(value.revision) || !Array.isArray(value.peers) ||
        value.peers.length > 512) return undefined;
    const peers = value.peers.map(peer => {
      if (!isObject(peer) || Object.keys(peer).length !== 2 || typeof peer.source !== "string" || !SOURCE.test(peer.source)) {
        return fail("invalid peer");
      }
      return { source: peer.source, profiles: parseProfileList(peer.profiles, isChildProfile) };
    });
    for (let i = 1; i < peers.length; i++) if (!(peers[i - 1]!.source < peers[i]!.source)) return undefined;
    return { revision: value.revision, default: parseProfileList(value.default, isChildProfile), peers };
  } catch {
    return undefined;
  }
}

/** The optional `profile` of a `task_request` record (§8.6): a subtask profile whose runtime is the request's. */
export function parseTaskRequestProfile(runtime: unknown, value: unknown): ProfileId {
  return isChildProfile(value) && PROFILE_RUNTIMES[value] === runtime ? value : fail("invalid task request profile");
}
