// Runtime configuration warnings as a Codex writer reports them (a `notice` record, level warning, code `configWarning`): the shape of
// the texts is the runtime's own, the names are made up. The paths are under the fake Mac mini's reported home directory
// (`/Users/demo`, data/fixtures.ts), so the group shows them as ~. Used by the test hosts of the thread page (a run of warnings at the end of
// the thread), never by a production path.
import { timelineItem } from "../src/data/record-view";
import type { TimelineItem } from "../src/data/types";

/** Reported once per thread start and again per turn: two records, one line with a count of 2. */
export const KEY_IGNORED = "user (/Users/demo/.codex/config.toml): `features.legacy_flag` is ignored.";
export const SEVERAL_KEYS = "Codex is ignoring 2 unrecognized configuration settings. Check for typos or deprecated settings. " +
  "user (/Users/demo/.codex/config.toml): `features.experimental_use_rmcp_client` is ignored. " +
  "user (/Users/demo/.codex/config.toml): `features.suppress_unstable_features_warning` is ignored.";
export const UNSTABLE = "Under-development features enabled: chronicle. Under-development features are incomplete and may behave unpredictably. " +
  "To suppress this warning, set `suppress_unstable_features_warning = true` in /Users/demo/.codex/config.toml.";
/** More than eight lines at the phone's width. */
export const LONG = "Failed to read the project configuration because the file is not valid TOML. " +
  "The parser stopped at line 14, column 3 of /Users/demo/work/pay-gateway/.codex/config.toml and reported an unexpected key in the table profiles.default, " +
  "so every setting after it was skipped and the defaults were used instead. Fix the key or remove the table, then start the thread again. " +
  "Your user configuration at /Users/demo/.codex/config.toml loaded normally.";

const warning = (item: string, text: string): TimelineItem =>
  timelineItem({ item, kind: "notice", status: "completed", ts: 1, data: { level: "warning", code: "configWarning", text } } as never)!;

export const WARNING_ITEMS: TimelineItem[] = [
  warning("itm_cw1", KEY_IGNORED),
  warning("itm_cw2", KEY_IGNORED),
  warning("itm_cw3", UNSTABLE),
  warning("itm_cw4", SEVERAL_KEYS),
  warning("itm_cw5", LONG),
];

/** The id of the group they fold into. */
export const WARNING_GROUP = "warnings:itm_cw1";

/** A thread's timeline with the warnings at its end (the list opens there). */
export const withWarnings = (_thread: string, items: TimelineItem[]): TimelineItem[] => [...items, ...WARNING_ITEMS];
