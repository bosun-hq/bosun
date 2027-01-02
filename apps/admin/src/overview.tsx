import { Activity, ArrowLeftRight, Cable, Clock3, Server, type LucideIcon } from "lucide-react";
import { parseAsStringLiteral, useQueryState } from "nuqs";
import { type ReactNode, useEffect, useState } from "react";
import type { Load } from "../../api/src/load.ts";
import { Skeleton } from "@/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/ui/toggle-group";
import { LoadChart } from "./load-chart";
import { PageTitle } from "./layout";

const EVERY_MS = 2000;
const NOW_SECONDS = 5;
// The API knows the last 5 minutes.
const ranges = { "1m": { seconds: 60, label: "1 分钟" }, "3m": { seconds: 180, label: "3 分钟" }, "5m": { seconds: 300, label: "5 分钟" } };
const rangeNames = ["1m", "3m", "5m"] as const;

const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });
const rate = (value: number) => (value < 10 ? number : whole).format(value);
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const mean = (values: number[]) => sum(values) / Math.max(1, values.length);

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

const panel = "min-w-0 rounded-[20px] border border-[var(--border-light)] bg-card p-4 sm:p-5 shadow-[var(--shadow-card)]";

function Metric({ title, value, unit, detail, icon: Icon }: { title: string; value?: string; unit?: string; detail: string; icon: LucideIcon }) {
  return (
    <div className={`${panel} flex items-start justify-between gap-4`}>
      <div className="min-w-0 space-y-1.5">
        <dt className="font-medium text-[13px] text-muted-foreground leading-5">{title}</dt>
        <dd className="font-medium text-[28px] text-foreground tabular-nums leading-9">
          {value === undefined ? <Skeleton className="h-9 w-20" /> : <>{value}{unit && <span className="ml-1.5 font-normal text-muted-foreground text-xs">{unit}</span>}</>}
        </dd>
        <dd className="text-muted-foreground text-xs leading-5">{detail}</dd>
      </div>
      <span aria-hidden="true" className="hidden size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--fill-weak)] sm:flex"><Icon className="size-4 text-muted-foreground" /></span>
    </div>
  );
}

function Panel({ title, note, children }: { title: string; note: string; children: ReactNode }) {
  return (
    <section className={`${panel} flex flex-col justify-between`}>
      <div>
        <h2 className="mb-4 font-medium text-[15px] text-foreground leading-6">{title}</h2>
        {children}
      </div>
      <p className="mt-4 border-[var(--border-light)] border-t pt-3 text-muted-foreground text-xs leading-5">{note}</p>
    </section>
  );
}

function Connections({ load }: { load?: Load }) {
  const total = load?.connections ?? 0, verified = load?.authenticated ?? 0;
  const rows = [
    { label: "已验证", value: verified, color: "var(--success)" },
    { label: "未验证", value: Math.max(0, total - verified), color: "var(--chart-other)" },
  ];
  return (
    <Panel title="连接概况" note="已验证的连接已经确认了账号和设备。">
      <p className="mb-4 flex items-baseline gap-2">
        {total ? <>
          <strong className="font-medium text-3xl text-foreground tabular-nums">{whole.format(verified / total * 100)}%</strong>
          <span className="text-muted-foreground text-xs">已验证的比例</span>
        </> : <span className="text-muted-foreground text-sm leading-9">{load ? "现在没有连接" : "正在加载"}</span>}
      </p>
      <dl className="space-y-1.5">
        {rows.map(({ label, value, color }) => (
          <div key={label} className="relative flex h-8 items-center justify-between gap-4 overflow-hidden rounded-lg px-2.5 text-xs">
            <span aria-hidden="true" className="absolute inset-y-0 left-0 rounded-lg bg-[var(--fill-default)]" style={{ width: `${total ? value / total * 100 : 0}%` }} />
            <dt className="relative flex items-center gap-2 text-[var(--text-subtitle)]"><span aria-hidden="true" className="size-2 rounded-full" style={{ background: color }} />{label}</dt>
            <dd className="relative font-medium font-mono text-foreground tabular-nums">{load ? whole.format(value) : <Skeleton className="h-4 w-8" />}</dd>
          </div>
        ))}
      </dl>
    </Panel>
  );
}

function Totals({ label, http, messages }: { label: string; http?: number[]; messages?: number[] }) {
  const rows = [{ name: "HTTP 请求", values: http }, { name: "WebSocket 消息", values: messages }];
  return (
    <Panel title={`最近 ${label}`} note="服务器重启后从头统计。">
      <dl className="space-y-2">
        {rows.map(({ name, values }) => (
          <div key={name} className="rounded-xl bg-[var(--fill-weak)] px-3.5 py-3">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--text-subtitle)] text-xs">{name}</dt>
              <dd className="font-medium font-mono text-foreground text-lg tabular-nums">{values ? whole.format(sum(values)) : "—"}</dd>
            </div>
            <dd className="mt-1 text-muted-foreground text-xs leading-5 tabular-nums">{values ? `平均 ${rate(mean(values))}/秒 · 最高 ${whole.format(Math.max(0, ...values))}/秒` : "正在加载"}</dd>
          </div>
        ))}
      </dl>
    </Panel>
  );
}

export function Overview() {
  const { load, failed } = useLoad();
  const [range, setRange] = useQueryState("range", parseAsStringLiteral(rangeNames).withDefault("5m"));
  const { seconds, label } = ranges[range];
  const http = load?.http.slice(-seconds), messages = load?.messages.slice(-seconds);
  const now = (values?: number[]) => values && rate(mean(values.slice(-NOW_SECONDS)));
  const peak = (values?: number[]) => `${label}内最高 ${values ? whole.format(Math.max(0, ...values)) : "—"}`;
  const end = load && load.from + load.http.length;
  const columns = "grid min-w-0 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(260px,1fr)]";
  return (
    <div>
      <PageTitle title="概览" detail="API 服务器的实时负载" />
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="inline-flex items-center gap-1.5 text-muted-foreground text-xs"><Clock3 className="size-3.5" aria-hidden="true" />每 2 秒更新，数字是最近 5 秒的平均值</p>
          <ToggleGroup type="single" value={range} onValueChange={value => { if (value) void setRange(value as typeof range); }} aria-label="时间范围">
            {rangeNames.map(name => <ToggleGroupItem key={name} value={name}>{ranges[name].label}</ToggleGroupItem>)}
          </ToggleGroup>
        </div>
        {failed && <p role="alert" className="rounded-2xl bg-destructive/10 p-4 text-destructive text-sm">{load ? "更新失败，下面是之前的数据。正在重试。" : "实时数据加载失败，正在重试。"}</p>}
        <dl className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          <Metric title="HTTP 请求（QPS）" value={now(http)} unit="次/秒" detail={peak(http)} icon={Activity} />
          <Metric title="WebSocket 消息" value={now(messages)} unit="条/秒" detail={peak(messages)} icon={ArrowLeftRight} />
          <Metric title="WebSocket 连接" value={load && whole.format(load.connections)} detail="手机、电脑和机器的连接" icon={Cable} />
          <Metric title="API 实例" value={load && whole.format(load.replicas)} detail="以上是所有实例的合计" icon={Server} />
        </dl>
        <div className={columns}>
          <LoadChart title="HTTP 请求" name="请求" unit="次/秒" values={http} end={end} seconds={seconds} />
          <Connections load={load} />
        </div>
        <div className={columns}>
          <LoadChart title="WebSocket 消息" name="消息" unit="条/秒" values={messages} end={end} seconds={seconds} />
          <Totals label={label} http={http} messages={messages} />
        </div>
      </div>
    </div>
  );
}
