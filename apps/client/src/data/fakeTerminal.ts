// A scripted terminal transport for the demo source and tests: a tiny shell that echoes what is
// typed, answers a few commands and keeps its output so a re-attach replays it from any offset.
// It stands in for the signed relay transport (draft #349) until that exists.
import type {
  TerminalErrorCode, TerminalExit, TerminalHandle, TerminalLinkState, TerminalOpenRequest, TerminalTransport, Unsubscribe,
} from "./terminal";

const PROMPT = "\u001b[32mdemo\u001b[0m@demo-mac \u001b[34m~/work/pay-gateway\u001b[0m \u001b[33m(main)\u001b[0m> ";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const reply = (command: string): string => {
  const [name = "", ...rest] = command.trim().split(/\s+/);
  switch (name) {
    case "": return "";
    case "echo": return `${rest.join(" ")}\r\n`;
    case "pwd": return "/Users/demo/work/pay-gateway\r\n";
    case "git": return rest[0] === "status" ? " M src/auth/callback.ts\r\n?? test/callback.test.ts\r\n" : "";
    default: return `fish: Unknown command: ${name}\r\n`;
  }
};

type Listeners<T extends unknown[]> = Set<(...args: T) => void>;
const subscribe = <T extends unknown[]>(set: Listeners<T>, callback: (...args: T) => void): Unsubscribe => {
  set.add(callback);
  return () => void set.delete(callback);
};

export function createFakeTerminalTransport(): TerminalTransport {
  return {
    open(_request: TerminalOpenRequest): TerminalHandle {
      let history = encoder.encode(PROMPT);
      let line = "";
      let attached = false;
      let closed = false;
      const output: Listeners<[Uint8Array, number]> = new Set();
      const gap: Listeners<[number, number]> = new Set();
      const exit: Listeners<[TerminalExit]> = new Set();
      const state: Listeners<[TerminalLinkState]> = new Set();
      const error: Listeners<[TerminalErrorCode]> = new Set();
      const emit = (bytes: Uint8Array) => {
        const offset = history.length;
        const next = new Uint8Array(offset + bytes.length);
        next.set(history);
        next.set(bytes, offset);
        history = next;
        if (attached) for (const callback of output) callback(bytes, offset);
      };
      const attach = (after: number) => {
        attached = true;
        queueMicrotask(() => {
          if (closed || !attached) return;
          for (const callback of state) callback("live");
          if (after < history.length) for (const callback of output) callback(history.slice(after), after);
        });
      };
      attach(0);
      return {
        attach,
        detach: () => { attached = false; },
        close: () => {
          closed = true;
          attached = false;
        },
        input: (bytes) => {
          if (closed || !attached) return false;
          for (const char of decoder.decode(bytes)) {
            if (char === "\r") {
              emit(encoder.encode(`\r\n${reply(line)}${PROMPT}`));
              line = "";
            } else if (char === "\u007f") {
              if (line) {
                line = line.slice(0, -1);
                emit(encoder.encode("\b \b"));
              }
            } else if (char >= " ") {
              line += char;
              emit(encoder.encode(char));
            }
          }
          return true;
        },
        resize: () => {},
        onOutput: (callback) => subscribe(output, callback),
        onGap: (callback) => subscribe(gap, callback),
        onExit: (callback) => subscribe(exit, callback),
        onState: (callback) => subscribe(state, callback),
        onError: (callback) => subscribe(error, callback),
      };
    },
  };
}
