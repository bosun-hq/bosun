import { useId } from "react";
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@/ui/chart";
import { Skeleton } from "@/ui/skeleton";

const POINTS = 60;
const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const minute = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const compact = new Intl.NumberFormat("en", { notation: "compact" });

/** The averages of `step` seconds each. They start at whole multiples of `step`, so that a point keeps its value while the chart moves on. */
function averages(values: number[], from: number, step: number) {
  const points: { at: number; value: number }[] = [];
  for (let at = Math.ceil(from / step) * step; at + step <= from + values.length; at += step) {
    const part = values.slice(at - from, at - from + step);
    points.push({ at, value: Math.round(part.reduce((sum, value) => sum + value, 0) / step * 10) / 10 });
  }
  return points;
}

/** `values` are the counts of each second up to `end`, and may be fewer than `seconds`. */
export function LoadChart({ title, name, unit, values, end, seconds }: { title: string; name: string; unit: string; values?: number[]; end?: number; seconds: number }) {
  const gradient = useId();
  const step = seconds / POINTS, tickEvery = seconds > 60 ? 60 : 15;
  const points = values && end ? averages(values, end - values.length, step) : [];
  const last = Math.floor((end ?? 0) / step) * step - step, first = last - seconds + step;
  const ticks = Array.from({ length: Math.ceil(seconds / tickEvery) }, (_, index) => (Math.ceil(first / tickEvery) + index) * tickEvery).filter(at => at <= last);
  return (
    <section className="flex min-w-0 flex-col rounded-[20px] border border-[var(--border-light)] bg-card p-4 sm:p-5 shadow-[var(--shadow-card)]">
      <header className="mb-5 flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="font-medium text-[15px] text-foreground leading-6">{title}</h2>
          <p className="text-muted-foreground text-xs leading-5">{step > 1 ? `每个点是 ${step} 秒的平均值` : "每个点是 1 秒"}</p>
        </div>
        <span className="shrink-0 pt-0.5 font-medium text-[11px] text-[var(--text-helper)]">{unit}</span>
      </header>
      {!values ? <Skeleton className="h-56 w-full rounded-xl" /> : (
        <ChartContainer config={{ value: { label: name, color: "var(--chart-ink)" } }} role="group" aria-label={`${title}，${unit}`} className="aspect-auto h-56 w-full">
          <AreaChart accessibilityLayer data={points} margin={{ top: 8, right: 8, bottom: 0, left: -4 }}>
            <defs>
              <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--color-value)" stopOpacity={0.11} />
                <stop offset="100%" stopColor="var(--color-value)" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid vertical={false} stroke="var(--chart-grid)" />
            <XAxis dataKey="at" type="number" domain={[first, last]} ticks={ticks} interval="preserveStartEnd" minTickGap={24} tickMargin={10} tickLine={false} axisLine={{ stroke: "var(--chart-baseline)" }}
              tickFormatter={(at: number) => (tickEvery < 60 ? clock : minute).format(at * 1000)} />
            <YAxis axisLine={false} tickLine={false} allowDecimals={false} tickCount={5} tickFormatter={(value: number) => compact.format(value)} width={40} />
            <ChartTooltip isAnimationActive={false} cursor={{ stroke: "var(--border-default)", strokeWidth: 1 }}
              content={<ChartTooltipContent labelFormatter={(_, payload) => clock.format(payload[0]?.payload.at * 1000)} />} />
            <Area type="monotone" dataKey="value" stroke="var(--color-value)" fill={`url(#${gradient})`} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"
              activeDot={{ r: 4.5, strokeWidth: 2, stroke: "var(--card)" }} isAnimationActive={false} />
          </AreaChart>
        </ChartContainer>
      )}
    </section>
  );
}
