import { useEffect, useState } from "react";
import type { AccountSwitch, DesktopBridgeDataSource } from "@bosun/client-core";
import { Bullets, Button, Modal } from "./kit.tsx";

/** Signing in to another account on a computer that still holds the earlier one: one confirmation moves the computer over. */
export function AccountSwitchDialog({ bridge }: { bridge: DesktopBridgeDataSource }) {
  const [question, setQuestion] = useState<AccountSwitch | undefined>(() => bridge.accountSwitch());
  const [answered, setAnswered] = useState(false);
  useEffect(() => {
    const read = () => {
      const next = bridge.accountSwitch();
      setQuestion(next);
      if (!next) setAnswered(false);
    };
    read();
    return bridge.subscribe(read);
  }, [bridge]);
  if (!question) return null;
  const answer = (accept: boolean) => {
    setAnswered(true);
    bridge.answerAccountSwitch(accept).catch(() => setAnswered(false));
  };
  return (
    <Modal id="signin-switch-dialog" title="把这台电脑换到新账号？" busy={answered} onClose={() => answer(false)}
      footer={request => <>
        <Button testId="signin-switch-cancel" label="取消" variant="tertiary" disabled={answered} onClick={request} />
        <Button testId="signin-switch-confirm" label={question.threads > 0 ? "删除副本并继续" : "继续"} busyLabel="正在更换…" busy={answered}
          variant={question.threads > 0 ? "danger-soft" : "primary"} onClick={() => answer(true)} />
      </>}>
      <Bullets lines={[
        `这台电脑会离开 ${question.from}${question.to ? `，加入 ${question.to}` : "，加入新账号"}`,
        question.threads > 0 ? `原来账号留在这台电脑上的 ${question.threads} 个会话副本会被删除` : undefined,
        `${question.from} 里还会列出这台电脑，显示离线。以后不用了，可以在那个账号的“账号与设备”里移除`,
        "在这台电脑上运行过的会话都还在，新账号里看不到它们",
      ]} />
    </Modal>
  );
}
