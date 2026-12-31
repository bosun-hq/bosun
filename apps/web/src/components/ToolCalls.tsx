import { Fragment, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { itemOfStep } from "@bosun/client-core";

import { pathInProject } from "../files/paths.ts";
import { copyText, useFlash } from "../markdown/CodeBlock.tsx";
import { MessageLinksContext } from "../markdown/context.ts";
import { edgesOf, listScrolls, nextFollowing, PIN_MS, START_EDGES } from "../timeline/step-scroll.ts";
import { TICKER_IDLE, tickerStep, type TickerState } from "../timeline/run-ticker.ts";
import {
  followTail, holdTail, lineLabel, lineText, pinsLabel, pinsText, reveal, revealPins, showAll, windowLabel, windowOf,
  type WindowState, type WindowStep,
} from "../timeline/run-window.ts";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { liveThoughtPreview, opens, thoughtDuration, thoughtGroupRow, type ThoughtRow } from "../timeline/thought-row.ts";
import { callLabel, callState, commandLine, runHeader, runMarks, type CallState, type ToolCall } from "../timeline/tool-run.ts";
import type { ThoughtPart, WorkRow } from "../timeline/work.ts";
import { Icon } from "./Icon.tsx";
import { MessageFiles } from "./Pictures.tsx";

const OUTPUT_HEAD = 1_200;
const OUTPUT_HEAD_LINES = 10;

/** The start of an output, by characters and by lines, never cutting a surrogate pair. */
function outputHead(text: string): string {
  const lines = text.slice(0, OUTPUT_HEAD).split("\n", OUTPUT_HEAD_LINES + 1);
  if (text.length <= OUTPUT_HEAD && lines.length <= OUTPUT_HEAD_LINES) return text;
  const head = lines.slice(0, OUTPUT_HEAD_LINES).join("\n").replace(/[\uD800-\uDBFF]$/, "");
  return `${head}\n…`;
}

const stateWords: Record<CallState, string> = {
  running: "进行中", ok: "已完成", failed: "失败", declined: "已拒绝", interrupted: "已中断", unknown: "未完成",
};

export function Chevron({ open, size = 14 }: { open: boolean; size?: number }) {
  return <span className="work-chevron" data-open={open || undefined}><Icon name="chevron-right" size={size} /></span>;
}

export const ThinkingDot = () => <span className="thinking-dot" aria-hidden="true" />;

export function StateMark({ state }: { state: CallState }) {
  return (
    <span className="work-state" data-state={state} aria-hidden="true">
      {state === "ok" && <Icon name="check" size={14} />}
      {(state === "failed" || state === "declined") && <Icon name="x" size={14} />}
      {state === "running" && <Icon name="spinner" size={14} />}
      {state === "interrupted" && <Icon name="stop-circle" size={14} />}
    </span>
  );
}

function tileIcon(call: ToolCall): string | undefined {
  if (call.thought) return undefined;
  if (call.kind === "shell") return "terminal-prompt";
  if (call.kind === "step") return call.app === "browser" ? "globe" : "monitor";
  return undefined;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [result, flash] = useFlash<"copied" | "failed">();
  const shown = result === "copied" ? "已复制" : result === "failed" ? "无法复制" : "复制";
  return (
    <button
      type="button"
      className="work-copy"
      aria-label={result ? shown : label}
      {...(result ? { "data-result": result } : {})}
      onClick={() => void copyText(text).then(() => flash("copied"), () => flash("failed"))}
    >
      <Icon name={result === "copied" ? "check" : "copy"} size={13} />
      <span>{shown}</span>
    </button>
  );
}

function Output({ call, failed }: { call: ToolCall; failed: boolean }) {
  const [all, setAll] = useState(false);
  const text = call.output!;
  const head = outputHead(text);
  const clipped = head !== text;
  return (
    <>
      <div className="work-output__head">
        <span>输出</span>
        {clipped && all && <button type="button" className="btn btn--secondary work-small" onClick={() => setAll(false)}>收起输出</button>}
        <CopyButton label="复制输出" text={text} />
      </div>
      <pre className="work-output" data-failed={failed || undefined}>{all ? text : head}</pre>
      {clipped && !all && (
        <button type="button" className="btn btn--secondary work-small" onClick={() => setAll(true)}>显示全部输出</button>
      )}
      {call.outputTruncated && (all || !clipped) && <span className="work-note">输出在记录中已截断</span>}
    </>
  );
}

/** What is in an opened row. */
function CallDetail({ call, state }: { call: ToolCall; state: CallState }) {
  return (
    <div className="work-detail">
      {call.code && (
        <div className="work-command">
          <code tabIndex={0}>{call.code}</code>
          <CopyButton label={call.kind === "shell" ? "复制命令" : "复制参数"} text={call.code} />
        </div>
      )}
      {call.args && (
        <div className="work-args" tabIndex={0} role="group" aria-label="参数">
          {call.args.map(([name, value]) => <div key={name}><span>{name}</span> <code>{value}</code></div>)}
        </div>
      )}
      {call.output
        ? <Output call={call} failed={state === "failed"} />
        : <div className="work-empty">{state === "running" ? "运行中…" : state === "unknown" ? "没有记录到结果" : "没有输出"}</div>}
    </div>
  );
}

const thoughtOf = (parts: readonly ThoughtPart[]): ThoughtRow => thoughtGroupRow(parts);

function CallLine({ call, tiled, turn }: { call: ToolCall; tiled: boolean; turn: boolean }) {
  const [chosen, setChosen] = useState<boolean>();
  const thought = call.thought && thoughtOf(call.thought);
  const canOpen = !thought || opens(thought);
  const open = canOpen && (chosen ?? call.status === "failed");
  const state = callState(call, turn, thought?.mode === "streaming");
  const elapsed = useElapsed(state === "running" && !thought, call.startedAt);
  const exit = !call.noMatches && call.exitCode ? call.exitCode : undefined;
  const icon = tileIcon(call);
  const { openFile, pictures } = useContext(MessageLinksContext);
  const file = openFile && call.path && call.kind !== "list" && call.kind !== "search" ? pathInProject(call.path, pictures?.projectRoot ?? "") : undefined;
  const line: ReactNode = thought
    ? thought.mode === "none" ? "" : thought.label
    : call.description ?? (call.verb
      ? <><span className="work-verb">{call.verb} </span>{call.target}{call.after}</>
      : call.kind === "shell"
        ? <>运行 <code>{commandLine(call.code ?? "")}</code></>
        : <>{call.summary}{call.after}</>);
  const words = [
    thought ? line : call.description ?? callLabel(call),
    call.path ? `路径 ${call.path}` : "", stateWords[state], exit ? `退出码 ${exit}` : "", call.duration,
  ].filter(Boolean).join("，");
  const row = (
    <>
      <StateMark state={state} />
      {tiled && <span className="work-tile" data-empty={!icon || undefined}>{icon && <Icon name={icon} size={12} />}</span>}
      <span className="work-line__text">{line}</span>
      {call.noMatches && <span className="work-line__note">无匹配</span>}
      {exit && <span className="work-line__note work-line__note--bad">退出码 {exit}</span>}
      {(state === "declined" || state === "interrupted" || state === "unknown") && <span className="work-line__note">{stateWords[state]}</span>}
      {(call.duration || elapsed) && <span className="work-line__note tabular">{call.duration || elapsed}</span>}
      {canOpen && <Chevron open={open} />}
    </>
  );
  return (
    <div className="work-step" data-testid={`tool-step:${call.id}`}>
      <div className="work-step__row">
        {canOpen ? (
          <button
            type="button"
            className="work-line"
            data-running={state === "running" || undefined}
            data-thought={thought ? true : undefined}
            aria-expanded={open}
            aria-label={words}
            title={call.path}
            onClick={() => setChosen(!open)}
          >
            {row}
          </button>
        ) : (
          <div className="work-line" data-thought="true">{row}</div>
        )}
        {file && (
          <button type="button" className="work-icon" data-testid={`call-open-file:${call.id}`} aria-label={`查看文件 ${file}`} title={`查看文件 ${file}`} onClick={() => openFile!(file)}>
            <Icon name="file" size={12} />
          </button>
        )}
      </div>
      {call.attachments && <div className="work-files"><MessageFiles itemId={itemOfStep(call.id)} files={call.attachments} /></div>}
      {open && (thought
        ? <div className="work-detail"><div className="work-thought">{opens(thought) && <MarkdownBody markdown={thought.text} streaming={thought.mode === "streaming"} size="card" />}</div></div>
        : <CallDetail call={call} state={state} />)}
    </div>
  );
}

const readVerbs = { read: "读取文件", search: "搜索", list: "列出目录" } as const;
type ReadGroup = { id: string; title: string; ids: string[] };

/** Three or more reads of one kind in a row are one line, unless the run is nothing else. */
function readGroups(calls: readonly ToolCall[], gapBefore: (id: string) => boolean, whole: boolean): Map<string, ReadGroup> {
  const kindOf = (call: ToolCall) =>
    call.status === "ok" && !call.exitCode && !call.thought && !call.attachments && (call.kind === "read" || call.kind === "search" || call.kind === "list")
      ? call.kind : undefined;
  const groups = new Map<string, ReadGroup>();
  for (let start = 0; start < calls.length;) {
    const kind = kindOf(calls[start]!);
    let end = start + 1;
    while (kind && end < calls.length && !gapBefore(calls[end]!.id) && kindOf(calls[end]!) === kind) end++;
    if (kind && end - start >= 3 && !(whole && end - start === calls.length)) {
      const ids = calls.slice(start, end).map(call => call.id);
      const group = { id: ids[0]!, title: `${readVerbs[kind]} · ${ids.length} 次`, ids };
      for (const id of ids) groups.set(id, group);
    }
    start = end;
  }
  return groups;
}

function MoreLine({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="work-line work-line--more" aria-label={label} onClick={onClick}>
      <span className="work-state"><Icon name="chevron-down" size={14} /></span>
      <span className="work-line__text">{children}</span>
    </button>
  );
}

/**
 * The rows of a run, or of one call. A long run shows its newest steps and the ones that failed or still run, and a list of
 * more than eight rows scrolls on its own and follows its end. `auto`: a failure opened the run, so only failures show.
 */
function CallList({ calls, turn, auto = false, onClose }: { calls: readonly ToolCall[]; turn: boolean; auto?: boolean; onClose?: () => void }) {
  const [state, setState] = useState<WindowState>({});
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [edges, setEdges] = useState(START_EDGES);
  const area = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastTop = useRef(0);
  const pinnedUntil = useRef(0);

  const rows = calls.filter(call => !call.thought || thoughtOf(call.thought).mode !== "none");
  const steps: WindowStep[] = rows.map(call => ({
    id: call.id, failed: call.status === "failed" || call.status === "declined", running: call.status === "running" && turn,
  }));
  const view = windowOf(steps, state, auto);
  const byId = new Map(rows.map(call => [call.id, call]));
  const shown = view.ids.map(id => byId.get(id)!);
  const gaps = new Map(view.lines.map(line => [line.before, line]));
  const groups = readGroups(shown, id => gaps.has(id), !!onClose && shown.length === rows.length);
  const groupOpen = (group: ReadGroup) => group.ids.map(id => opened[id]).find(choice => choice !== undefined) ?? false;
  const visible = shown.filter(call => {
    const group = groups.get(call.id);
    return !group || group.id === call.id || groupOpen(group);
  });
  const tiled = shown.some(tileIcon);
  const scrolls = listScrolls(visible.length);

  // The end is followed while the run goes on, unless the reader scrolled away from it.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || !scrolls || !turn || !following.current) return;
    pinnedUntil.current = Date.now() + PIN_MS;
    el.scrollTop = el.scrollHeight;
  }, [rows.length, scrolls, turn]);

  const readOlder = (next: WindowState) => {
    following.current = false;
    setState(holdTail(steps, next));
  };

  const list = visible.map(call => {
    const gap = gaps.get(call.id);
    const group = groups.get(call.id);
    return (
      <Fragment key={call.id}>
        {gap && <MoreLine label={lineLabel(gap)} onClick={() => readOlder(reveal(steps, state, gap.key, auto))}>{lineText(gap)}</MoreLine>}
        {group?.id === call.id && (
          <button
            type="button"
            className="work-line"
            aria-expanded={groupOpen(group)}
            onClick={() => {
              const next = !groupOpen(group);
              setOpened(now => ({ ...now, ...Object.fromEntries(group.ids.map(id => [id, next])) }));
            }}
          >
            <StateMark state="ok" />
            <span className="work-line__text">{group.title}</span>
            <Chevron open={groupOpen(group)} />
          </button>
        )}
        {(!group || groupOpen(group)) && <CallLine call={call} tiled={tiled} turn={turn} />}
      </Fragment>
    );
  });

  return (
    <div className="work-list">
      {view.mode === "failures" && (
        <MoreLine label={`查看全部 ${view.total} 步`} onClick={() => setState(showAll)}>查看全部 {view.total} 步</MoreLine>
      )}
      {view.pinsHidden > 0 && <MoreLine label={pinsLabel(view)} onClick={() => readOlder(revealPins(state))}>{pinsText(view)}</MoreLine>}
      <div className="work-area" data-scrolls={scrolls || undefined} data-above={(scrolls && edges.top) || undefined} data-below={(scrolls && edges.bottom) || undefined}>
        <div
          ref={area}
          className="work-rows"
          {...(scrolls ? { tabIndex: 0 } : {})}
          role="group"
          aria-label={windowLabel(view)}
          onScroll={event => {
            const el = event.currentTarget;
            const next = edgesOf(el.scrollTop, el.clientHeight, el.scrollHeight);
            const was = following.current;
            following.current = nextFollowing(was, { moved: el.scrollTop !== lastTop.current, edges: next, pinned: Date.now() < pinnedUntil.current });
            lastTop.current = el.scrollTop;
            if (next.top !== edges.top || next.bottom !== edges.bottom) setEdges(next);
            // Away from the end, a new step goes below the rows being read.
            if (following.current !== was) setState(now => following.current ? followTail(now) : holdTail(steps, now));
          }}
        >
          {list}
        </div>
      </div>
      {onClose && <button type="button" className="work-line work-line--close" onClick={onClose}>收起</button>}
    </div>
  );
}

/** The newest step of a live run that is shut. Each stays for a moment, so many fast steps do not flicker. */
function Ticker({ calls }: { calls: readonly ToolCall[] }) {
  const work = calls.filter(call => !call.thought);
  const latest = work.at(-1)?.id ?? null;
  const [state, setState] = useState<TickerState>(TICKER_IDLE);
  useEffect(() => {
    const next = tickerStep(state, latest, Date.now());
    if (next.state !== state) setState(next.state);
    if (next.wait === undefined) return;
    const timer = setTimeout(() => setState(now => tickerStep(now, latest, Date.now()).state), next.wait);
    return () => clearTimeout(timer);
  }, [latest, state]);
  const call = work.find(c => c.id === state.shown) ?? work.at(-1);
  const elapsed = useElapsed(call !== undefined && callState(call, true) === "running", call?.startedAt);
  if (!call) return null;
  const icon = tileIcon(call);
  return (
    <span className="work-ticker" key={call.id}>
      <StateMark state={callState(call, true)} />
      {icon && <span className="work-tile"><Icon name={icon} size={12} /></span>}
      <span className="work-line__text">{callLabel(call)}</span>
      {elapsed && <span className="work-run__clock">{elapsed}</span>}
    </span>
  );
}

/** Commands and tools that ran one after another: one call is its own row, more are a sentence that opens to them. */
export function ToolRunRow({ row, waiting, desktop, thinking }: {
  row: Extract<WorkRow, { kind: "calls" }>;
  /** The thread waits for the user. */
  waiting: boolean;
  desktop: boolean;
  /** All calls ended and the agent thinks about what is next: the words for that. */
  thinking?: string | undefined;
}) {
  const { calls } = row;
  const [chosen, setChosen] = useState<boolean>();
  const head = useRef<HTMLButtonElement>(null);
  const failed = calls.some(call => call.status === "failed");
  const open = chosen ?? failed;
  const turn = row.turn && !waiting;
  const header = runHeader(calls, {
    live: row.trailing && !waiting && !thinking,
    turn,
    waiting: row.turn && waiting,
    thinking: !thinking && turn && calls.some(call => call.thought?.at(-1)?.streaming),
  });
  if (desktop && calls.length === 1) {
    return <div className="work" data-testid={`tool-run:${row.id}`}><CallList calls={calls} turn={turn} /></div>;
  }
  const marks = runMarks(header);
  const showMarks = header.failed > 0 || header.declined > 0 || header.interrupted > 0 || (header.waiting > 0 && header.count > header.waiting);
  const close = () => {
    setChosen(false);
    requestAnimationFrame(() => head.current?.scrollIntoView?.({ block: "nearest" }));
  };
  return (
    <div className="work" data-testid={`tool-run:${row.id}`}>
      <button
        type="button"
        ref={head}
        className="work-run"
        data-live={header.live || !!thinking || undefined}
        aria-expanded={open}
        aria-label={[header.sentence, marks, header.succeeded ? "已完成" : ""].filter(Boolean).join("，")}
        onClick={() => setChosen(!open)}
      >
        {desktop ? (
          <>
            <span className="work-run__lead">
              {header.live || thinking ? <ThinkingDot />
                : header.succeeded ? <span className="work-run__ok"><Icon name="check" size={13} /></span>
                : <Chevron open={open} size={12} />}
            </span>
            <span className="work-run__sentence">{header.sentence}</span>
            {showMarks && <span className="work-run__marks" data-failed={header.failed > 0 || undefined}>· {marks}</span>}
            {(header.succeeded || header.live || thinking) && <Chevron open={open} size={12} />}
            {header.live && !open && <Ticker calls={calls} />}
          </>
        ) : (
          <>
            {header.live && <ThinkingDot />}
            <span className="work-run__sentence">工作记录 · {calls.length} 步</span>
            {header.latest && !open && <span className="work-run__preview">{header.latest}</span>}
            <Chevron open={open} size={12} />
          </>
        )}
        {thinking && <ThinkingNote label={thinking} />}
      </button>
      {open && (
        <div className="work-opened">
          <CallList calls={calls} turn={turn} auto={chosen === undefined && failed} onClose={close} />
        </div>
      )}
    </div>
  );
}

/** "3 秒", counted from `from` while `active`. Empty in the first second. */
export function useElapsed(active: boolean, from?: number): string {
  const [now, setNow] = useState(() => Date.now());
  const [start, setStart] = useState(now);
  useEffect(() => {
    if (!active) return;
    setStart(Date.now());
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const elapsed = now - (from ?? start);
  return active && elapsed >= 1000 ? thoughtDuration(elapsed) : "";
}

/** The mark of a run that goes on: four dots that take turns. */
const Working = () => <span className="working" aria-hidden="true"><i /><i /><i /><i /></span>;

/** Thinking after the calls of a run, in the line of the run. */
function ThinkingNote({ label }: { label: string }) {
  const elapsed = useElapsed(true);
  return (
    <span className="work-run__thinking" data-testid="thread-running-indicator">
      <span>{label}</span>
      {elapsed && <span className="work-run__clock">{elapsed}</span>}
    </span>
  );
}

/** "思考了 12 秒", which opens to the text. `live`: the agent goes on from this thought, and these are the words for that. */
export function ThoughtLine({ row, live }: { row: Extract<WorkRow, { kind: "thought" }>; live?: string | undefined }) {
  const [open, setOpen] = useState(false);
  const settled = thoughtOf(row.parts);
  const streaming = settled.mode === "streaming" || live !== undefined;
  const thought: ThoughtRow = streaming
    ? { mode: "streaming", label: live ?? "思考中", text: opens(settled) ? settled.text : "" }
    : settled;
  // A thought that ended has the time of its end.
  const [first] = row.parts;
  const [from] = useState(first!.streaming ? first!.startedAt : first!.startedAt - first!.ms);
  const elapsed = useElapsed(streaming, from);
  if (thought.mode === "none") return null;
  const clock = elapsed && <span className="work-run__clock">{elapsed}</span>;
  if (!opens(thought)) {
    return <div className="work"><div className="work-run" data-thinking={streaming || undefined}>{streaming && <Working />}<span className="work-run__sentence">{thought.label}</span>{clock}</div></div>;
  }
  const preview = streaming && !open ? liveThoughtPreview(thought.text) : undefined;
  return (
    <div className="work" data-testid={`thought:${row.id}`}>
      <button type="button" className="work-run" data-thinking={streaming || undefined} aria-expanded={open} onClick={() => setOpen(!open)}>
        {streaming && <Working />}
        <span className="work-run__sentence">{thought.label}</span>
        {preview && <span className="work-run__preview">· {preview}</span>}
        {clock}
        <Chevron open={open} size={12} />
      </button>
      {open && <div className="work-opened work-opened--text"><MarkdownBody markdown={thought.text} streaming={streaming} size="card" /></div>}
    </div>
  );
}

/** What stands where the answer will be, until there is something to show. */
export function ThinkingLine({ label = "思考中" }: { label?: string }) {
  const elapsed = useElapsed(true);
  return (
    <div className="work-run" data-thinking="true" data-testid="thread-running-indicator">
      <Working />
      <span className="work-run__sentence">{label}</span>
      {elapsed && <span className="work-run__clock">{elapsed}</span>}
    </div>
  );
}
