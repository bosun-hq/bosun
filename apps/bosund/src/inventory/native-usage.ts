// Completed native requests, independent of the current login or quota probe.
// V1 active runtimes are Claude Code, Codex, and Antigravity:
// - Claude Code and Codex usage is scanned from their documented JSONL session logs in `UsageStore`.
// - Antigravity private SQLite/protobuf databases (`~/.gemini/*/conversations/*.db`) and OAuth
//   credential files are strictly off-limits (Antigravity CLI compliance).
// - Hidden runtimes (OpenCode, Grok) are disabled in V1.
import type { UsageHourRow, UsageRow } from "./types.ts";

export interface NativeUsageSources {}

export class NativeUsage {
  days: UsageRow[] = [];
  hours: UsageHourRow[] = [];

  async scan(_sources: NativeUsageSources, _dayOf: (ts: number) => string, _strict = false): Promise<void> {
    this.days = [];
    this.hours = [];
  }
}
