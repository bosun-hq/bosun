import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { usageHeatmap, type BosunDataSource, type HeatMetric, type UsageFilter } from "@bosun/client-core";
import { SegmentedControl } from "../components/Primitives.tsx";
import "../styles/usage.css";

const METRICS: { id: HeatMetric; label: string }[] = [
  { id: "tokens", label: "Token" },
  { id: "requests", label: "请求" },
  { id: "costUsd", label: "费用" },
];
const WEEKDAYS = ["周一", "", "周三", "", "周五", "", "周日"];

/** The last year, whatever range the chart above shows. */
export function UsageHeatmap({ source, filter, version }: { source: BosunDataSource; filter: Omit<UsageFilter, "range">; version: number }) {
  const [metric, setMetric] = useState<HeatMetric>("tokens");
  const [chosen, setChosen] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const { machineId, runtime, account } = filter;
  const days = useMemo(
    () => source.usageCalendar?.({ machineId, runtime, ...(account && { account }) }) ?? [],
    // `version` counts the changes of the source.
    [source, machineId, runtime, account, version],
  );
  const now = new Date();
  const localDay = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  // A machine in another time zone can already be in the next day.
  const today = days.reduce((last, d) => (d.day > last ? d.day : last), localDay);
  const weeks = useMemo(() => usageHeatmap(days, today, metric), [days, today, metric]);
  const shown = weeks.length > 0;
  useLayoutEffect(() => {
    if (shown && scroller.current) scroller.current.scrollLeft = scroller.current.scrollWidth;
  }, [shown]);
  if (!shown) return null;
  const readout = weeks.flatMap(week => week.days).find(day => day && day.day === chosen)?.label ?? "";
  return (
    <section className="usage-heat" data-testid="usage-heatmap" aria-label="用量热力图">
      <div className="usage-heat__head">
        <div>
          <h2>用量热力图</h2>
          <p>最近 {weeks.length} 周的每日用量</p>
        </div>
        <SegmentedControl<HeatMetric> size="sm" label="热力图指标" testId="heat-metric" value={metric} items={METRICS}
          onChange={next => { setMetric(next); setChosen(null); }} />
      </div>
      <div className="usage-heat__body">
        <div className="usage-heat__weekdays">{WEEKDAYS.map((label, i) => <span key={i}>{label}</span>)}</div>
        <div ref={scroller} className="usage-heat__weeks" onMouseLeave={() => setChosen(null)}>
          {weeks.map(week => (
            <div key={week.start} className="usage-heat__week">
              <span className="usage-heat__month">{week.month}</span>
              {week.days.map((day, i) => day
                ? <button key={i} type="button" tabIndex={-1} data-testid={`heat-day:${day.day}`} data-level={day.level} aria-label={day.label}
                  className={chosen === day.day ? "usage-heat__day usage-heat__day--on" : "usage-heat__day"}
                  onMouseEnter={() => setChosen(day.day)} onClick={() => setChosen(day.day)} />
                : <i key={i} className="usage-heat__day" data-level={0} />)}
            </div>
          ))}
        </div>
      </div>
      <div className="usage-heat__foot">
        <span className="tabular" data-testid="heat-readout">{readout}</span>
        <span className="usage-heat__legend">少{[0, 1, 2, 3, 4].map(level => <i key={level} className="usage-heat__day" data-level={level} />)}多</span>
      </div>
    </section>
  );
}
