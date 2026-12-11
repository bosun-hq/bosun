// How a runtime CLI is installed and updated (protocol §5.16): the shapes and the route constructors. Each runtime's own
// rows, one per route Bosun recognises, are its descriptor's `update`. A leaf module, so the descriptors may import it.

/** A vendor standalone-installer layout, both paths relative to the home directory. */
export interface NativeLayout {
  launcher: string;
  /** The directory the launcher resolves into; the launcher itself when the CLI is one file. */
  versions?: string;
}

export interface UpdateSource {
  kind: "native" | "npm_global" | "homebrew" | "app_bundle";
  artifact: { npm: string } | { cask: string } | { formula: string } | { native: NativeLayout; verified: boolean } | { bundle: string };
  /** Fixed by the route; unique per (runtime, kind, channel). */
  channel: "latest" | "stable" | null;
  lookup: "npm_dist_tags" | "homebrew_api" | "none";
  /** The shown command installs exactly the offer. */
  pinnable: boolean;
}

export interface RuntimeUpdateFields {
  updates: readonly UpdateSource[];
  /** What Bosun already sets on its own launches. */
  selfUpdateOff?: { env: Record<string, string> };
  /** Vendor "disable all updates" variables, read from the writer's environment. */
  updatesDisabledEnv?: readonly string[];
  /** The vendor's install and update documentation. */
  docs?: string;
  version: { minimum?: string; exactTested?: readonly string[] };
  /** The writer can quarantine its versions: without those records nothing is offered. */
  quarantines?: boolean;
}

export const npm = (name: string): UpdateSource =>
  ({ kind: "npm_global", artifact: { npm: name }, channel: "latest", lookup: "npm_dist_tags", pinnable: true });
export const cask = (token: string, channel: "latest" | "stable"): UpdateSource =>
  ({ kind: "homebrew", artifact: { cask: token }, channel, lookup: "homebrew_api", pinnable: false });
/** A native layout stays documentation-only until it is confirmed on a real machine. */
export const native = (layout: NativeLayout, verified: boolean): UpdateSource =>
  ({ kind: "native", artifact: { native: layout, verified }, channel: null, lookup: "none", pinnable: false });
export const bundle = (path: string): UpdateSource =>
  ({ kind: "app_bundle", artifact: { bundle: path }, channel: null, lookup: "none", pinnable: false });
