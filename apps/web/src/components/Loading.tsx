import React, { useEffect, useState, type ReactNode } from "react";
import type { BosunDataSource, ThreadId } from "@bosun/client-core";
import { useMissingThread } from "../state/default-thread.ts";
import { Button } from "./kit.tsx";
import "../styles/loading.css";

/** A short wait shows nothing, and after ten seconds the page says what it waits for. */
export type LoadPhase = "idle" | "loading" | "slow";

export function useLoadPhase(busy: boolean): LoadPhase {
  const [phase, setPhase] = useState<LoadPhase>("idle");
  useEffect(() => {
    if (!busy) return;
    const timers = [setTimeout(() => setPhase("loading"), 300), setTimeout(() => setPhase("slow"), 10_000)];
    return () => {
      timers.forEach(clearTimeout);
      setPhase("idle");
    };
  }, [busy]);
  return busy ? phase : "idle";
}

export const SkeletonRow = ({ title, detail, mark = true }: { title: string; detail: string; mark?: boolean }) => (
  <div className="skeleton-row" aria-hidden="true">
    {mark && <i className="skeleton-row__mark" />}
    <div><i style={{ width: title }} /><i style={{ width: detail }} /></div>
  </div>
);

/** Rows in the shape of a list of threads or tasks. The words are on the screen once the wait is long. */
export function SkeletonRows({ testId, label, slow = false }: { testId: string; label: string; slow?: boolean }) {
  return (
    <div className="skeleton-rows" role="status" data-testid={testId}>
      {[["68%", "44%"], ["82%", "36%"], ["56%", "48%"]].map(([title, detail]) => (
        <SkeletonRow key={title} title={title!} detail={detail!} />
      ))}
      <p className={slow ? undefined : "sr-only"}>{label}</p>
    </div>
  );
}

const Lines = ({ widths }: { widths: readonly string[] }) => (
  <div className="skeleton-lines" aria-hidden="true">{widths.map(width => <i key={width} style={{ width }} />)}</div>
);

/** Where the first answer of a thread will be. */
export const AnswerSkeleton = () => <Lines widths={["78%", "64%", "42%"]} />;

/** As high as the composer of a thread, so nothing moves when the thread takes the place of this page. */
export const ComposerSkeleton = ({ desktop }: { desktop: boolean }) => (
  <div className={desktop ? "composer-skeleton composer-skeleton--desktop" : "composer-skeleton"} aria-hidden="true"><div><i /><i /></div></div>
);

/** Two turns and the composer. */
export const ThreadSkeletonBody = ({ desktop }: { desktop: boolean }) => (
  <>
    <div className="thread-skeleton__page" aria-hidden="true">
      <div className={desktop ? "timeline timeline--desktop" : "timeline timeline--phone"}>
        <div className="thread-skeleton__sent" style={{ width: "38%" }} />
        <Lines widths={["86%", "72%", "90%", "46%"]} />
        <div className="thread-skeleton__sent" style={{ width: "26%" }} />
        <Lines widths={["74%", "82%", "34%"]} />
      </div>
    </div>
    <ComposerSkeleton desktop={desktop} />
  </>
);

/** A thread that is on its way. */
export const ThreadSkeleton = ({ testId, desktop }: { testId: string; desktop: boolean }) => (
  <div className="thread-skeleton" role="status" data-testid={testId}>
    <span className="sr-only">正在读取线程…</span>
    <ThreadSkeletonBody desktop={desktop} />
  </div>
);

/** The main area on a first sign-in, until it is known which thread is the newest. */
export function OpeningThreads() {
  return useLoadPhase(true) === "idle" ? null : <ThreadSkeleton testId="opening-threads" desktop />;
}

/** In place of a thread that this device does not have: it may still be on its way, or there is none. */
export function AbsentThread({ source, threadId, desktop }: { source: BosunDataSource; threadId: ThreadId; desktop: boolean }) {
  const deleted = source.isThreadDeleted?.(threadId) === true;
  const connection = source.connection();
  const missing = useMissingThread(source, threadId);
  const waits = !deleted && !missing && (connection === "connected" || connection === "connecting" || connection === "reconnecting");
  const phase = useLoadPhase(waits);
  if (waits) return phase === "idle" ? null : <ThreadSkeleton testId="thread-loading" desktop={desktop} />;
  return <p className="thread-absent" role="status">{deleted ? "这个会话已被永久删除。" : "未找到对应对话线程。"}</p>;
}

/** Says that older threads are still on their way, under the ones that are there. */
export function MoreThreadsLoading({ source }: { source: BosunDataSource }) {
  if (source.connection() !== "connected" || !source.threadsLoading?.()) return null;
  return <p className="bosun-more-threads" role="status" data-testid="threads-syncing">正在同步历史会话…</p>;
}

/** What stands where the threads go while there are none: that they are on their way, that they could not be read, or `empty`. */
export function ThreadListState({ source, empty = null }: { source: BosunDataSource; empty?: ReactNode }) {
  const connection = source.connection();
  const loading = connection === "connecting" || connection === "reconnecting" || (connection === "connected" && source.threadsLoading?.() === true);
  const phase = useLoadPhase(loading);
  const [retrying, setRetrying] = useState(false);
  if (phase !== "idle") {
    return <SkeletonRows testId="sidebar-loading" slow={phase === "slow"} label={phase === "slow" ? "正在等待同步线程列表，已超过 10 秒…" : "正在读取线程…"} />;
  }
  if (loading) return null;
  if (connection !== "offline" || !source.reconnect) return empty;
  return (
    <div className="load-failure" role="alert" data-testid="sidebar-error">
      <p>读取线程列表失败，请检查连接后重试</p>
      <Button
        testId="sidebar-retry"
        compact
        label="重试"
        busyLabel="正在重试…"
        busy={retrying}
        onClick={() => {
          setRetrying(true);
          void source.reconnect!().catch(() => {}).finally(() => setRetrying(false));
        }}
      />
    </div>
  );
}
