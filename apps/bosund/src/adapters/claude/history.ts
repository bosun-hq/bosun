import { getSessionInfo, getSessionMessages, type SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { type Env, userHome } from "../../config.ts";
import { parseClaudeLine, type ClaudeFileContext } from "../../inventory/log-parsers.ts";
import { claudeStateHome } from "./launch.ts";

export interface HistoryJob {
  kind: "exists" | "messages" | "identity";
  session: string;
  cwd: string;
}

export async function readLocalHistory({ kind, session, cwd }: HistoryJob) {
  if (kind === "exists") return !!await getSessionInfo(session, { dir: cwd });
  if (kind === "messages") return getSessionMessages(session, { dir: cwd });

  // An unscoped lookup prevents the SDK from filling in an absent transcript cwd from the query.
  const info = await getSessionInfo(session);
  if (!info?.cwd || !isAbsolute(info.cwd) || await realpath(info.cwd) !== await realpath(cwd)) return false;
  const [message] = await getSessionMessages(session, { dir: cwd, limit: 1 });
  return message?.session_id === session;
}

function historyEnv(env: Env): Record<string, string> {
  const { CLAUDE_CONFIG_DIR, CLAUDE_CODE_PROJECT_DIR_NAME } = env;
  return {
    HOME: userHome(env),
    ...(CLAUDE_CONFIG_DIR !== undefined && { CLAUDE_CONFIG_DIR }),
    ...(CLAUDE_CODE_PROJECT_DIR_NAME !== undefined && { CLAUDE_CODE_PROJECT_DIR_NAME }),
  };
}

export function readClaudeHistory(env: Env, job: HistoryJob & { kind: "exists" | "identity" }): Promise<boolean>;
export function readClaudeHistory(env: Env, job: HistoryJob & { kind: "messages" }): Promise<SessionMessage[]>;
export async function readClaudeHistory(env: Env, job: HistoryJob): Promise<boolean | SessionMessage[]> {
  const lookup = historyEnv(env);
  const local = historyEnv(process.env);
  if (lookup.HOME === local.HOME && lookup.CLAUDE_CONFIG_DIR === local.CLAUDE_CONFIG_DIR &&
      lookup.CLAUDE_CODE_PROJECT_DIR_NAME === local.CLAUDE_CODE_PROJECT_DIR_NAME) return readLocalHistory(job);

  // The SDK reads process.env, and treats an empty config directory differently from an unset one.
  const entry = import.meta.dir.startsWith("/$bunfs/") ? "./adapters/claude/history-worker.js" : "./history-worker.ts";
  const worker = new Worker(new URL(entry, import.meta.url), {
    // Bun's native homedir can still see the process-level HOME inside a worker.
    env: { ...lookup, CLAUDE_CONFIG_DIR: lookup.CLAUDE_CONFIG_DIR ?? claudeStateHome(env) },
  });
  try {
    return await new Promise((resolve, reject) => {
      const failed = () => reject(new Error("Unable to read Claude session history"));
      worker.addEventListener("message", ({ data }: MessageEvent<boolean | SessionMessage[] | null>) => {
        if (data === null) failed();
        else resolve(data);
      }, { once: true });
      worker.addEventListener("error", failed, { once: true });
      worker.addEventListener("close", failed, { once: true });
      worker.postMessage(job);
    });
  } finally {
    worker.terminate();
  }
}

function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** Legacy repair requires a single transcript in the launch store and none in the recorded store. */
async function findTranscripts(state: string, session: string, stopAt: number): Promise<string[]> {
  const projects = join(state.normalize("NFC"), "projects");
  const entries = await readdir(projects, { withFileTypes: true }).catch(error => {
    if (missingFile(error)) return [];
    throw error;
  });
  const matches: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const path = join(projects, entry.name, `${session}.jsonl`);
    const exists = await lstat(path).then(() => true, error => {
      if (missingFile(error)) return false;
      throw error;
    });
    if (!exists) continue;
    matches.push(path);
    if (matches.length === stopAt) break;
  }
  return matches;
}

async function transcriptOwnerAgrees(path: string, session: string, account: string): Promise<boolean> {
  // Older transcripts may lack an owner row. Reject any recorded owner that contradicts the binding.
  const context: ClaudeFileContext = { account: null };
  const agrees = (line: string) => {
    if (!line.includes('"session-owner"')) return true;
    const { sessionOwner } = parseClaudeLine(line, context);
    return !sessionOwner || (sessionOwner.sessionId === session && sessionOwner.account === account);
  };
  let partial = "";
  for await (const chunk of Bun.file(path).stream().pipeThrough(new TextDecoderStream())) {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop()!;
    if (!lines.every(agrees)) return false;
  }
  return agrees(partial);
}

export async function provesLegacyHistory(env: Env, state: string, legacyState: string, session: string, cwd: string, account: string) {
  if (!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/iu.test(session)) return false;
  if ((await findTranscripts(legacyState, session, 1)).length) return false;
  const [transcript, duplicate] = await findTranscripts(state, session, 2);
  if (!transcript || duplicate) return false;
  const projects = join(await realpath(state.normalize("NFC")), "projects");
  const canonical = await realpath(transcript);
  // A redirected projects directory or transcript cannot establish profile ownership.
  return canonical.startsWith(projects + sep) && (await lstat(canonical)).isFile() &&
    await readClaudeHistory(env, { kind: "identity", session, cwd }) &&
    await transcriptOwnerAgrees(canonical, session, account) && await realpath(transcript) === canonical;
}
