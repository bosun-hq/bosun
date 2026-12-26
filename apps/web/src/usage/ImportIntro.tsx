import React, { useEffect, useState } from "react";
import type { BosunDataSource } from "@bosun/client-core";
import { Button, Modal } from "../components/kit.tsx";

const SEEN = "bosun.usage.history-import-intro.v1";

function seen(): boolean {
  try {
    return localStorage.getItem(SEEN) !== null;
  } catch {
    // Without a place to remember it, the hint would come back on every visit.
    return true;
  }
}

/** Says once where older usage can be brought in, when a machine could not read it by itself. */
export function ImportIntro({ source, onOpenSettings }: { source: BosunDataSource; onOpenSettings: () => void }) {
  const [open, setOpen] = useState(false);
  const possible = !!source.machineTools && source.machines().some(machine =>
    machine.online && !machine.presenceUnknown && machine.usageImport === "failed" && !machine.usage?.history && !!machine.usageConsent?.allowedRuntimes.length);
  useEffect(() => {
    if (!possible || seen()) return;
    localStorage.setItem(SEEN, "seen");
    setOpen(true);
  }, [possible]);
  if (!open) return null;
  return (
    <Modal id="usage-import-intro" title="导入历史用量" onClose={() => setOpen(false)}
      footer={request => <>
        <Button testId="usage-import-intro-later" label="稍后" variant="tertiary" onClick={request} />
        <Button testId="usage-import-intro-settings" label="前往设置" variant="primary" onClick={() => { setOpen(false); onOpenSettings(); }} />
      </>}>
      <p>你可以在「设置 → 用量与来源」中导入本地运行时的历史用量。导入会读取本地日志中的用量字段，不导入对话内容。</p>
    </Modal>
  );
}
