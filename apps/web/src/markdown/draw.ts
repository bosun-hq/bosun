// The picture that 复制为图片 makes: the chart drawn once, at rest, as a card in the colours the app has now. The charts on
// the page are SVG and move. This paints the same shapes with the same geometry.
import { chartAxis, chartSeries, EXPORT, exportHeight, fitText, legendLayout, tickText } from "./axis.ts";
import { barWidth, clamp, HBAR, hbarColumns, hbarDomain, hbarRadii, hbarSpan, monotoneSegments, runsOf, textWidth, type Point } from "./fish/geometry.ts";
import { labelTarget, thinLabels, yGutter } from "./fish/scale.ts";
import { type BarChart, type Chart, formatValue, type XYChart } from "./spec.ts";

const FAMILY = '"Bosun Chart", "Bosun Han", system-ui, sans-serif';
const color = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();
const font = (size: number, weight = 400) => `${weight} ${size}px ${FAMILY}`;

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
  cx.fillStyle = color("card");
  cx.fill();
  cx.lineWidth = 1;
  cx.strokeStyle = color("fish-card-border");
  cx.stroke();

  cx.textBaseline = "middle";
  cx.textAlign = "left";
  const headY = EXPORT.pad + EXPORT.header / 2;
  // The title and its caption share one line inside the card's padding: what does not fit ends in "…".
  const room = width - EXPORT.pad * 2;
  const measure = (s: string) => cx.measureText(s).width;
  cx.font = font(14, 500);
  cx.fillStyle = color("title");
  const title = fitText(chart.title, room, measure);
  cx.fillText(title, EXPORT.pad, headY);
  const used = measure(title);
  const subtitleAt = EXPORT.pad + used + 12;
  const subtitleRoom = width - EXPORT.pad - subtitleAt;
  if (chart.subtitle && subtitleRoom > 24) {
    cx.font = font(13);
    cx.fillStyle = color("description");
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

  cx.fillStyle = color("fish-grid");
  for (const t of axis.ticks) if (Math.round(yOf(t)) !== zeroY) cx.fillRect(left, Math.round(yOf(t)), w, 1);
  cx.fillStyle = color("fish-baseline");
  cx.fillRect(left, zeroY, w, 1);

  cx.font = font(11);
  cx.fillStyle = color("description");
  cx.textAlign = "right";
  for (const t of axis.ticks) cx.fillText(text(t), left - 6, yOf(t));

  // Bands behind the lines, their label at the top.
  for (const b of chart.bands) {
    const x = left + b.from * slot;
    const bw = (b.to - b.from + 1) * slot;
    cx.globalAlpha = 0.35;
    cx.fillStyle = color("fish-previous");
    cx.fillRect(x, plotTop, bw, h);
    cx.globalAlpha = 1;
    if (b.label) {
      cx.textAlign = "center";
      cx.fillStyle = color("description");
      cx.fillText(b.label, x + bw / 2, plotTop + 10, bw);
    }
  }

  cx.lineCap = "round";
  cx.lineJoin = "round";
  const series = chartSeries(chart);
  const zeroLine = yOf(clamp(0, axis.min, axis.max));
  for (const s of series) {
    const ink = color(s.token);
    const runs = runsOf(s.values).map((run) => run.values.map((v, k): Point => ({ x: xAt(run.start + k), y: yOf(v) })));
    if (chart.type === "area") {
      const far = s.values.reduce<number>((acc, v) => (v !== null && Math.abs(v) > Math.abs(acc) ? v : acc), 0);
      const gradient = cx.createLinearGradient(0, axis.min >= 0 ? plotTop : yOf(far), 0, zeroLine);
      gradient.addColorStop(0, `${ink.slice(0, 7)}17`);
      gradient.addColorStop(1, `${ink.slice(0, 7)}00`);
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
    cx.strokeStyle = ink;
    cx.lineWidth = 1.5;
    for (const run of runs) {
      cx.beginPath();
      path(cx, run);
      cx.stroke();
    }
  }

  cx.font = font(11);
  cx.fillStyle = color("description");
  cx.textAlign = "center";
  for (const i of thinLabels(n, labelTarget("line", w))) cx.fillText(chart.x[i] ?? "", xAt(i), plotTop + h + 8 + 7);

  if (series.length > 1) {
    const y0 = plotTop + h + EXPORT.labelRow + EXPORT.legendGap;
    legendLayout(series.map((s) => s.label), width).forEach((at, k) => {
      const y = y0 + at.row * EXPORT.legendRow + EXPORT.legendRow / 2;
      cx.fillStyle = color(series[k]!.token);
      cx.beginPath();
      cx.arc(at.x + 8 + 4, y, 4, 0, Math.PI * 2);
      cx.fill();
      cx.font = font(12);
      cx.fillStyle = color("subtitle");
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
  cx.fillStyle = color("fish-single");
  chart.bars.forEach((b, i) => {
    const mid = top + i * HBAR.row + HBAR.row / 2;
    cx.font = font(12);
    cx.fillStyle = color("subtitle");
    cx.textAlign = "left";
    cx.fillText(fitText(b.label, c.label, (s) => cx.measureText(s).width), EXPORT.pad, mid);
    const s = hbarSpan(b.value, domain, c.trackWidth);
    const x = EXPORT.pad + c.trackX + s.x;
    if (s.width > 0) {
      cx.fillStyle = color("fish-single");
      cx.beginPath();
      cx.roundRect(x, mid - thick / 2, s.width, thick, hbarRadii(s.width, thick, b.value < 0));
      cx.fill();
    }
    cx.font = font(11, 500);
    cx.fillStyle = color("title");
    if (b.value < 0) {
      cx.textAlign = "right";
      cx.fillText(formatValue(b.value, chart.y), x - 6, mid);
    } else {
      cx.textAlign = "left";
      cx.fillText(formatValue(b.value, chart.y), x + s.width + 6, mid);
    }
  });
}

/** Puts a picture of the chart on the clipboard. */
export async function copyChartImage(chart: Chart, width = 860): Promise<void> {
  if (!navigator.clipboard || typeof ClipboardItem === "undefined") throw new Error("no image clipboard");
  const canvas = document.createElement("canvas");
  canvas.width = width * 2;
  canvas.height = exportSize(chart, width) * 2;
  const cx = canvas.getContext("2d");
  if (!cx) throw new Error("no canvas");
  cx.scale(2, 2);
  drawExport(cx, chart, width);
  const blob = new Promise<Blob>((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error("no picture"))), "image/png"));
  // Safari takes the promise only while the press is still being handled.
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}
