/** Speech recognition with TinyASR (`tinyasr/README.md`). It runs in a worker and has the whole of WebAssembly's memory to itself. */

export type VoiceLanguage = "zh" | "en";
export type VoiceLanguageChoice = "auto" | VoiceLanguage;

/** The library's codes, in the order in which the detector lists them. */
const CODES: Record<VoiceLanguage, string> = { zh: "zh-Hans", en: "en" };
const RATE = 16_000;
/** Full-context passes take the likeliest word at each step. A wider search is a fifth slower and hardly better. */
const BEAM = 1;
/** Seconds of audio after which the language is looked at again, and how sure the answer must be. */
const DETECT_AT: readonly (readonly [seconds: number, sure: number])[] = [[1.5, 0.85], [3, 0.75], [6, 0.6]];
/** What is asked of the answer for the whole recording, when no earlier one was sure. */
const DETECT_LAST = 0.5;

interface Exports {
  memory: WebAssembly.Memory;
  tinyasr_alloc(size: number): number;
  tinyasr_dealloc(at: number, size: number): void;
  tinyasr_clock(): number;
  tinyasr_load(model: number, size: number, vad: number, vadSize: number, error: number, errorSize: number): number;
  tinyasr_session_new(models: number, lang: number, clock: number, beam: number, lowCpu: number, error: number, errorSize: number): number;
  tinyasr_session_push(session: number, pcm: number, samples: number): number;
  tinyasr_session_finish(session: number): number;
  tinyasr_session_free(session: number): void;
  tinylid_load(model: number, size: number): number;
  tinylid_set_vad(model: number, vad: number, size: number): number;
  tinylid_detect(model: number, pcm: number, samples: number, candidates: number, lang: number, langSize: number, probability: number): number;
}

interface Word { text: string }
type EngineEvent =
  | { type: "commit" | "replace"; words: Word[] }
  | { type: "partial"; open: Word[]; tail: Word[] }
  | { type: "eou" };

export interface Heard {
  /** Will not change any more. */
  settled: string;
  /** May still change. */
  pending: string;
}

export interface EngineFiles {
  vad: Uint8Array;
  /** Tells the languages apart. Read when `auto` needs it first. */
  detector: () => Promise<Uint8Array>;
  /** Read when the language is needed first. */
  model: (language: VoiceLanguage) => Promise<Uint8Array>;
}

const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** The words as text. Chinese comes one character at a time and is written without spaces. */
export function joinWords(words: readonly Word[], before = ""): string {
  let text = "";
  for (const { text: word } of words) {
    if (!word) continue;
    const last = (text || before).at(-1) ?? "";
    const spaced = last !== "" && !/\s/.test(last) && !CJK.test(last) && !CJK.test(word[0]!);
    text += (spaced ? " " : "") + word;
  }
  return text;
}

export class VoiceEngine {
  private readonly models = new Map<VoiceLanguage, number>();
  private detector = 0;
  private session = 0;
  private words: Word[] = [];
  private open: Word[] = [];
  private audio: Float32Array[] = [];
  private samples = 0;
  private language: VoiceLanguage = "zh";
  private detecting = false;
  private checks = 0;

  private constructor(private readonly wasm: Exports, private readonly files: EngineFiles) {}

  static async create(module: BufferSource, files: EngineFiles): Promise<VoiceEngine> {
    const { instance } = await WebAssembly.instantiate(module, { env: { now: () => performance.now() / 1000 } });
    return new VoiceEngine(instance.exports as unknown as Exports, files);
  }

  /** Starts a recording. What an earlier one left is dropped. */
  async start(choice: VoiceLanguageChoice): Promise<void> {
    this.cancel();
    this.detecting = choice === "auto";
    this.checks = 0;
    this.audio = [];
    this.samples = 0;
    // The Chinese model also writes the English words inside a Chinese sentence.
    await this.listenIn(choice === "auto" ? "zh" : choice);
  }

  async push(pcm: Float32Array): Promise<Heard> {
    this.audio.push(pcm);
    this.samples += pcm.length;
    const check = this.detecting ? DETECT_AT[this.checks] : undefined;
    if (check && this.samples >= check[0] * RATE) {
      this.checks++;
      if (await this.detect(check[1])) return this.heard();
    }
    this.take(this.withPcm(pcm, at => this.wasm.tinyasr_session_push(this.session, at, pcm.length)));
    return this.heard();
  }

  /** Changes the language of a recording that goes on, also for what was said already. */
  async use(choice: VoiceLanguageChoice): Promise<Heard> {
    this.detecting = choice === "auto";
    this.checks = 0;
    if (choice !== "auto" && choice !== this.language) await this.readAgain(choice, this.recording());
    return this.heard();
  }

  /** The text of the whole recording. */
  async finish(): Promise<string> {
    if (this.detecting && this.checks < DETECT_AT.length) await this.detect(DETECT_LAST);
    this.take(this.wasm.tinyasr_session_finish(this.session));
    const text = joinWords([...this.words, ...this.open]).trim();
    this.cancel();
    return text;
  }

  cancel(): void {
    if (this.session) this.wasm.tinyasr_session_free(this.session);
    this.session = 0;
    this.words = [];
    this.open = [];
    this.audio = [];
  }

  private heard(): Heard {
    const settled = joinWords(this.words);
    return { settled, pending: joinWords(this.open, settled) };
  }

  /** Goes on in the other language if the recording is in it. `true` when what was heard so far was read again. */
  private async detect(sure: number): Promise<boolean> {
    if (!this.detector) {
      const bytes = await this.files.detector();
      this.detector = this.withBytes(bytes, at => this.wasm.tinylid_load(at, bytes.length));
      if (!this.detector) throw new Error("The language model could not be read.");
      this.withBytes(this.files.vad, at => this.wasm.tinylid_set_vad(this.detector, at, this.files.vad.length));
    }
    const all = this.recording();
    const found = this.withPcm(all, pcm => this.withText(Object.values(CODES).join(","), candidates => this.scratch(36, out => {
      const said = this.wasm.tinylid_detect(this.detector, pcm, all.length, candidates, out + 4, 32, out);
      return said === 1 ? { code: this.read(out + 4), sure: new Float32Array(this.wasm.memory.buffer, out, 1)[0]! } : undefined;
    })));
    if (!found || found.sure < sure) return false;
    const language: VoiceLanguage = found.code === CODES.en ? "en" : "zh";
    if (language === this.language) return false;
    await this.readAgain(language, all);
    return true;
  }

  private recording(): Float32Array {
    const all = new Float32Array(this.samples);
    let filled = 0;
    for (const part of this.audio) {
      all.set(part, filled);
      filled += part.length;
    }
    return all;
  }

  private async readAgain(language: VoiceLanguage, all: Float32Array): Promise<void> {
    await this.listenIn(language);
    if (all.length > 0) this.take(this.withPcm(all, at => this.wasm.tinyasr_session_push(this.session, at, all.length)));
  }

  private async listenIn(language: VoiceLanguage): Promise<void> {
    let models = this.models.get(language);
    if (!models) {
      const bytes = await this.files.model(language);
      const { vad } = this.files;
      models = this.failing(error => this.withBytes(bytes, at => this.withBytes(vad, vadAt =>
        this.wasm.tinyasr_load(at, bytes.length, vadAt, vad.length, error, 256))));
      this.models.set(language, models);
    }
    if (this.session) this.wasm.tinyasr_session_free(this.session);
    this.session = 0;
    this.words = [];
    this.open = [];
    this.language = language;
    this.session = this.failing(error => this.withText(CODES[language], lang =>
      this.wasm.tinyasr_session_new(models, lang, this.wasm.tinyasr_clock(), BEAM, 0, error, 256)));
  }

  private take(at: number): void {
    for (const event of JSON.parse(this.read(at) || "[]") as EngineEvent[]) {
      if (event.type === "commit") this.words.push(...event.words);
      else if (event.type === "replace") this.words = event.words;
      if (event.type === "partial") this.open = [...event.open, ...event.tail];
      else if (event.type !== "eou") this.open = [];
    }
  }

  // The memory can grow with every call, which ends all earlier views of it.
  private read(at: number): string {
    if (!at) return "";
    const memory = new Uint8Array(this.wasm.memory.buffer);
    return new TextDecoder().decode(memory.slice(at, memory.indexOf(0, at)));
  }

  private scratch<T>(size: number, use: (at: number) => T): T {
    const at = this.wasm.tinyasr_alloc(size);
    if (!at) throw new Error("Out of memory");
    new Uint8Array(this.wasm.memory.buffer, at, size).fill(0);
    try {
      return use(at);
    } finally {
      this.wasm.tinyasr_dealloc(at, size);
    }
  }

  private withBytes<T>(bytes: Uint8Array, use: (at: number) => T): T {
    return this.scratch(bytes.length, at => {
      new Uint8Array(this.wasm.memory.buffer).set(bytes, at);
      return use(at);
    });
  }

  private withPcm<T>(pcm: Float32Array, use: (at: number) => T): T {
    return this.withBytes(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), use);
  }

  private withText<T>(text: string, use: (at: number) => T): T {
    return this.withBytes(new TextEncoder().encode(`${text}\0`), use);
  }

  /** Calls something that answers 0 and says why when it fails. */
  private failing(call: (error: number) => number): number {
    return this.scratch(256, error => {
      const made = call(error);
      if (!made) throw new Error(this.read(error) || "The speech model could not be started.");
      return made;
    });
  }
}
