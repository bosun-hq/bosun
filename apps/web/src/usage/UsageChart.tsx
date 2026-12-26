import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  formatMoney, formatPercent,
  type RuntimeLabel, type UsageBucket, type UsageChartStyle, type UsageMetric, type UsageSnapshot,
} from "@bosun/client-core";
import { RuntimeLogo } from "../components/RuntimeLogo.tsx";
import { axisLabel, axisTicks, chartColor, exactValue, fullValue, labelCount, labelSlots, metricSum, metricValue } from "./scale.ts";
import "../styles/usage.css";

interface ChartProps { data: UsageSnapshot; metric: UsageMetric; phone: boolean }
interface Line { runtime: RuntimeLabel; amount: string; share: string; requests: string | null; fastExtra: string | null }

const values = (bucket: UsageBucket, metric: UsageMetric) => (metric === "cost" ? bucket.byRuntimeCost : bucket.byRuntimeTokens);
const title = (bucket: UsageBucket) => bucket.title ?? bucket.label;

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

function chartLines(data: UsageSnapshot, metric: UsageMetric): Line[] {
  const total = metricSum(data.buckets, data.activeRuntimes, metric) ?? 0;
  return data.activeRuntimes.map(runtime => {
    const amount = metricSum(data.buckets, [runtime], metric);
    const requests = data.requestsByRuntime?.[runtime];
    const extra = data.fastExtraByRuntime?.[runtime];
    return {
      runtime, amount: metricValue(amount, metric),
      share: amount === null || total === 0 ? "—" : formatPercent(amount / total),
      requests: requests === undefined ? null : `${requests.toLocaleString("en-US")} 次请求`,
      fastExtra: metric === "cost" && extra ? `快速模式额外 ${formatMoney(extra)}` : null,
    };
  });
}

/** Follows the pointer or the tapped column, and stays inside the chart. `beside` keeps it off the column. */
function Tooltip({ at, count, beside = false, children }: { at: number; count: number; beside?: boolean; children: React.ReactNode }) {
  const center = ((at + 0.5) / count) * 100;
  const after = at < count / 2;
  const gap = `min(calc(${((after ? at + 1 : count - at) / count) * 100}% + 10px), calc(100% - 248px))`;
  return (
    <div className="usage-tip" role="status" data-testid="usage-tooltip"
      style={beside ? { [after ? "left" : "right"]: gap } : { left: `clamp(0px, calc(${center}% - 124px), calc(100% - 248px))` }}>
      {children}
    </div>
  );
}

function TimeScale({ buckets, count }: { buckets: readonly UsageBucket[]; count: number }) {
  return (
    <div className="usage-scale tabular">
      {labelSlots(buckets.length, count).map(i => <span key={i}>{buckets[i]!.label}</span>)}
    </div>
  );
}

/** One runtime over time, as bars or as the shades of the matrix. The whole column reacts, so a tiny value is easy to read. */
function Cells({ data, metric, runtime, max, matrix = false, phone }: ChartProps & { runtime: RuntimeLabel; max: number; matrix?: boolean }) {
  const [active, setActive] = useState<number | null>(null);
  const { buckets } = data;
  const height = matrix || phone ? 22 : 36;
  const color = chartColor(runtime);
  const shown = active === null ? undefined : buckets[active];
  return (
    <div className="usage-cells" style={{ height }} onMouseLeave={() => setActive(null)}>
      {buckets.map((bucket, i) => {
        const value = values(bucket, metric)[runtime] ?? 0;
        const share = max > 0 ? value / max : 0;
        const unknown = bucket.missing || metricSum([bucket], [runtime], metric) === null;
        return (
          <button
            key={bucket.key}
            type="button"
            tabIndex={-1}
            className="usage-cell"
            aria-label={`${runtime} ${bucket.label} ${metricValue(metricSum([bucket], [runtime], metric), metric)}`}
            onMouseEnter={() => setActive(i)}
            onClick={() => setActive(prev => (phone && prev === i ? null : i))}
          >
            <span
              className={matrix ? "usage-cell__shade" : "usage-cell__bar"}
              style={{
                height: matrix ? height : Math.max(2, Math.round(share * height)),
                background: value ? color : "var(--fill)",
                opacity: unknown ? 0 : matrix && value ? 0.18 + share * 0.82 : 1,
              }}
            />
          </button>
        );
      })}
      {shown && (
        <Tooltip at={active!} count={buckets.length}>
          <span className="usage-tip__title">{title(shown)}</span>
          <span className="usage-tip__row"><span>{runtime}</span><b>{exactValue(shown, [runtime], metric)}</b></span>
        </Tooltip>
      )}
    </div>
  );
}

function useMax(data: UsageSnapshot, metric: UsageMetric): number {
  return useMemo(() => Math.max(0, ...data.buckets.flatMap(b => data.activeRuntimes.map(rt => values(b, metric)[rt] ?? 0))), [data, metric]);
}

function Swimlanes(props: ChartProps & { narrow: boolean }) {
  const { data, metric, phone, narrow } = props;
  const lines = chartLines(data, metric);
  const max = useMax(data, metric);
  return (
    <div data-testid="usage-chart-swimlanes" className={`usage-lanes${phone ? " usage-lanes--phone" : narrow ? " usage-lanes--narrow" : ""}`}>
      {!phone && (
        <div className="usage-lane usage-lane--head">
          <span>运行时</span>
          <TimeScale buckets={data.buckets} count={narrow ? 3 : 5} />
          <span>{metric === "tokens" ? "token / 占比" : "费用 / 占比"}</span>
        </div>
      )}
      {lines.map(line => (
        <div key={line.runtime} data-testid={`by-runtime:${line.runtime}`} className="usage-lane">
          <div className="usage-lane__name">
            <RuntimeLogo runtime={line.runtime} size={14} />
            <span className="usage-heading">{line.runtime}</span>
            {phone && <span className="usage-tick tabular">{line.share}</span>}
            {!phone && line.requests && <span className="usage-lane__fact tabular">{line.requests}</span>}
            {!phone && line.fastExtra && <span className="usage-lane__fact tabular">{line.fastExtra}</span>}
          </div>
          <Cells {...props} runtime={line.runtime} max={max} />
          <div className="usage-lane__sum tabular">
            <b>{line.amount}</b>
            {!phone && <span className="usage-tick">{line.share}</span>}
          </div>
        </div>
      ))}
      {phone && <TimeScale buckets={data.buckets} count={3} />}
    </div>
  );
}

/** The labels stand below their own columns. */
function PlotScale({ buckets, count, active }: { buckets: readonly UsageBucket[]; count: number; active: number | null }) {
  return (
    <div className="usage-plot__scale tabular">
      {labelSlots(buckets.length, count).map(i => (
        <span key={i} className={active === i ? "usage-plot__label usage-plot__label--on" : "usage-plot__label"}
          style={{ left: `clamp(0px, calc(${((i + 0.5) / buckets.length) * 100}% - 28px), calc(100% - 56px))`, textAlign: i === 0 ? "left" : i === buckets.length - 1 ? "right" : "center" }}>
          {buckets[i]!.label}
        </span>
      ))}
    </div>
  );
}

/** Grid lines, axis and time scale around `children`, which draw the marks. */
function Plot({ kind, buckets, max, height, tip, children }: {
  kind: "bars" | "line";
  buckets: readonly UsageBucket[]; max: number; height: number;
  tip: (bucket: UsageBucket, index: number) => React.ReactNode; children: (top: number, active: number | null) => React.ReactNode;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const ticks = axisTicks(max);
  const top = ticks.at(-1)!;
  return (
    <div className="usage-plot">
      <div className="usage-plot__axis tabular" style={{ height }}>
        {ticks.map(tick => <span key={tick} style={{ bottom: `${(tick / top) * 100}%` }}>{axisLabel(tick)}</span>)}
      </div>
      <div ref={ref} className="usage-plot__main">
        <div className="usage-plot__area" style={{ height }} onMouseLeave={() => setActive(null)}>
          {ticks.map(tick => <i key={tick} className="usage-plot__line" style={{ bottom: `${(tick / top) * 100}%` }} />)}
          {children(top, active)}
          <div className="usage-plot__hits">
            {buckets.map((bucket, i) => (
              <button key={bucket.key} type="button" tabIndex={-1} aria-label={bucket.label}
                className={active === i ? "usage-plot__hit usage-plot__hit--on" : "usage-plot__hit"}
                onMouseEnter={() => setActive(i)} onClick={() => setActive(i)} />
            ))}
          </div>
          {active !== null && buckets[active] && (
            <Tooltip at={active} count={buckets.length} beside>
              <span className="usage-tip__title">{title(buckets[active])}</span>
              {tip(buckets[active], active)}
            </Tooltip>
          )}
        </div>
        <PlotScale buckets={buckets} count={labelCount(kind, width)} active={active} />
      </div>
    </div>
  );
}

function Stacked({ data, metric, phone, narrow }: ChartProps & { narrow: boolean }) {
  const [focus, setFocus] = useState<RuntimeLabel | null>(null);
  const { buckets, activeRuntimes } = data;
  const focused = focus && activeRuntimes.includes(focus) ? focus : null;
  const reported = buckets.findIndex(b => !b.missing);
  const max = Math.max(0, ...buckets.map(b => metricSum([b], activeRuntimes, metric) ?? 0));
  return (
    <div data-testid="usage-chart-stacked" className="usage-stacked">
      <div className={`usage-stacked__cards${phone || narrow ? " usage-stacked__cards--two" : ""}`}>
        {chartLines(data, metric).map(line => {
          const on = focused === line.runtime;
          return (
            <button key={line.runtime} type="button" data-testid={`stacked-focus:${line.runtime}`} aria-pressed={on}
              className={`usage-stacked__card${on ? " usage-stacked__card--on" : focused ? " usage-stacked__card--off" : ""}`}
              onClick={() => setFocus(on ? null : line.runtime)}>
              <span className="usage-stacked__name">
                <i style={{ background: chartColor(line.runtime) }} />
                <RuntimeLogo runtime={line.runtime} size={14} />
                <span className="truncate">{line.runtime}</span>
                <span className="usage-tick tabular">{line.share}</span>
              </span>
              <b className="tabular">{line.amount}</b>
              <span className="usage-stacked__facts tabular">
                <span>{line.requests}</span>{on && <span className="usage-stacked__focus">已聚焦</span>}
              </span>
            </button>
          );
        })}
      </div>
      <Plot kind="bars" buckets={buckets} max={max} height={phone ? 156 : 196} tip={bucket => (
        <>
          {!bucket.missing && activeRuntimes.filter(rt => (bucket.byRuntimeTokens[rt] ?? 0) > 0).map(rt => (
            <span key={rt} className="usage-tip__row">
              <span><i style={{ background: chartColor(rt) }} />{rt}</span><span>{exactValue(bucket, [rt], metric)}</span>
            </span>
          ))}
          <span className="usage-tip__row"><span>合计</span><b>{exactValue(bucket, activeRuntimes, metric)}</b></span>
        </>
      )}>
        {(top, active) => (
          <div className="usage-bars">
            {reported > 0 && <span className="usage-plot__missing" style={{ width: `${(reported / buckets.length) * 100}%` }}>暂无数据</span>}
            {buckets.map((bucket, i) => (
              <div key={bucket.key}>
                {activeRuntimes.map(rt => {
                  const value = values(bucket, metric)[rt] ?? 0;
                  return value > 0 && (
                    <span key={rt} style={{
                      height: `${(value / top) * 100}%`, background: chartColor(rt), opacity: focused && focused !== rt ? 0.14 : active !== null && active !== i ? 0.28 : 1,
                    }} />
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </Plot>
    </div>
  );
}

function Cumulative(props: ChartProps & { narrow: boolean }) {
  const { data, metric, phone, narrow } = props;
  const { buckets, activeRuntimes } = data;
  const max = useMax(data, metric);
  let total = 0;
  let partial = false;
  const points = buckets.map(bucket => {
    total += metricSum([bucket], activeRuntimes, metric) ?? 0;
    partial ||= bucket.missing === true || (metric === "cost" && activeRuntimes.some(rt => (bucket.byRuntimeUnpriced?.[rt] ?? 0) > 0));
    return { missing: bucket.missing === true, amount: total, partial };
  });
  return (
    <div data-testid="usage-chart-cumulative-matrix" className={`usage-cumulative${phone || narrow ? " usage-cumulative--column" : ""}`}>
      <div className="usage-cumulative__curve">
        <div className="usage-row"><span className="usage-heading">{metric === "tokens" ? "累计 token" : "累计费用"}</span><span className="usage-tick">虚线表示均匀速率</span></div>
        <Plot kind="line" buckets={buckets} max={total} height={178} tip={(bucket, i) => (
          bucket.missing ? <span>暂无数据</span> : <>
            <b>{exactValue(bucket, activeRuntimes, metric)}</b>
            <span className="usage-tip__row"><span>{points[i]!.partial ? "累计（部分）" : "累计"}</span><b>{fullValue(points[i]!.amount, metric)}</b></span>
          </>
        )}>
          {top => {
            const y = (amount: number) => 100 - (amount / top) * 100;
            const slot = 100 / Math.max(1, points.length);
            // Time without a report leaves a gap, not a fall back to zero.
            const runs: string[] = [];
            let run = "";
            points.forEach((point, i) => {
              if (point.missing) { if (run) runs.push(run); run = ""; return; }
              const before = i > 0 ? points[i - 1]!.amount : 0;
              run += `${run ? "L" : `M${i * slot},${y(before)}L`}${i * slot},${y(point.amount)}L${(i + 1) * slot},${y(point.amount)}`;
            });
            if (run) runs.push(run);
            return (
              <svg className="usage-curve" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="累计曲线">
                <line x1="0" y1="100" x2="100" y2={y(total)} className="usage-curve__even" />
                {runs.map(path => (
                  <React.Fragment key={path}>
                    <path className="usage-curve__fill" d={`${path}V100H${path.slice(1).split(",")[0]}Z`} />
                    <path className="usage-curve__line" d={path} />
                  </React.Fragment>
                ))}
              </svg>
            );
          }}
        </Plot>
      </div>
      <div className="usage-cumulative__matrix" data-testid="usage-matrix">
        <div className="usage-row">
          <span className="usage-heading">活跃密度</span>
          <span className="usage-legend">少{[0, 1 / 3, 2 / 3, 1].map(level => <i key={level} style={{ opacity: 0.18 + level * 0.82 }} />)}多</span>
        </div>
        {activeRuntimes.map(rt => (
          <div key={rt} className="usage-matrix-row">
            <span className="usage-matrix-row__name"><RuntimeLogo runtime={rt} size={14} /><span className="truncate">{rt}</span></span>
            <Cells {...props} runtime={rt} max={max} matrix />
          </div>
        ))}
        <div className="usage-matrix-row"><span className="usage-matrix-row__name" /><TimeScale buckets={buckets} count={3} /></div>
      </div>
    </div>
  );
}

function rangeText(buckets: readonly UsageBucket[], hourly: boolean): string {
  const [first, last] = [title(buckets[0]!), title(buckets.at(-1)!)];
  if (!hourly || buckets.length === 1) return first === last ? first : `${first} – ${last}`;
  const [start] = first.split(" – ");
  const [from, end] = last.split(" – ");
  return end ? `${start} – ${from!.replace(/\S+$/, end)}` : `${start} – ${last}`;
}

export function UsageChart({ data, metric, style, phone }: ChartProps & { style: UsageChartStyle }) {
  const [ref, width] = useWidth<HTMLElement>();
  const hourly = data.range === "24h";
  const chart = { data, metric, phone, narrow: width > 0 && width < 800 };
  return (
    <section ref={ref} className="usage-chart" data-testid="usage-chart">
      <div className="usage-row">
        <span className="usage-heading">{hourly ? "每小时" : "每天"}{metric === "cost" ? "费用" : " token"}</span>
        <span className="usage-tick tabular">{rangeText(data.buckets, hourly)} · {metric === "cost" ? "US$" : "token"}</span>
      </div>
      {style !== "stacked" && data.buckets.some(b => b.missing) && <span className="usage-tick" data-testid="usage-chart-missing">空白时段暂无数据</span>}
      {style === "stacked" ? <Stacked {...chart} /> : style === "cumulative_matrix" ? <Cumulative {...chart} /> : <Swimlanes {...chart} />}
    </section>
  );
}
