import workletUrl from "./microphone-worklet.js?url&no-inline";

export interface Microphone { close(): void }

/** Whether this browser can record and recognize speech. */
export const canListen = (): boolean =>
  typeof window !== "undefined" && window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia)
  && typeof AudioWorkletNode === "function" && typeof WebAssembly === "object" && typeof DecompressionStream === "function"
  && typeof Worker === "function";

/** Opens the microphone. `onEnd` is called when it goes away by itself, such as a headset that is unplugged. */
export async function openMicrophone(onSound: (pcm: Float32Array) => void, onEnd: () => void): Promise<Microphone> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  let context: AudioContext | undefined;
  const close = () => {
    for (const track of stream.getTracks()) track.stop();
    void context?.close().catch(() => {});
    context = undefined;
  };
  try {
    context = new AudioContext();
    await context.audioWorklet.addModule(workletUrl);
    const node = new AudioWorkletNode(context, "bosun-microphone");
    node.port.onmessage = (event: MessageEvent<Float32Array>) => { if (context) onSound(event.data); };
    context.createMediaStreamSource(stream).connect(node);
    if (context.state === "suspended") await context.resume();
    stream.getAudioTracks()[0]?.addEventListener("ended", () => { if (context) onEnd(); });
    return { close };
  } catch (error) {
    close();
    throw error;
  }
}

/** How loud a piece of sound is, from 0 (a quiet room) to 1 (close to the microphone). */
export function loudness(pcm: Float32Array): number {
  let sum = 0;
  for (const sample of pcm) sum += sample * sample;
  const decibels = 20 * Math.log10(Math.sqrt(sum / Math.max(1, pcm.length)) || 1e-6);
  return Math.min(1, Math.max(0, (decibels + 52) / 46));
}
