import { useState } from "react";
import type { LeftCopies } from "@bosun/client-core";
import { Bullets, Button, ErrorLine, Modal } from "./kit.tsx";

/** Tells a device that was taken out of its account that the conversations are still stored on it, and offers to delete them. */
export function LeftCopiesNotice({ copies, browser, busy }: { copies: LeftCopies; browser: boolean; busy: boolean }) {
  const [state, setState] = useState<"idle" | "asking" | "deleting" | "failed">("idle");
  const place = browser ? "这个浏览器" : "这台电脑";
  const deleting = state === "deleting";
  const remove = async () => {
    setState("deleting");
    try {
      await copies.remove();
      setState("idle");
    } catch {
      setState("failed");
    }
  };
  return (
    <div className="bosun-signin__copies" data-testid="signin-left-copies">
      <span>{place}上还留着这个账号的 {copies.threads} 个会话副本，重新登录后可以继续使用。</span>
      <Button testId="signin-delete-copies" label="删除副本" compact disabled={busy} onClick={() => setState("asking")} />
      {state !== "idle" && (
        <Modal id="signin-copies-dialog" title={`删除${place}上的会话副本？`} busy={deleting} onClose={() => setState("idle")}
          footer={request => <>
            <Button testId="signin-copies-cancel" label="取消" variant="tertiary" disabled={deleting} onClick={request} />
            <Button testId="signin-copies-confirm" label="删除" busyLabel="正在删除…" busy={deleting} variant="danger-soft" onClick={() => void remove()} />
          </>}>
          <Bullets lines={[
            `${place}上保存的 ${copies.threads} 个会话副本会被删除`,
            "还没有发出去的消息也会被删除",
            "账号和其他设备上的会话不受影响",
          ]} />
          {state === "failed" && <ErrorLine>没能全部删除，请重试。</ErrorLine>}
        </Modal>
      )}
    </div>
  );
}
