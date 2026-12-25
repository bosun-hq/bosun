/** The picture of a thinking level: the slider's rail is a wave that gets taller, busier and warmer with the level. */

const LEVELS = ["low", "medium", "high", "xhigh", "max"];

/** How deep a level is, 0 to 1. A level looks the same whichever other levels its model has. */
export function thinkingDepth(id: string, index: number, count: number): number {
  const rank = LEVELS.indexOf(id);
  if (rank >= 0) return rank / (LEVELS.length - 1);
  return count < 2 ? 0.5 : index / (count - 1);
}

export type Rgb = readonly [number, number, number];

export interface WaveBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

const WAVES = 7;

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
const mix = (from: number, to: number, at: number) => from + (to - from) * at;
const smooth = (from: number, to: number, value: number) => {
  const at = clamp01((value - from) / (to - from));
  return at * at * (3 - 2 * at);
};

/** The rail: a wave from its start to the knob at `part` (0 to 1), and a plain line after it. */
export function drawThinkingWave(
  ctx: CanvasRenderingContext2D,
  box: WaveBox,
  part: number,
  depth: number,
  phase: number,
  ink: Rgb,
  hot: Rgb,
): void {
  const color = (heat: number, alpha: number) =>
    `rgba(${ink.map((c, i) => Math.round(mix(c, hot[i]!, heat))).join(",")},${alpha.toFixed(3)})`;
  const middle = box.y + box.height / 2;
  const knob = box.x + box.width * part;
  const heat = smooth(0.55, 1, depth);
  const height = box.height * mix(0.12, 0.48, depth);
  const density = mix(26, 44, depth);

  ctx.lineWidth = 1.5;
  ctx.strokeStyle = color(0, 0.22);
  ctx.beginPath();
  ctx.moveTo(knob, middle);
  ctx.lineTo(box.x + box.width, middle);
  ctx.stroke();

  for (let wave = WAVES - 1; wave >= 0; wave--) {
    const shown = wave ? smooth(wave / WAVES - 0.1, wave / WAVES + 0.08, depth) : 1;
    if (!shown) continue;
    ctx.beginPath();
    for (let x = box.x; x < knob; x++) {
      const along = (x - box.x) / (knob - box.x);
      const at = ((x - box.x) / box.width) * density;
      const swell = Math.sin(Math.PI * along ** 1.5) ** 0.9;
      const y =
        Math.sin(at * (1 + wave * 0.07) - phase * 2.4 + wave * 0.55) * 0.62 +
        Math.sin(at * 1.9 + phase * 1.7 + wave) * 0.3 * depth +
        Math.sin(at * 3.3 - phase * 3) * 0.14 * depth;
      ctx.lineTo(x, middle + y * swell * height * (1 - wave * 0.1));
    }
    ctx.lineTo(knob, middle);
    ctx.lineWidth = wave ? 1.1 : 2;
    ctx.strokeStyle = color(wave % 2 ? heat : heat * 0.6, shown * (wave ? 0.5 : 1));
    ctx.stroke();
  }
}
