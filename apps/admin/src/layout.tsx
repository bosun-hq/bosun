import type { ReactNode } from "react";

export function BosunMark({ size = 24 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 64 64" fill="none" className="shrink-0">
      <path d="M20 8.5V55.5" stroke="var(--foreground)" strokeWidth="5" strokeLinecap="round" />
      <path d="M20 11H50L41.5 22.5L50 34H20Z" fill="var(--flag)" stroke="var(--flag)" strokeWidth="4" strokeLinejoin="round" />
      <circle cx="30.5" cy="22.5" r="3.8" fill="var(--background)" />
    </svg>
  );
}

/** One short task in the middle of the page. */
export function Centered({ title, detail, children }: { title: string; detail?: ReactNode; children?: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[368px] flex-col justify-center gap-7 px-6 pt-8 pb-[12vh]">
      <div className="flex flex-col items-center gap-2 text-center">
        <BosunMark size={48} />
        <h1 className="mt-3 font-semibold text-2xl leading-8">{title}</h1>
        {detail && <p className="text-balance text-muted-foreground text-sm leading-6">{detail}</p>}
      </div>
      {children}
    </main>
  );
}

/** Keeps its place while it is empty, so that the page does not move. */
export function Notice({ error, children }: { error?: boolean; children?: ReactNode }) {
  return (
    <p role={error ? "alert" : "status"} className={`min-h-5 text-center text-sm leading-5 ${error ? "text-destructive" : "text-muted-foreground"}`}>
      {children}
    </p>
  );
}

export function PageTitle({ title, detail, action }: { title: string; detail: string; action?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h1 className="font-semibold text-xl leading-7">{title}</h1>
        <p className="mt-1 break-words text-muted-foreground text-sm leading-6">{detail}</p>
      </div>
      {action}
    </div>
  );
}
