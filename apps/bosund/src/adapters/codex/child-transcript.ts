import { progressTerminal, type ItemStatus, type ProgressTerminal, type RecordBody } from "@bosun/protocol";
import type { AdapterSink } from "../types.ts";
import { commandOutput, fileChanges, id, itemStatus, nativeCommand, string } from "./records.ts";
import { object, type JsonObject, type RpcEvent } from "./rpc.ts";

type TextStream = { idx: number; text: string };
const checkpointMs = 2_000;
const maxTextChars = 64 * 1024;

/** Only the child turn's own notifications are used. A native history read can include forked parent turns. */
export class ChildTranscript {
  private turn: string | undefined;
  private outcome: ProgressTerminal | undefined;
  private readonly streams = new Map<string, TextStream>();
  private readonly thoughts = new Map<string, JsonObject>();
  private readonly completed = new Set<string>();
  private checkpoint: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly child: string,
    private readonly root: string,
    private readonly sink: Pick<AdapterSink, "record" | "frame">,
    private readonly now: () => number,
  ) {}

  get activeTurn() { return this.turn; }
  get terminalStatus() { return this.outcome; }

  receive({ method, params }: RpcEvent): boolean {
    if (params.threadId !== this.child) return false;
    if (method === "turn/started" || method === "turn/completed") {
      const turn = object(params.turn);
      const nativeTurn = id(turn?.id);
      if (!nativeTurn || turn?.rootTurnId !== this.root || (this.turn && nativeTurn !== this.turn)) return false;
      if (method === "turn/started") {
        this.turn = nativeTurn;
        return false;
      }
      const status = itemStatus(turn.status, "running");
      if (!progressTerminal(status)) return false;
      this.turn = nativeTurn;
      this.outcome = status;
      for (const raw of Array.isArray(turn.items) ? turn.items : []) this.item(object(raw), true);
      for (const [key, { text }] of this.streams) this.write(key, "assistant_message", status, { text });
      for (const [key, data] of this.thoughts) this.write(key, "reasoning", status, data);
      this.thoughts.clear();
      return true;
    }
    if (!this.turn || params.turnId !== this.turn) return false;
    if (method === "item/agentMessage/delta") {
      const key = id(params.itemId);
      const delta = string(params.delta);
      if (key && delta && !this.completed.has(key)) this.delta(key, delta);
    } else if (method === "item/started" || method === "item/completed") {
      this.item(object(params.item), method === "item/completed");
    }
    return false;
  }

  close() {
    clearTimeout(this.checkpoint);
    this.streams.clear();
    this.thoughts.clear();
  }

  private delta(key: string, delta: string) {
    const stream = this.streams.get(key) ?? { idx: 0, text: "" };
    if (stream.text.length + delta.length > maxTextChars) return;
    this.streams.set(key, stream);
    stream.text += delta;
    this.sink.frame({ kind: "delta", item: "codex:" + key, part: "text", idx: stream.idx++, text: delta });
    this.checkpoint ??= setTimeout(() => {
      this.checkpoint = undefined;
      try {
        for (const [key, { text }] of this.streams) this.write(key, "assistant_message", "running", { text });
      } catch {
        // A blocked writer can still receive the canonical completion if its key becomes available.
      }
    }, checkpointMs);
    this.checkpoint.unref();
  }

  private item(item: JsonObject | undefined, completed: boolean) {
    const key = id(item?.id);
    if (!item || !key || this.completed.has(key)) return;
    const status = itemStatus(item.status, completed ? "completed" : "running");
    switch (item.type) {
      case "agentMessage":
        if (!completed) return;
        this.write(key, "assistant_message", status, { text: string(item.text) ?? "", phase: item.phase ?? null });
        this.streams.delete(key);
        break;
      case "reasoning": {
        const readable = (value: unknown) => Array.isArray(value)
          ? value.filter((part): part is string => typeof part === "string" && !!part.trim()) : [];
        const summary = readable(item.summary);
        const content = readable(item.content);
        const data = { summary, text: content.length ? content : null };
        if (!completed) {
          if (!this.thoughts.has(key)) {
            this.thoughts.set(key, data);
            this.write(key, "reasoning", "running", data);
          }
          return;
        }
        // The child uses the same delivery events as the primary Codex adapter.
        this.thoughts.delete(key);
        this.write(key, "reasoning", progressTerminal(status) ? status : "completed", data);
        break;
      }
      case "commandExecution":
        this.write(key, "command", status, { command: nativeCommand(item.command) ?? null, cwd: item.cwd ?? null,
          source: item.source ?? null, commandActions: item.commandActions ?? [], exitCode: item.exitCode ?? null,
          ...commandOutput(item.aggregatedOutput) });
        break;
      case "fileChange": {
        const changes = fileChanges(item.changes);
        if (changes) this.write(key, "file_change", status, { changes });
        break;
      }
      default: return;
    }
    if (completed) this.completed.add(key);
  }

  private write(key: string, kind: RecordBody["kind"], status: ItemStatus, data: JsonObject) {
    const turn = this.turn!;
    this.sink.record({ item: "codex:" + key, kind, status, ts: this.now(), run: "codex:" + turn,
      native: { provider: "codex", thread: this.child, turn, item: key }, data });
  }
}
