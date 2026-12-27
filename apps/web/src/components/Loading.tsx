import React, { useEffect, useState, type ReactNode } from "react";
import type { BosunDataSource } from "@bosun/client-core";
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

export function SkeletonRows({ testId, label }: { testId: string; label: string }) {
  return (
    <div className="skeleton-rows" role="status" data-testid={testId}>
      {["68%", "52%", "80%"].map(width => <span key={width} style={{ width }} aria-hidden="true" />)}
      <p>{label}</p>
    </div>
  );
}

/** The main area on a first sign-in, until it is known which thread is the newest. */
export function OpeningThreads() {
  return useLoadPhase(true) === "idle" ? null : <SkeletonRows testId="opening-threads" label="正在读取线程…" />;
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
    return <SkeletonRows testId="sidebar-loading" label={phase === "slow" ? "正在等待同步线程列表，已超过 10 秒…" : "正在读取线程…"} />;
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
