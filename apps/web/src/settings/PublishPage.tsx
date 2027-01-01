import React, { useEffect, useState } from "react";
import { credentialFormatOk, failureOf, type BosunDataSource, type WebsiteChange, type WebsitePublishPort } from "@bosun/client-core";
import { Bullets, Button, ErrorLine, Field, Modal, Toggle } from "../components/kit.tsx";
import { Row, Section, StateDot } from "./parts.tsx";
import "../styles/settings.css";

type KeyState = "loading" | "configured" | "missing" | "unknown";
const STATE_TEXT: Record<KeyState, string> = { loading: "正在读取…", configured: "已配置", missing: "未配置", unknown: "无法读取" };

type Source = Pick<BosunDataSource, "websiteChoice" | "setWebsiteChoice">;

/**
 * 发布网站: whether the pages of agents go public by themselves, and the person's own key for here.now, which is optional. The
 * key goes to the settings of the account, or to this computer (`port`) without one. It is never shown again.
 */
export function PublishPage({ port, source }: { port?: WebsitePublishPort | undefined; source?: Source }) {
  const choice = source?.websiteChoice?.();
  const change = (next: WebsiteChange) => source!.setWebsiteChoice!(next);
  const [here, setHere] = useState<KeyState>(port ? "loading" : "missing");
  const [autoError, setAutoError] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [deleting, setDeleting] = useState<"asking" | "busy">();
  const [deleteError, setDeleteError] = useState<string>();
  useEffect(() => {
    if (!port) return;
    let gone = false;
    port.configured().then(
      configured => { if (!gone) setHere(configured ? "configured" : "missing"); },
      failure => { if (!gone) { setHere("unknown"); setError(failureOf(failure).message); } },
    );
    return () => { gone = true; };
  }, [port]);

  const state: KeyState = choice?.ownKey ? "configured" : here;
  // A key from before the account could keep one.
  const onlyHere = Boolean(choice && !choice.ownKey && here === "configured");
  const toggle = async (auto: boolean) => {
    setAutoError(undefined);
    try {
      await change({ auto });
    } catch (failure) {
      setAutoError(failureOf(failure).message);
    }
  };

  const typed = value.trim() !== "";
  const formatOk = credentialFormatOk(value);
  const close = () => { setValue(""); setError(undefined); setEditing(false); };
  const save = async () => {
    if (saving || !formatOk) return;
    setSaving(true);
    setError(undefined);
    try {
      if (choice) {
        await change({ key: value.trim() });
        // The key of the account comes first. An older one here must not come back when that one is deleted elsewhere.
        await port?.deleteCredential().then(() => setHere("missing"), () => {});
      } else {
        await port?.saveCredential(value);
        setHere("configured");
      }
      close();
    } catch (failure) {
      setError(failureOf(failure).message);
    } finally {
      setSaving(false);
    }
  };
  const remove = async () => {
    setDeleting("busy");
    setDeleteError(undefined);
    try {
      if (choice?.ownKey) await change({ key: null });
      await port?.deleteCredential();
      setDeleting(undefined);
      setHere("missing");
    } catch (failure) {
      setDeleteError(failureOf(failure).message);
      setDeleting("asking");
    }
  };

  const configured = state === "configured";
  const problem = error && <ErrorLine testId="publish-key-error">{error}</ErrorLine>;
  return (
    <div data-testid="settings-publish-page" className="bosun-settings-body">
      <Section title="发布网站">
        <Row label="自动发布网页" detail={`Agent 生成的 HTML 和静态站点会自动发布到 here.now，知道链接的人都能打开。关闭后，新网页只有你的设备能看${port ? "，你仍可以在产物旁手动发布" : ""}。`}>
          {choice
            ? <Toggle testId="publish-auto" label="自动发布网页" checked={choice.auto} onChange={toggle} />
            : <span className="set-value" data-testid="publish-auto-offline">连接账号后可以更改</span>}
        </Row>
        <Row label="自己的 here.now API 密钥" detail={choice
          ? "可选。填写后自动和手动发布都用你自己的 here.now 账户，不填就用 Bosun 的。密钥加密后同步到你的设备，保存后不再显示原文。"
          : "可选。连接账号后，不填就用 Bosun 的账户发布。现在填写的密钥只保存在这台电脑的安全凭据存储中，用于手动发布，保存后不再显示原文。"} last>
          <span className="set-relay">
            <StateDot on={configured} />
            <span className="set-value" data-testid="publish-key-status">{onlyHere ? "仅用于手动发布" : choice && state === "missing" ? "使用 Bosun 的账户" : STATE_TEXT[state]}</span>
            {!editing && state !== "loading" && (choice || port) && (
              <Button testId="publish-key-edit" label={configured ? "更换密钥" : "配置密钥"} variant="tertiary" compact onClick={() => { setError(undefined); setEditing(true); }} />
            )}
            {!editing && configured && (
              <Button testId="publish-key-delete" label="删除" variant="tertiary" compact onClick={() => { setDeleteError(undefined); setDeleting("asking"); }} />
            )}
          </span>
        </Row>
      </Section>
      {autoError && <ErrorLine testId="publish-auto-error">{autoError}</ErrorLine>}
      {!editing && problem}
      {editing && (
        <Section title={configured ? "更换 here.now API 密钥" : "配置 here.now API 密钥"}
          action={<Button testId="publish-key-cancel" label="取消" variant="tertiary" compact disabled={saving} onClick={close} />}>
          <div className="set-publish-form" data-testid="publish-key-form">
            <Field id="publish-key-input" label="API 密钥" value={value} masked autoFocus disabled={saving} placeholder="保存后不再显示原文"
              onChange={next => { setValue(next); setError(undefined); }} onSubmit={() => void save()} />
            <p className="set-note">保存时只检查格式（16–256 位字母、数字、- 或 _）。密钥在发布时才由 here.now 服务端验证。</p>
            {typed && !formatOk && <ErrorLine testId="publish-key-format">密钥格式不对：应为 16–256 位字母、数字、- 或 _。</ErrorLine>}
            {problem}
            <Button testId="publish-key-save" label="保存密钥" busyLabel="正在保存…" variant="primary" busy={saving} disabled={!formatOk} onClick={() => void save()} />
          </div>
        </Section>
      )}
      {deleting && (
        <Modal id="publish-key-delete-dialog" title="删除 here.now API 密钥？" busy={deleting === "busy"} onClose={() => setDeleting(undefined)}
          footer={request => <>
            <Button testId="publish-key-delete-cancel" label="取消" variant="tertiary" disabled={deleting === "busy"} onClick={request} />
            <Button testId="publish-key-delete-confirm" label="删除密钥" busyLabel="正在删除…" variant="danger" busy={deleting === "busy"} onClick={() => void remove()} />
          </>}>
          <Bullets lines={[
            choice?.ownKey ? "所有设备都不再使用这个密钥" : "只删除这台电脑上的密钥配置",
            choice ? "之后自动和手动发布都用 Bosun 的 here.now 账户" : "连接账号后，手动发布改用 Bosun 的 here.now 账户",
            "已发布的页面仍在 here.now 上，撤下或删除需要在 here.now 上操作",
          ]} />
          {deleteError && <ErrorLine testId="publish-key-delete-error">{deleteError}</ErrorLine>}
        </Modal>
      )}
    </div>
  );
}
