// Runs in the audio thread: gives the page the microphone at 16 kHz, in pieces of 40 ms. The microphone keeps its own
// rate, because some devices are silent at another one. After `web/index.html` of TinyASR, see `tinyasr/README.md`.
registerProcessor("bosun-microphone", class extends AudioWorkletProcessor {
  step = sampleRate / 16000;
  at = 0;
  lastIn = 0;
  lastOut = 0;
  piece = new Float32Array(640);
  filled = 0;

  process([[input]]) {
    if (!input) return true;
    const { step } = this;
    const count = input.length;
    const smooth = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const before = i > 0 ? input[i - 1] : this.lastIn;
      const after = i + 1 < count ? input[i + 1] : input[i];
      smooth[i] = step >= 2 ? (before + input[i] + after) / 3 : input[i];
    }
    let { at } = this;
    for (; at < count - 1; at += step) {
      const left = Math.floor(at);
      const from = left < 0 ? this.lastOut : smooth[left];
      this.piece[this.filled++] = from + (smooth[left + 1] - from) * (at - left);
      if (this.filled === this.piece.length) {
        this.port.postMessage(this.piece, [this.piece.buffer]);
        this.piece = new Float32Array(640);
        this.filled = 0;
      }
    }
    this.at = at - count;
    this.lastIn = input[count - 1];
    this.lastOut = smooth[count - 1];
    return true;
  }
});
