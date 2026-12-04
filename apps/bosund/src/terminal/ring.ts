const REPLAY_BYTES = 256 * 1024;

/** Offsets count bytes from process start, independent of the ring's wrap point. */
export class TerminalRing {
  private readonly bytes = new Uint8Array(REPLAY_BYTES);
  end = 0;

  get start(): number { return Math.max(0, this.end - this.bytes.length); }

  append(data: Uint8Array): void {
    const tail = data.subarray(Math.max(0, data.length - this.bytes.length));
    const offset = (this.end + data.length - tail.length) % this.bytes.length;
    const first = Math.min(tail.length, this.bytes.length - offset);
    this.bytes.set(tail.subarray(0, first), offset);
    this.bytes.set(tail.subarray(first), 0);
    this.end += data.length;
  }

  read(from: number, count: number): Uint8Array {
    const length = Math.min(count, this.end - from);
    const result = new Uint8Array(length);
    const offset = from % this.bytes.length;
    const first = Math.min(length, this.bytes.length - offset);
    result.set(this.bytes.subarray(offset, offset + first));
    result.set(this.bytes.subarray(0, length - first), first);
    return result;
  }

  clear(): void { this.bytes.fill(0); }
}
