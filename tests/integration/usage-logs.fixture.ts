// What the scripted agents write into their own logs, in the shape of Codex 0.177.4, Claude Code 2.1 and Antigravity 1.5.
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** A prompt with this text leaves usage behind. */
export const USES_TOKENS = "记用量";

const rows = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);
const append = (file: string, lines: object[]) => {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
};

/** One request of 1,050 tokens, which the file names twice. */
export function codexTurn(codexHome: string, thread: string, turn: string): void {
  const now = new Date().toISOString();
  const file = join(codexHome, "sessions", ...now.slice(0, 10).split("-"), `rollout-${thread}.jsonl`);
  const before = rows(file).filter(line => line.includes("token_count")).length;
  const count = (n: number) => ({
    input_tokens: 1000 * n, cached_input_tokens: 600 * n, cache_write_input_tokens: 0, output_tokens: 50 * n, reasoning_output_tokens: 10 * n, total_tokens: 1050 * n,
  });
  const model = "gpt-6.2-sol";
  append(file, [
    ...(before ? [] : [{ type: "session_meta", payload: { session_id: thread, id: thread, cwd: "/", source: "vscode", model_provider: "openai" } }]),
    { type: "turn_context", payload: { turn_id: turn, cwd: "/", model } },
    { type: "token_usage_record", payload: { thread_id: thread, turn_id: turn, model, usage: count(1), turn_token_usage: count(1), thread_token_usage: count(before + 1) } },
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: count(before + 1), last_token_usage: count(1) }, rate_limits: null } },
  ].map(line => ({ timestamp: now, ...line })));
}

/** One message of 640 tokens in two blocks, and the first block is written before all output is counted. */
export function claudeTurn(claudeHome: string, session: string): void {
  const id = `msg_${crypto.randomUUID()}`;
  append(join(claudeHome, "projects/-work", `${session}.jsonl`), [2, 40].map(output_tokens => ({
    type: "assistant", sessionId: session, cwd: "/work", timestamp: new Date().toISOString(), requestId: `req_${id}`,
    message: { id, model: "claude-opus-5-5", usage: {
      input_tokens: 100, cache_read_input_tokens: 300, cache_creation_input_tokens: 200,
      cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 0 }, output_tokens,
    } },
  })));
}

/** One step of 530 tokens, 200 of them cached. */
export function agyTurn(home: string, session: string): void {
  const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) | 128, ...varint(Math.floor(n / 128))]);
  const number = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
  const bytes = (field: number, value: number[]) => [...varint(field * 8 + 2), ...varint(value.length), ...value];
  const text = (value: string) => [...new TextEncoder().encode(value)];
  const request = crypto.randomUUID();
  const step = [
    ...bytes(1, number(1, Math.floor(Date.now() / 1000))),
    ...bytes(9, [...number(2, 300), ...number(3, 30), ...number(5, 200), ...bytes(7, text(request))]),
  ];
  const model = bytes(1, [...bytes(4, bytes(7, text(request))), ...bytes(19, text("gemini-4-neon"))]);
  const folder = join(home, ".gemini/antigravity-cli/conversations");
  mkdirSync(folder, { recursive: true });
  const db = new Database(join(folder, `${session}.db`));
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE IF NOT EXISTS steps (metadata BLOB)");
  db.run("CREATE TABLE IF NOT EXISTS gen_metadata (data BLOB)");
  db.query("INSERT INTO steps VALUES (?)").run(new Uint8Array(step));
  db.query("INSERT INTO gen_metadata VALUES (?)").run(new Uint8Array(model));
  db.close();
}
