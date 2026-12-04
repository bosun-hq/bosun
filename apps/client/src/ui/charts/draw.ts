// The picture 复制为图片 makes (#674): the chart drawn once, at rest, into an `OffscreenCanvas` as a Fish Charts card (the
// card colour, a 24px radius and a 1px border, the title, the plot, the legend 16px below it), in the appearance the app has
// now. The live charts are the primitives in ./fish (they animate and take the pointer); this paints the same shapes with the
// same pure geometry (./axis.ts, ./fish/geometry.ts) and the same theme tokens.
import { token } from "nsh";
import type { CanvasRenderingContext2D } from "nsh";
import { chartAxis, chartSeries, EXPORT, exportHeight, fitText, legendLayout, tickText } from "./axis";
import { barWidth, clamp, HBAR, hbarColumns, hbarDomain, hbarRadii, hbarSpan, monotoneSegments, runsOf, textWidth, type Point } from "./fish/geometry";
import { labelTarget, thinLabels, yGutter } from "./fish/scale";
import { FISH_SANS, fishColor } from "./fish/style";
import { type BarChart, formatValue, type XYChart } from "./spec";

const font = (size: number, weight = 400) => `${weight} ${size}px ${FISH_SANS}`;

/** The labels of the legend of a chart (none for a ranking). */
const legendLabels = (c: XYChart | BarChart) => (c.type === "bar" ? [] : chartSeries(c).map((s) => s.label));

/** The height of the picture of `chart` `width` wide. */
export const exportSize = (chart: XYChart | BarChart, width: number) => exportHeight(chart, width, legendLabels(chart));

function path(cx: CanvasRenderingContext2D, points: Point[]) {
  cx.moveTo(points[0]!.x, points[0]!.y);
  if (points.length === 1) cx.lineTo(points[0]!.x + 0.01, points[0]!.y);
  for (const s of monotoneSegments(points)) cx.bezierCurveTo(s.c1.x, s.c1.y, s.c2.x, s.c2.y, s.to.x, s.to.y);
}

/** Draws the card for `chart` on a canvas `width` wide and as tall as `exportSize` says; returns that height. */
export function drawExport(cx: CanvasRenderingContext2D, chart: XYChart | BarChart, width: number): number {
  const height = exportSize(chart, width);
  cx.beginPath();
  cx.roundRect(0.5, 0.5, width - 1, height - 1, 24);
  cx.fillStyle = token("card");
  cx.fill();
  cx.lineWidth = 1;
  cx.strokeStyle = fishColor("fish-card-border");
  cx.stroke();

  cx.textBaseline = "middle";
  cx.textAlign = "left";
  const headY = EXPORT.pad + EXPORT.header / 2;
  // The title and its caption share one line inside the card's padding: what does not fit ends in "…".
  const room = width - EXPORT.pad * 2;
  const measure = (s: string) => cx.measureText(s).width;
  cx.font = font(14, 500);
  cx.fillStyle = token("title");
  const title = fitText(chart.title, room, measure);
  cx.fillText(title, EXPORT.pad, headY);
  const used = measure(title);
  const subtitleAt = EXPORT.pad + used + 12;
  const subtitleRoom = width - EXPORT.pad - subtitleAt;
  if (chart.subtitle && subtitleRoom > 24) {
    cx.font = font(13);
    cx.fillStyle = token("description");
    cx.fillText(fitText(chart.subtitle, subtitleRoom, measure), subtitleAt, headY);
  }
  const top = EXPORT.pad + EXPORT.header + EXPORT.gap;
  if (chart.type === "bar") drawRanking(cx, chart, width, top);
  else drawLines(cx, chart, width, top);
  return height;
}

function drawLines(cx: CanvasRenderingContext2D, chart: XYChart, width: number, top: number) {
  const axis = chartAxis(chart);
  const text = tickText(chart.y);
  const left = EXPORT.pad + yGutter(axis.ticks.map(text));
  const w = Math.max(40, width - EXPORT.pad - left);
  const plotTop = top + EXPORT.plotTop;
  const h = EXPORT.plot;
  const yOf = (v: number) => plotTop + h - ((v - axis.min) / (axis.max - axis.min)) * h;
  const zeroY = Math.round(yOf(clamp(0, axis.min, axis.max)));
  const n = chart.x.length;
  const slot = w / Math.max(1, n);
  const xAt = (i: number) => left + (i + 0.5) * slot;

  cx.fillStyle = fishColor("fish-grid");
  for (const t of axis.ticks) if (Math.round(yOf(t)) !== zeroY) cx.fillRect(left, Math.round(yOf(t)), w, 1);
  cx.fillStyle = fishColor("fish-baseline");
  cx.fillRect(left, zeroY, w, 1);

  cx.font = font(11);
  cx.fillStyle = token("description");
  cx.textAlign = "right";
  for (const t of axis.ticks) cx.fillText(text(t), left - 6, yOf(t));

  // Bands behind the lines, their label at the top.
  for (const b of chart.bands) {
    const x = left + b.from * slot;
    const bw = (b.to - b.from + 1) * slot;
    cx.globalAlpha = 0.35;
    cx.fillStyle = fishColor("fish-previous");
    cx.fillRect(x, plotTop, bw, h);
    cx.globalAlpha = 1;
    if (b.label) {
      cx.textAlign = "center";
      cx.fillStyle = token("description");
      cx.fillText(b.label, x + bw / 2, plotTop + 10, bw);
    }
  }

  cx.lineCap = "round";
  cx.lineJoin = "round";
  const series = chartSeries(chart);
  const zeroLine = yOf(clamp(0, axis.min, axis.max));
  for (const s of series) {
    const color = fishColor(s.token);
    const runs = runsOf(s.values).map((run) => run.values.map((v, k): Point => ({ x: xAt(run.start + k), y: yOf(v) })));
    if (chart.type === "area") {
      const far = s.values.reduce<number>((acc, v) => (v !== null && Math.abs(v) > Math.abs(acc) ? v : acc), 0);
      const gradient = cx.createLinearGradient(0, axis.min >= 0 ? plotTop : yOf(far), 0, zeroLine);
      gradient.addColorStop(0, `${color.slice(0, 7)}17`);
      gradient.addColorStop(1, `${color.slice(0, 7)}00`);
      cx.fillStyle = gradient;
      for (const run of runs) {
        if (run.length < 2) continue;
        cx.beginPath();
        path(cx, run);
        cx.lineTo(run[run.length - 1]!.x, zeroLine);
        cx.lineTo(run[0]!.x, zeroLine);
        cx.closePath();
        cx.fill();
      }
    }
    cx.strokeStyle = color;
    cx.lineWidth = 1.5;
    for (const run of runs) {
      cx.beginPath();
      path(cx, run);
      cx.stroke();
    }
  }

  cx.font = font(11);
  cx.fillStyle = token("description");
  cx.textAlign = "center";
  for (const i of thinLabels(n, labelTarget("line", w))) cx.fillText(chart.x[i] ?? "", xAt(i), plotTop + h + 8 + 7);

  if (series.length > 1) {
    const y0 = plotTop + h + EXPORT.labelRow + EXPORT.legendGap;
    legendLayout(series.map((s) => s.label), width).forEach((at, k) => {
      const y = y0 + at.row * EXPORT.legendRow + EXPORT.legendRow / 2;
      cx.fillStyle = fishColor(series[k]!.token);
      cx.beginPath();
      cx.arc(at.x + 8 + 4, y, 4, 0, Math.PI * 2);
      cx.fill();
      cx.font = font(12);
      cx.fillStyle = token("subtitle");
      cx.textAlign = "left";
      cx.fillText(series[k]!.label, at.x + 8 + 8 + 6, y);
    });
  }
}

function drawRanking(cx: CanvasRenderingContext2D, chart: BarChart, width: number, top: number) {
  const values = chart.bars.map((b) => b.value);
  const domain = hbarDomain(values);
  const valueW = Math.max(0, ...chart.bars.map((b) => textWidth(formatValue(b.value, chart.y), 11))) * 1.3 + 8;
  const labelW = Math.max(0, ...chart.bars.map((b) => textWidth(b.label, 12))) + 4;
  const room = width - EXPORT.pad * 2;
  const c = hbarColumns(room, labelW, valueW, domain.min < 0);
  const thick = barWidth(HBAR.row, "single");
  cx.fillStyle = fishColor("fish-single");
  chart.bars.forEach((b, i) => {
    const mid = top + i * HBAR.row + HBAR.row / 2;
    cx.font = font(12);
    cx.fillStyle = token("subtitle");
    cx.textAlign = "left";
    cx.fillText(fitText(b.label, c.label, (s) => cx.measureText(s).width), EXPORT.pad, mid);
    const s = hbarSpan(b.value, domain, c.trackWidth);
    const x = EXPORT.pad + c.trackX + s.x;
    if (s.width > 0) {
      cx.fillStyle = fishColor("fish-single");
      cx.beginPath();
      cx.roundRect(x, mid - thick / 2, s.width, thick, hbarRadii(s.width, thick, b.value < 0));
      cx.fill();
    }
    cx.font = font(11, 500);
    cx.fillStyle = token("title");
    if (b.value < 0) {
      cx.textAlign = "right";
      cx.fillText(formatValue(b.value, chart.y), x - 6, mid);
    } else {
      cx.textAlign = "left";
      cx.fillText(formatValue(b.value, chart.y), x + s.width + 6, mid);
    }
  });
}
