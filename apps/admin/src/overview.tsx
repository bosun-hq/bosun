import { type KeyboardEvent, type PointerEvent, useEffect, useId, useRef, useState } from "react";
import type { Load } from "../../api/src/load.ts";
import { PageTitle } from "./layout";

const WINDOW = 300; // seconds, as LOAD_SECONDS of the API
const EVERY_MS = 2000;
const NOW_SECONDS = 5;

const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });
const rate = (value: number) => (value < 10 ? number : whole).format(value);
const clock = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium", hour12: false });

/** Asks again and again while the page is in view. */
function useLoad() {
  const [state, setState] = useState<{ load?: Load; failed: boolean }>({ failed: false });
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      clearTimeout(timer);
      if (document.hidden) return;
      try {
        const response = await fetch("/admin/load", { signal: abort.signal });
        if (response.status === 401) return location.assign("/admin/sign-in");
        if (!response.ok) throw new Error(String(response.status));
        setState({ load: await response.json() as Load, failed: false });
      } catch { if (!abort.signal.aborted) setState(last => ({ ...last, failed: true })); }
      clearTimeout(timer);
      if (!abort.signal.aborted) timer = setTimeout(() => void ask(), EVERY_MS);
    };
    void ask();
    document.addEventListener("visibilitychange", ask, { signal: abort.signal });
    return () => { abort.abort(); clearTimeout(timer); };
  }, []);
  return state;
}

/** A round number that is not below `value`, and whose half is whole. */
function roundTop(value: number) {
  const unit = 10 ** Math.floor(Math.log10(Math.max(value, 1)));
  return Math.max(4, [1, 2, 4, 6, 8, 10].find(step => step * unit >= value)! * unit);
}

const HEIGHT = 168, TOP = 8, BOTTOM = 24, LEFT = 44, RIGHT = 8;

function Chart({ values, from, unit, label }: { values: number[]; from: number; unit: string; label: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(480);
  const [at, setAt] = useState<number | null>(null);
  const clip = useId();
  useEffect(() => {
    const observer = new ResizeObserver(entries => setWidth(Math.max(200, entries[0]!.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);

  const end = from + values.length, start = end - WINDOW;
  const top = roundTop(Math.max(0, ...values));
  const x = (second: number) => LEFT + (second - start) / (WINDOW - 1) * (width - LEFT - RIGHT);
  const y = (value: number) => TOP + (1 - value / top) * (HEIGHT - TOP - BOTTOM);
  const line = values.map((value, index) => `${index ? "L" : "M"}${x(from + index).toFixed(1)} ${y(value).toFixed(1)}`).join("");
  // The chosen second stays where it is while the line moves on, and ends at the edge.
  const second = at === null || !values.length ? null : Math.min(end - 1, Math.max(from, start + at));

  const point = (event: PointerEvent<SVGSVGElement>) => {
    const left = event.clientX - event.currentTarget.getBoundingClientRect().left;
    setAt(Math.round((left - LEFT) / (width - LEFT - RIGHT) * (WINDOW - 1)));
  };
  const key = (event: KeyboardEvent) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    setAt(last => Math.min(WINDOW - 1, Math.max(0, (last ?? WINDOW - 1) + step)));
  };

  return (
    <div ref={box} className="relative">
      <svg role="img" aria-label={label} tabIndex={0} width={width} height={HEIGHT} className="block touch-pan-y rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onPointerMove={point} onPointerDown={point} onPointerLeave={() => setAt(null)} onKeyDown={key} onFocus={event => { if (event.currentTarget.matches(":focus-visible")) setAt(WINDOW - 1); }} onBlur={() => setAt(null)}>
        <clipPath id={clip}><rect x={LEFT} y={0} width={width - LEFT - RIGHT} height={HEIGHT} /></clipPath>
        {[top, top / 2, 0].map(value => (
          <g key={value}>
            <line x1={LEFT} x2={width - RIGHT} y1={y(value)} y2={y(value)} stroke="var(--border-light)" />
            <text x={LEFT - 8} y={y(value)} dy="0.32em" textAnchor="end" className="fill-[var(--text-helper)] text-[11px] tabular-nums">{whole.format(value)}</text>
          </g>
        ))}
        <text x={LEFT} y={HEIGHT - 4} className="fill-[var(--text-helper)] text-[11px]">5 分钟前</text>
        <text x={width - RIGHT} y={HEIGHT - 4} textAnchor="end" className="fill-[var(--text-helper)] text-[11px]">现在</text>
        {values.length > 0 && (
          <g clipPath={`url(#${clip})`}>
            <path d={`${line}L${x(end - 1)} ${y(0)}L${x(from)} ${y(0)}Z`} fill="var(--chart)" opacity={0.1} />
            <path d={line} fill="none" stroke="var(--chart)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          </g>
        )}
        {second !== null && (
          <>
            <line x1={x(second)} x2={x(second)} y1={TOP} y2={y(0)} stroke="var(--border-hover)" />
            <circle cx={x(second)} cy={y(values[second - from]!)} r={4} fill="var(--chart)" stroke="var(--card)" strokeWidth={2} />
          </>
        )}
      </svg>
      {second !== null && (
        <div role="status" className="pointer-events-none absolute top-0 z-10 whitespace-nowrap rounded-lg border border-[var(--border-light)] bg-popover px-3 py-1.5 text-xs shadow-[var(--shadow-popover)]"
          style={x(second) > width / 2 ? { right: width - x(second) + 10 } : { left: x(second) + 10 }}>
          <span className="font-semibold text-popover-foreground text-sm">{whole.format(values[second - from]!)}</span>
          <span className="ml-1 text-muted-foreground">{unit}</span>
          <div className="text-muted-foreground tabular-nums">{clock.format(second * 1000)}</div>
        </div>
      )}
    </div>
  );
}

function Rate({ title, unit, values, from }: { title: string; unit: string; values: number[]; from: number }) {
  const recent = values.slice(-NOW_SECONDS);
  const now = recent.reduce((sum, value) => sum + value, 0) / Math.max(1, recent.length);
  const peak = Math.max(0, ...values);
  return (
    <section className="min-w-0 rounded-xl border border-[var(--border-light)] bg-card p-5">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-x-4 gap-y-1">
        <div>
          <h2 className="text-muted-foreground text-sm">{title}</h2>
          <p className="mt-1 font-semibold text-3xl leading-9">{rate(now)}<span className="ml-1.5 font-normal text-muted-foreground text-sm">{unit}</span></p>
        </div>
        <p className="text-muted-foreground text-xs leading-5">5 分钟内最高 {whole.format(peak)}</p>
      </div>
      <Chart values={values} from={from} unit={unit} label={`${title}，最近 5 分钟。现在每秒 ${rate(now)}，最高每秒 ${whole.format(peak)}。按左右方向键查看每一秒。`} />
    </section>
  );
}

const Tile = ({ title, value, detail }: { title: string; value: number; detail: string }) => (
  <section className="rounded-xl border border-[var(--border-light)] bg-card p-5">
    <h2 className="text-muted-foreground text-sm">{title}</h2>
    <p className="mt-1 font-semibold text-3xl leading-9">{whole.format(value)}</p>
    <p className="mt-1 text-muted-foreground text-xs leading-5">{detail}</p>
  </section>
);

export function Overview() {
  const { load, failed } = useLoad();
  const replicas = load && load.replicas > 1 ? `${load.replicas} 个 API 实例的合计，` : "";
  return (
    <div>
      <PageTitle title="概览" detail={`API 服务器的实时负载，${replicas}每 2 秒更新。大数字是最近 5 秒的平均值。服务器重启后从头统计。`} />
      {failed && <p role="alert" className="mb-4 rounded-lg bg-destructive/10 px-4 py-2 text-destructive text-sm">{load ? "更新失败，下面是之前的数据。正在重试。" : "实时数据加载失败，正在重试。"}</p>}
      {load ? (
        <div className={`grid gap-4 xl:grid-cols-2 ${failed ? "opacity-60" : ""}`}>
          <Rate title="HTTP 请求（QPS）" unit="次/秒" values={load.http} from={load.from} />
          <Rate title="WebSocket 消息" unit="条/秒" values={load.messages} from={load.from} />
          <Tile title="当前 WebSocket 连接" value={load.connections} detail="手机、电脑和机器到这个服务器的连接" />
          <Tile title="已验证的连接" value={load.authenticated} detail="其中已经确认了账号和设备的连接" />
        </div>
      ) : !failed && <p role="status" className="text-muted-foreground text-sm">正在加载…</p>}
    </div>
  );
}
