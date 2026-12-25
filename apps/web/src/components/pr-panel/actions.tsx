import { useEffect, useRef, useState, type ReactNode } from "react";
import { github, type BosunDataSource, type ThreadId, type ThreadSummary } from "@bosun/client-core";
import { Icon } from "../Icon.tsx";
import { Button, Modal } from "../kit.tsx";
import { Menu, type MenuItems } from "../Menu.tsx";
import type { PrPanelContext } from "./usePrPanel.ts";

const codeOf = (error: unknown) => (error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined);

interface Props {
  source: BosunDataSource;
  thread: ThreadSummary;
  machine: string;
  ctx: PrPanelContext;
  /** The commit that the panel shows. */
  head: string;
}

/** 合并: a squash merge at the commit that the dialog names. */
export function MergeButton({ source, threadId, repo, number, head, enabled, variant = "secondary", testId = "pr-merge", onRefresh }: {
  source: BosunDataSource;
  threadId: ThreadId;
  repo: string;
  number: number;
  head: string;
  enabled: boolean;
  variant?: "primary" | "secondary";
  testId?: string;
  /** Reads the pull request again. Without it, the thread's machine reports the new state on its own. */
  onRefresh?: () => unknown;
}) {
  const [asked, setAsked] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const merge = async () => {
    try {
      if (await source.mergePullRequest!(threadId, { repo, number, expectedHeadSha: asked! })) onRefresh?.();
      else setFailed("合并未完成");
    } catch (error) {
      setFailed(codeOf(error) === "delivery_unknown" ? "无法确认合并结果" : "合并未完成");
    }
    setAsked(undefined);
  };
  return (
    <>
      <Button compact label="合并" variant={variant} testId={testId} disabled={!enabled || asked !== undefined} onClick={() => setAsked(head)} />
      {asked && <Confirm id="pr-merge-confirm" title="确认 Squash 合并" action="Squash 合并" busyAction="合并中…" onClose={() => setAsked(undefined)} onConfirm={merge}>{`${repo} #${number} · ${asked}`}</Confirm>}
      {failed && (
        <Modal id="pr-merge-failed" title={failed} onClose={() => setFailed(undefined)} footer={request => (
          <><Button label="关闭" onClick={request} />{onRefresh && <Button label="刷新 PR" variant="primary" onClick={() => { setFailed(undefined); onRefresh(); }} />}</>
        )}>请刷新 PR，核对提交和检查状态。</Modal>
      )}
    </>
  );
}

function Confirm({ id, title, action, busyAction, onClose, onConfirm, children }: {
  id: string; title: string; action: string; busyAction: string; onClose: () => void; onConfirm: () => Promise<void>; children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const run = async () => {
    setBusy(true);
    await onConfirm();
    if (mounted.current) setBusy(false);
  };
  return (
    <Modal id={id} title={title} busy={busy} onClose={onClose} footer={request => (
      <><Button label="取消" disabled={busy} onClick={request} /><Button testId={`${id}-ok`} label={action} busyLabel={busyAction} variant="primary" busy={busy} onClick={run} /></>
    )}><p className="pr-dialog">{children}</p></Modal>
  );
}

type Result = { title: string; text: string; branch?: string; refresh?: boolean };

/** 检出: switches the thread's folder to the pull request on its machine, or gives the command and the page for doing it by hand. */
export function CheckoutMenu({ source, thread, machine, ctx, head, offer }: Props & { offer: github.CheckoutOffer | null }) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState<github.CheckoutOffer>();
  const [result, setResult] = useState<Result>();
  const { id, title, location } = thread;
  const latestHead = useRef(head);
  latestHead.current = head;
  const run = async () => {
    const { repo, number, expectedHeadSha } = asked!;
    const finish = (next: Result) => { setAsked(undefined); setResult(next); };
    if (!github.headStillCurrent(expectedHeadSha, latestHead.current)) {
      const stale = github.checkoutStale({ confirmed: expectedHeadSha, current: latestHead.current, number });
      return finish({ title: stale.title, text: stale.description, refresh: true });
    }
    try {
      const { headSha } = await source.checkoutPullRequest!(id, location.machineId, asked!);
      const done = github.checkoutDone({ machine, thread: id, title, repo, number, headSha });
      finish({ title: done.title, text: done.description, branch: done.branch });
    } catch (error) {
      finish(github.checkoutFailure(codeOf(error), { machine, repo, number, title, detail: github.checkoutDetailOf(error) }));
    }
  };
  const items: MenuItems = github.checkoutMenu(ctx.target, offer ? machine : undefined).map(item => {
    switch (item.id) {
      case "machine": return { id: "machine", icon: "laptop", label: item.label, onSelect: () => setAsked(offer!) };
      case "copy": return { id: "copy", icon: "copy", label: "复制检出命令", note: item.command, onSelect: () => navigator.clipboard.writeText(item.command) };
      case "github": return { id: "github", icon: "external", label: "在 GitHub 打开", onSelect: () => { window.open(item.url, "_blank", "noopener,noreferrer"); } };
    }
  });
  const confirm = asked && github.checkoutConfirm({ machine, thread: title, repo: asked.repo, number: asked.number, headSha: asked.expectedHeadSha });
  return (
    <>
      <button ref={button} type="button" className="pr-pill" aria-haspopup="menu" aria-expanded={open} data-testid="pr-checkout" onClick={() => setOpen(!open)}>
        检出<Icon name="chevron-down" size={12} />
      </button>
      {open && <Menu label="检出" items={items} anchor={button} width={260} testId="pr-checkout-menu" onClose={() => setOpen(false)} />}
      {confirm && <Confirm id="pr-checkout-confirm" title={confirm.title} action="检出" busyAction="检出中…" onClose={() => setAsked(undefined)} onConfirm={run}>{confirm.description}</Confirm>}
      {result && (
        <Modal id="pr-checkout-result" title={result.title} onClose={() => setResult(undefined)} footer={request => (
          <>
            <Button label="关闭" onClick={request} />
            {result.branch && <Button label="复制分支名" variant="primary" onClick={() => navigator.clipboard.writeText(result.branch!).then(() => setResult(undefined))} />}
            {result.refresh && <Button label="刷新 PR" variant="primary" onClick={() => { setResult(undefined); void ctx.refresh(); }} />}
          </>
        )}><p className="pr-dialog">{result.text}</p></Modal>
      )}
    </>
  );
}
