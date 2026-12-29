/** Runs the recognition away from the page, one recording at a time. */
import { VoiceEngine, type Heard, type VoiceLanguageChoice } from "./engine.ts";
import { DETECTOR, openModelStore, readModel, SPEECH, VAD, type DesktopHost } from "./models.ts";
import plainUrl from "./tinyasr/tinyasr.wasm?url&no-inline";
import relaxedUrl from "./tinyasr/tinyasr-relaxed.wasm?url&no-inline";

export type VoiceRequest =
  | { type: "start"; id: number; choice: VoiceLanguageChoice; host: DesktopHost | null }
  | { type: "push"; id: number; pcm: Float32Array }
  | { type: "use"; id: number; choice: VoiceLanguageChoice }
  | { type: "finish"; id: number }
  | { type: "cancel"; id: number };

export type VoiceAnswer =
  | { type: "heard"; id: number; heard: Heard }
  | { type: "done"; id: number; text: string }
  | { type: "failed"; id: number; message: string };

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<VoiceRequest>) => void;
  postMessage: (answer: VoiceAnswer) => void;
};

/** A module with one relaxed SIMD instruction. Safari has them later than the others. */
const RELAXED_SIMD = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1, 13, 0, 65, 1, 253, 15, 65, 2, 253, 15, 253, 128, 2, 11,
]);

let engine: Promise<VoiceEngine> | undefined;
let host: DesktopHost | null = null;

async function build(): Promise<VoiceEngine> {
  const store = openModelStore(host);
  const [wasm, vad] = await Promise.all([
    fetch(WebAssembly.validate(RELAXED_SIMD) ? relaxedUrl : plainUrl).then(answer => answer.arrayBuffer()),
    readModel(store, VAD),
  ]);
  return VoiceEngine.create(wasm, {
    vad, detector: () => readModel(store, DETECTOR), model: language => readModel(store, SPEECH[language]),
  });
}

/** The recording that the page wants to hear about. Set at once, so that what waits for an earlier one is skipped. */
let current = 0;
let queue = Promise.resolve();
let last = "";

async function handle(request: VoiceRequest): Promise<void> {
  const { id } = request;
  if (request.type === "cancel") return (await engine)?.cancel();
  if (id !== current) return;
  const tell = (heard: Heard) => {
    const next = `${heard.settled}\n${heard.pending}`;
    if (next === last || id !== current) return;
    last = next;
    scope.postMessage({ type: "heard", id, heard });
  };
  try {
    if (request.type === "start") {
      host = request.host;
      last = "";
      // The engine is kept for the next recording, with the models that it has read.
      await (await (engine ??= build())).start(request.choice);
    } else if (request.type === "push") {
      tell(await (await engine!).push(request.pcm));
    } else if (request.type === "use") {
      tell(await (await engine!).use(request.choice));
    } else {
      const text = await (await engine!).finish();
      if (id === current) scope.postMessage({ type: "done", id, text });
    }
  } catch (error) {
    // The memory may be in any state now.
    engine = undefined;
    if (id !== current) return;
    current = 0;
    scope.postMessage({ type: "failed", id, message: error instanceof Error ? error.message : String(error) });
  }
}

scope.onmessage = ({ data }) => {
  if (data.type === "start") current = data.id;
  else if (data.type === "cancel" && data.id === current) current = 0;
  queue = queue.then(() => handle(data)).catch(() => {});
};
