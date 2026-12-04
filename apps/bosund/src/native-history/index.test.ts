import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readNativeHistory } from "./index.ts";

test("reads only visible completed messages from a Codex 0.172.0 rollout", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-native-history-"));
  const codexHome = join(home, "codex");
  const dir = join(codexHome, "sessions", "2026", "11", "23");
  const path = join(dir, "rollout-fixture.jsonl");
  const ts = Date.parse("2026-11-23T00:00:00.000Z");
  try {
    await mkdir(dir, { recursive: true });
    await Bun.write(path, Bun.file(join(import.meta.dir, "fixtures", "codex-0.172.0.jsonl")));
    await utimes(path, ts / 1_000, ts / 1_000);
    const sessions = [];
    for await (const session of readNativeHistory({
      env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: codexHome },
      now: ts + 12 * 60_000,
    })) sessions.push(session);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      source: "codex", sessionId: "fixture-session", cwd: "/fixture/project", model: "fixture-model",
      createdAt: ts, updatedAt: ts, sourceLength: 8,
    });
    expect(sessions[0]?.messages).toEqual([
      { sourceIndex: 4, role: "user", text: "Show the fixture summary.", ts: ts + 2_000 },
      { sourceIndex: 7, role: "assistant", text: "Fixture summary.", ts: ts + 5_000 },
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("reads recent native sessions in transcript order and skips non-transcript records", async () => {
  const home = await mkdtemp(join(tmpdir(), "bosun-native-history-"));
  const timestamp = "2026-11-23T00:00:00.000Z";
  const ts = Date.parse(timestamp);
  const claudeDir = join(home, ".claude", "projects", "work");
  const codexHome = join(home, "codex-fixture");
  const codexDir = join(codexHome, "sessions", "2026", "11", "23");
  const inheritedClaude = join(home, "other-claude-profile");
  const fixture = async (path: string, records: unknown[], time = ts) => {
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(path, records.map(record => JSON.stringify(record)).join("\n") + "\n");
    await utimes(path, time / 1_000, time / 1_000);
  };
  const claude = (type: "user" | "assistant", content: unknown, extra = {}) => ({
    type, sessionId: "claude-session", cwd: "/fixture/work", timestamp,
    message: { role: type, content, ...(type === "assistant" ? { model: "fixture-model" } : {}) },
    ...extra,
  });
  const codex = (type: string, payload: unknown) => ({ type, timestamp, payload });
  try {
    await fixture(join(claudeDir, "recent.jsonl"), [
      claude("user", "Request"),
      claude("assistant", [
        { type: "text", text: "Reply" },
        { type: "thinking", thinking: "hidden" },
        { type: "tool_use", name: "hidden" },
      ]),
      claude("user", "sidechain", { isSidechain: true }),
      claude("user", "oversized".repeat(4_000)),
      claude("user", "invalid text \uD800"),
      claude("user", "different session", { sessionId: "unexpected" }),
    ]);
    await fixture(join(claudeDir, "malformed.jsonl"), [
      claude("user", "Invalid source identifier", { sessionId: "invalid\uD800" }),
    ], ts + 1_000);
    await fixture(join(claudeDir, "old.jsonl"), [
      claude("user", "Old", { sessionId: "old" }),
    ], ts - 31 * 24 * 60 * 60 * 1_000);
    await fixture(join(claudeDir, "active.jsonl"), [
      claude("user", "Active", { sessionId: "active" }),
    ], ts + 11 * 60_000);
    const outside = join(home, "not-a-transcript.jsonl");
    await fixture(outside, [claude("user", "Outside", { sessionId: "outside" })]);
    await symlink(outside, join(claudeDir, "linked.jsonl"));
    await fixture(join(inheritedClaude, "projects", "work", "other.jsonl"), [
      claude("user", "Different profile", { sessionId: "other-profile" }),
    ]);
    await fixture(join(codexDir, "rollout-recent.jsonl"), [
      codex("session_meta", { id: "codex-session", cwd: "/fixture/codex", timestamp }),
      codex("turn_context", { model: "fixture-codex" }),
      codex("event_msg", { type: "user_message", message: "Question" }),
      codex("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "injected context" }] }),
      codex("event_msg", { type: "agent_message", message: "Answer" }),
    ]);
    const sessions = [];
    const counts = { skipped: 0, errors: 0 };
    const env = { HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: inheritedClaude };
    for await (const session of readNativeHistory({ env, now: ts + 12 * 60_000, counts })) sessions.push(session);
    expect(counts).toEqual({ skipped: 2, errors: 1 });
    expect(sessions).toMatchObject([
      {
        source: "claude", sessionId: "claude-session", cwd: "/fixture/work", model: "fixture-model",
        createdAt: ts, updatedAt: ts, messages: [
          { sourceIndex: 1, role: "user", text: "Request", ts },
          { sourceIndex: 2, role: "assistant", text: "Reply", ts },
        ],
      },
      {
        source: "codex", sessionId: "codex-session", cwd: "/fixture/codex", model: "fixture-codex",
        createdAt: ts, updatedAt: ts, messages: [
          { sourceIndex: 3, role: "user", text: "Question", ts },
          { sourceIndex: 5, role: "assistant", text: "Answer", ts },
        ],
      },
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
