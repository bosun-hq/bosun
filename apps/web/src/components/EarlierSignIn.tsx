import React from "react";
import { Bullets, Button, Modal } from "./kit.tsx";

/** Says what the system is about to ask before it asks. */
export function EarlierSignInDialog({ onConfirm, onClose }: { onConfirm: () => Promise<void>; onClose: () => void }) {
  return (
    <Modal
      id="earlier-sign-in-dialog"
      title="用这台电脑上原来的登录？"
      onClose={onClose}
      footer={request => (
        <>
          <Button testId="earlier-sign-in-cancel" label="取消" variant="tertiary" onClick={request} />
          <Button testId="earlier-sign-in-confirm" label="继续" variant="primary" onClick={() => { onClose(); return onConfirm(); }} />
        </>
      )}
    >
      <Bullets
        lines={[
          "macOS 会问是否允许 Bosun 读取钥匙串，通常问两次",
          "请输入这台 Mac 的登录密码，并选择“始终允许”",
          "只读取原来的登录信息，不会改动或删除",
        ]}
      />
    </Modal>
  );
}
