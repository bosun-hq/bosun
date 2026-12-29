/** The page's side of the worker that recognizes speech. */
import { desktopHost } from "./desktopHost.ts";
import type { Heard, VoiceLanguageChoice } from "./engine.ts";
import type { VoiceAnswer, VoiceRequest } from "./worker.ts";

export interface Recognition {
  push(pcm: Float32Array): void;
  use(choice: VoiceLanguageChoice): void;
  /** The text of the whole recording. */
  finish(): Promise<string>;
  cancel(): void;
}

/** A model takes a second to read and some hundred megabytes of memory, so it stays for a while and not for good. */
const KEEP_MS = 2 * 60_000;

let worker: Worker | undefined;
let lastId = 0;
let unload: ReturnType<typeof setTimeout> | undefined;
let listener: { id: number; hear: (answer: VoiceAnswer) => void } | undefined;

/** Frees the memory. A recording that goes on fails. */
export function releaseRecognizer(): void {
  clearTimeout(unload);
  worker?.terminate();
  worker = undefined;
  const { id, hear } = listener ?? {};
  listener = undefined;
  if (id !== undefined) hear!({ type: "failed", id, message: "released" });
}

function start(): Worker {
  const started = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  started.onmessage = ({ data }: MessageEvent<VoiceAnswer>) => { if (data.id === listener?.id) listener.hear(data); };
  started.onerror = () => { if (worker === started) releaseRecognizer(); };
  return started;
}

/** Starts to listen. There is one recording at a time: one that goes on elsewhere fails. */
export function recognize(choice: VoiceLanguageChoice, onHeard: (heard: Heard) => void, onFail: () => void): Recognition {
  clearTimeout(unload);
  const id = ++lastId;
  if (listener) listener.hear({ type: "failed", id: listener.id, message: "replaced" });
  worker ??= start();
  const post = (request: VoiceRequest, move: Transferable[] = []) => { if (listener?.id === id) worker?.postMessage(request, move); };
  const end = () => {
    if (listener?.id !== id) return;
    listener = undefined;
    unload = setTimeout(releaseRecognizer, KEEP_MS);
  };
  let settle: { resolve: (text: string) => void; reject: (error: Error) => void } | undefined;
  listener = {
    id,
    hear: answer => {
      if (answer.type === "heard") return onHeard(answer.heard);
      end();
      if (answer.type === "done") settle?.resolve(answer.text);
      else if (settle) settle.reject(new Error(answer.message));
      else onFail();
    },
  };
  post({ type: "start", id, choice, host: desktopHost() });
  return {
    push: pcm => post({ type: "push", id, pcm }, [pcm.buffer]),
    use: next => post({ type: "use", id, choice: next }),
    finish: () => new Promise((resolve, reject) => {
      if (listener?.id !== id) return reject(new Error("ended"));
      settle = { resolve, reject };
      post({ type: "finish", id });
    }),
    cancel: () => {
      post({ type: "cancel", id });
      end();
    },
  };
}
