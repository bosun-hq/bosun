// How each runtime CLI is installed and updated (protocol §5.16): one row per route Bosun recognises.
// moves to RuntimeDescriptor (runtime-catalog §8.1)
import { RUNTIME_IDS } from "@bosun/identity";
import { AGY_MINIMUM_VERSION } from "../adapters/agy/versions.ts";
import { CODEX_APP_BINARY, DSH_APP_BINARY } from "../runtimes.ts";

export type RuntimeId = typeof RUNTIME_IDS[number];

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
}

const npm = (name: string): UpdateSource =>
  ({ kind: "npm_global", artifact: { npm: name }, channel: "latest", lookup: "npm_dist_tags", pinnable: true });
const cask = (token: string, channel: "latest" | "stable"): UpdateSource =>
  ({ kind: "homebrew", artifact: { cask: token }, channel, lookup: "homebrew_api", pinnable: false });
/** A native layout stays documentation-only until it is confirmed on a real machine. */
const native = (layout: NativeLayout, verified: boolean): UpdateSource =>
  ({ kind: "native", artifact: { native: layout, verified }, channel: null, lookup: "none", pinnable: false });
const bundle = (path: string): UpdateSource =>
  ({ kind: "app_bundle", artifact: { bundle: path }, channel: null, lookup: "none", pinnable: false });

export const RUNTIME_UPDATE_FIELDS: Record<RuntimeId, RuntimeUpdateFields> = {
  claude: {
    updates: [
      native({ launcher: ".local/bin/claude", versions: ".local/share/claude/versions" }, false),
      npm("@anthropic-ai/claude-code"),
      cask("claude-code", "stable"),
      cask("claude-code@latest", "latest"),
    ],
    updatesDisabledEnv: ["DISABLE_UPDATES"],
    docs: "https://code.claude.com/docs/en/setup",
    version: {},
  },
  codex: {
    updates: [npm("@openai/codex"), cask("codex", "latest"), bundle(CODEX_APP_BINARY)],
    // No `docs` until the vendor's install page for this CLI is confirmed.
    version: {},
  },
  dsh: {
    updates: [bundle(DSH_APP_BINARY)],
    version: {},
  },
  agy: {
    updates: [native({ launcher: ".local/bin/agy" }, false), cask("antigravity-cli", "latest")],
    selfUpdateOff: { env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } },
    docs: "https://antigravity.google/docs/cli/install",
    version: { minimum: AGY_MINIMUM_VERSION },
  },
};
