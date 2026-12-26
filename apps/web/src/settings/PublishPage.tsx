import React, { useEffect, useState } from "react";
import { credentialFormatOk, failureOf, type WebsitePublishPort } from "@bosun/client-core";
import { Bullets, Button, ErrorLine, Field, Modal } from "../components/kit.tsx";
import { Row, Section, StateDot } from "./parts.tsx";
import "../styles/settings.css";

type KeyState = "loading" | "configured" | "missing" | "unknown";
const STATE_TEXT: Record<KeyState, string> = { loading: "正在读取…", configured: "已配置", missing: "未配置", unknown: "无法读取" };

/** 发布网站 (`apps/client/src/ui/settings/PublishPage.tsx`): this computer's key for here.now. It is never shown again. */
export function PublishPage({ port }: { port: WebsitePublishPort }) {
  const [state, setState] = useState<KeyState>("loading");
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [deleting, setDeleting] = useState<"asking" | "busy">();
  const [deleteError, setDeleteError] = useState<string>();
  useEffect(() => {
    let gone = false;
    port.configured().then(
      configured => { if (!gone) setState(configured ? "configured" : "missing"); },
      failure => { if (!gone) { setState("unknown"); setError(failureOf(failure).message); } },
    );
    return () => { gone = true; };
  }, [port]);

  const typed = value.trim() !== "";
  const formatOk = credentialFormatOk(value);
  const close = () => { setValue(""); setError(undefined); setEditing(false); };
  const save = async () => {
    if (saving || !formatOk) return;
    setSaving(true);
    setError(undefined);
    try {
      await port.saveCredential(value);
      close();
      setState("configured");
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
      await port.deleteCredential();
      setDeleting(undefined);
      setState("missing");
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
        <Row label="发布目的地" detail="产物面板里的“发布网站”会把 HTML 或静态站点发布到 here.now 个人站点，每次发布前都会列出全部文件并请你确认。">
          <span className="set-value">here.now · 个人站点</span>
        </Row>
        <Row label="here.now API 密钥" detail="只保存在这台电脑的安全凭据存储中，不会同步到其他设备。保存后不再显示原文。" last>
          <span className="set-relay">
            <StateDot on={configured} />
            <span className="set-value" data-testid="publish-key-status">{STATE_TEXT[state]}</span>
            {!editing && state !== "loading" && (
              <Button testId="publish-key-edit" label={configured ? "更换密钥" : "配置密钥"} variant="tertiary" compact onClick={() => { setError(undefined); setEditing(true); }} />
            )}
            {!editing && configured && (
              <Button testId="publish-key-delete" label="删除" variant="tertiary" compact onClick={() => { setDeleteError(undefined); setDeleting("asking"); }} />
            )}
          </span>
        </Row>
      </Section>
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
            "只删除这台电脑上的密钥配置",
            "已发布的页面仍在 here.now 上，撤下或删除需要在 here.now 上操作",
            "之后再发布网站，需要先重新配置密钥",
          ]} />
          {deleteError && <ErrorLine testId="publish-key-delete-error">{deleteError}</ErrorLine>}
        </Modal>
      )}
    </div>
  );
}
