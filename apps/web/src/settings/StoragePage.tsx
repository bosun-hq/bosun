import React, { useEffect, useRef, useState } from "react";
import { buildMinimalIamPolicy, S3_PROVIDER_PRESETS, type S3TestResult } from "@bosun/crypto/s3-client";
import { draftFingerprint, s3ProviderLabel, type S3DraftInput, type S3StorageStatus, type UserS3StoragePort } from "@bosun/client-core";
import { ChoiceSelect } from "../components/FormControls.tsx";
import { Bullets, Button, CopyButton, ErrorLine, Field, Modal, Toggle } from "../components/kit.tsx";
import { Group } from "./phone-kit.tsx";
import { Row, Section, StateDot } from "./parts.tsx";
import "../styles/settings.css";

const EXTERNAL = "使用外部 S3 存储";
const STEP_STATES = { passed: "通过", failed: "失败", running: "进行中…", skipped: "已跳过", pending: "等待" } as const;

function whereText({ mode, config }: S3StorageStatus): string {
  switch (mode) {
    case "user_s3": return config ? `外部 S3（${s3ProviderLabel(config.provider)} · ${config.bucket}）` : "外部 S3";
    case "user_s3_paused": return "服务端内部默认存储（已保留外部 S3 配置）";
    case "unsupported": return "需要更新 Bosun 以读取当前账号的存储配置";
    case "server": return "服务端内部默认存储（默认）";
  }
}

function dateTime(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function useStatus(port: UserS3StoragePort): S3StorageStatus {
  const [status, setStatus] = useState(() => port.status());
  useEffect(() => {
    setStatus(port.status());
    return port.subscribe(() => setStatus(port.status()));
  }, [port]);
  return status;
}

/** One action at a time, with what it says when it fails. */
function useAction() {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const run = async (id: string, failure: string, action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(id);
    setError(undefined);
    try {
      await action();
      return true;
    } catch {
      setError(failure);
      return false;
    } finally {
      setBusy(undefined);
    }
  };
  return { busy, error, setError, run };
}

const setExternal = (port: UserS3StoragePort, on: boolean) => () => port.setEnabled(on);
const switchFailure = (on: boolean) => on ? "开启外部 S3 存储失败，请重试。" : "切回服务端内部默认存储失败，请重试。";
const TEST_FAILURE = "连接测试未能完成，请重试。";

function TestSteps({ id, result }: { id: string; result: S3TestResult | undefined }) {
  if (!result) return null;
  return (
    <div className="set-steps" data-testid={`${id}-steps`} role="status">
      {result.steps.map((step, index) => (
        <p key={step.id} data-state={step.status}>{index + 1}. {step.label}<span>{STEP_STATES[step.status]}</span></p>
      ))}
      {result.error && <small data-failed>{result.error}{result.code === "network_error" && "。在浏览器里使用时，存储桶还要允许这个网址跨域访问（CORS）。"}</small>}
      {result.ok && <small>连接测试全部通过。</small>}
    </div>
  );
}

function RotationNotice({ status, onRotate }: { status: S3StorageStatus; onRotate?: () => void }) {
  if (!status.rotationRecommended) return null;
  const names = status.removedDeviceNames.length > 0 ? `（${status.removedDeviceNames.join("、")}）` : "";
  return (
    <div className="set-warning" data-testid="storage-rotation-banner">
      <b>建议更换 S3 访问密钥</b>
      <p>已移除的设备{names}仍可能持有旧的 S3 密钥。请先在服务商那里作废旧密钥，再{onRotate ? "在此" : "在电脑上打开“设置 → 存储”"}更换新密钥。</p>
      {onRotate && <Button testId="storage-banner-rotate" label="更换密钥" compact onClick={onRotate} />}
    </div>
  );
}

/** 存储: where attachments go. By default to Bosun's server, or to an S3 bucket of the account's own. */
export function StoragePage({ port, desktopApp = false }: { port: UserS3StoragePort | undefined; desktopApp?: boolean }) {
  if (port) return <OwnStorage port={port} />;
  return (
    <div data-testid="settings-storage-page" className="bosun-settings-body">
      <Section title="当前存储">
        <Row label="附件存储" detail="所有附件在本地端到端加密后通过服务端内部存储上传，服务端只能看到密文。" last>
          <span className="set-relay"><StateDot on={false} /><span className="set-value">服务端内部默认存储（默认）</span></span>
        </Row>
      </Section>
      {desktopApp && <p className="set-note">账号自己的 S3 存储在网页版的同一页里设置。桌面版上传的附件目前仍放在服务端内部存储。</p>}
    </div>
  );
}

type FormMode = "create" | "edit" | "rotate";

function OwnStorage({ port }: { port: UserS3StoragePort }) {
  const status = useStatus(port);
  const { config } = status;
  const [form, setForm] = useState<FormMode>();
  const [deleting, setDeleting] = useState(false);
  const [test, setTest] = useState<S3TestResult>();
  const { busy, error, setError, run } = useAction();
  const external = status.mode === "user_s3" || form === "create";
  const toggle = (on: boolean): Promise<boolean> | undefined => {
    if (config) return run("toggle", switchFailure(on), setExternal(port, on));
    setError(undefined);
    setForm(on ? "create" : undefined);
  };
  return (
    <div data-testid="settings-storage-page" className="bosun-settings-body">
      <RotationNotice status={status} onRotate={() => setForm("rotate")} />
      {error && !deleting && <ErrorLine testId="storage-action-error">{error}</ErrorLine>}
      <Section title="当前存储">
        <Row label="存储位置" detail="所有附件均在本地端到端加密后上传；默认通过服务端内部存储托管密文，服务端无法解密。">
          <span className="set-relay">
            <StateDot on={status.mode === "user_s3"} />
            <span className="set-value" data-testid="storage-status-mode">{whereText(status)}</span>
          </span>
        </Row>
        <Row label={EXTERNAL} last={!config} detail={external
          ? "开启后新附件上传至你配置的外部 S3，开关与配置会端到端加密同步至全部设备。"
          : "默认关闭并使用服务端内部默认存储；开启后可配置或切换至已保存的外部 S3，并同步到全部设备。"}>
          <Toggle testId="storage-external-toggle" label={EXTERNAL} checked={external}
            disabled={busy !== undefined || !status.ready || status.mode === "unsupported"} onChange={toggle} />
        </Row>
        {config && <>
          <Row label="存储桶与地址">
            <span className="set-bucket">
              <code data-testid="storage-status-bucket">{config.bucket}{config.prefix && ` / ${config.prefix}`}</code>
              <small>{config.endpoint} · {config.region}</small>
            </span>
          </Row>
          <Row label="访问密钥" detail="密钥已通过账号密钥端到端加密同步，保存后不再显示原文。">
            <span className="set-relay">
              <span className="set-keys" data-testid="storage-status-key">已保存 · {config.accessKeyIdMask}</span>
              <Button testId="storage-rotate-keys" label="更换密钥" variant="tertiary" compact onClick={() => setForm("rotate")} />
            </span>
          </Row>
          {status.lastSuccessAt !== undefined && (
            <Row label="最近成功"><span className="set-keys" data-testid="storage-last-success">{dateTime(status.lastSuccessAt)}</span></Row>
          )}
          {status.lastFailure && <Row label="最近失败"><ErrorLine testId="storage-last-failure">{status.lastFailure}</ErrorLine></Row>}
          <Row label="管理配置" last>
            <span className="set-relay">
              <Button testId="storage-status-test" label="测试连接" busyLabel="正在测试…" compact busy={busy === "test"} disabled={busy !== undefined}
                onClick={() => run("test", TEST_FAILURE, async () => setTest(await port.testConnection(undefined, setTest)))} />
              <Button testId="storage-edit" label="编辑" variant="tertiary" compact onClick={() => setForm("edit")} />
              <Button testId="storage-delete" label="删除配置" variant="tertiary" compact disabled={!status.ready} onClick={() => setDeleting(true)} />
            </span>
          </Row>
          <TestSteps id="storage-status-test" result={test} />
        </>}
      </Section>
      {form && <StorageForm key={form} port={port} mode={form} status={status} onClose={() => { setForm(undefined); setTest(undefined); }} />}
      {!form && config && <Policy bucket={config.bucket} prefix={config.prefix} />}
      {deleting && (
        <Modal id="storage-delete-dialog" title="删除外部 S3 配置？" busy={busy === "delete"} onClose={() => { setDeleting(false); setError(undefined); }}
          footer={request => <>
            <Button testId="storage-delete-cancel" label="取消" variant="tertiary" disabled={busy === "delete"} onClick={request} />
            <Button testId="storage-delete-confirm" label="删除配置" busyLabel="正在删除…" variant="danger" busy={busy === "delete"}
              onClick={() => run("delete", "删除配置失败，请重试。", () => port.deleteConfig()).then(done => {
                if (!done) return;
                setDeleting(false);
                setForm(undefined);
                setTest(undefined);
              })} />
          </>}>
          <Bullets lines={[
            "删除配置后，之前存放在该存储桶的附件将无法下载",
            "新上传的附件将回退到服务器默认存储",
            "存储桶内已有的加密对象不会被自动删除",
          ]} />
          {error && <ErrorLine testId="storage-delete-error">{error}</ErrorLine>}
        </Modal>
      )}
    </div>
  );
}

function Policy({ bucket, prefix }: { bucket: string; prefix: string }) {
  const text = buildMinimalIamPolicy(bucket, prefix);
  return (
    <Section title="最小权限策略（IAM Policy）" action={<CopyButton testId="storage-copy-policy" text={text} label="复制策略" />}>
      <p className="set-note">仅授予当前存储桶和前缀的写入、读取与删除权限，不包含列桶或其他资源权限。</p>
      <pre className="set-policy" data-testid="storage-iam-policy">{text}</pre>
    </Section>
  );
}

function StorageForm({ port, mode, status, onClose }: { port: UserS3StoragePort; mode: FormMode; status: S3StorageStatus; onClose: () => void }) {
  const [draft, setDraft] = useState<S3DraftInput>(() => {
    const { defaultEndpoint, defaultRegion, ...preset } = S3_PROVIDER_PRESETS[0]!;
    const saved = status.config;
    return {
      provider: saved?.provider ?? preset.id,
      endpoint: saved?.endpoint ?? defaultEndpoint,
      region: saved?.region ?? defaultRegion,
      bucket: saved?.bucket ?? "",
      prefix: saved?.prefix ?? "",
      // The saved keys are never shown, so an edit asks for them again.
      accessKeyId: "",
      secretAccessKey: "",
      forcePathStyle: saved?.forcePathStyle ?? preset.forcePathStyle,
      allowInsecureLocal: saved?.allowInsecureLocal ?? preset.allowInsecureLocal,
    };
  });
  const [test, setTest] = useState<{ of: string; result: S3TestResult }>();
  const { busy, error, setError, run } = useAction();
  const latest = useRef(draft);
  latest.current = draft;
  const rotateOnly = mode === "rotate";
  const fingerprint = draftFingerprint(draft);
  const result = test?.of === fingerprint ? test.result : undefined;
  const preset = S3_PROVIDER_PRESETS.find(({ id }) => id === draft.provider) ?? S3_PROVIDER_PRESETS[0]!;
  const complete = [draft.endpoint, draft.region, draft.bucket, draft.accessKeyId].every(value => value.trim()) && draft.secretAccessKey !== "";
  const disabled = busy !== undefined;
  const change = (part: Partial<S3DraftInput>) => { setDraft({ ...latest.current, ...part }); setError(undefined); };
  const runTest = () => {
    if (disabled || !complete) return;
    const seen = (result: S3TestResult) => setTest({ of: fingerprint, result });
    void run("test", TEST_FAILURE, async () => seen(await port.testConnection(draft, seen, { rotateOnly })));
  };
  const save = () => void run("save", "保存配置失败，请确认已连接到账号服务后重试。", () => port.saveConfig(draft, { rotateOnly }))
    .then(done => { if (done) onClose(); });
  const field = (key: "endpoint" | "region" | "bucket" | "prefix" | "accessKeyId" | "secretAccessKey", id: string, label: string, placeholder: string) => (
    <Field id={`storage-${id}`} label={label} value={draft[key]} placeholder={placeholder} disabled={disabled} mono masked={key === "secretAccessKey"}
      onChange={value => change({ [key]: value })} onSubmit={runTest} />
  );
  return <>
    <Section title={rotateOnly ? "更换 S3 密钥" : mode === "edit" ? "编辑外部 S3 存储" : "配置外部 S3 存储"}
      action={<Button testId="storage-form-cancel" label="取消" variant="tertiary" compact disabled={disabled} onClick={onClose} />}>
      <div className="set-form" data-testid="storage-form">
        {rotateOnly ? (
          <p className="set-note">保留当前存储桶（{draft.bucket}）与编号，旧附件仍可正常读取。请填入新密钥并通过测试连接后保存。</p>
        ) : <>
          <Row label="服务商预设" detail="选择服务商自动填入常用端点与路径风格。">
            <ChoiceSelect testId="storage-provider" ariaLabel="服务商预设" value={draft.provider} disabled={disabled}
              options={S3_PROVIDER_PRESETS.map(({ id, label }) => ({ value: id, label }))}
              onChange={provider => {
                const next = S3_PROVIDER_PRESETS.find(({ id }) => id === provider)!;
                change({
                  provider, endpoint: next.defaultEndpoint, region: next.defaultRegion,
                  forcePathStyle: next.forcePathStyle, allowInsecureLocal: next.allowInsecureLocal,
                });
              }} />
          </Row>
          {field("endpoint", "endpoint", "Endpoint", preset.endpointPlaceholder)}
          <div className="set-form__pair">
            {field("region", "region", "Region", preset.defaultRegion)}
            {field("bucket", "bucket", "Bucket", "my-bosun-blobs")}
          </div>
          {field("prefix", "prefix", "对象前缀（可选）", "bosun/")}
        </>}
        {field("accessKeyId", "access-key", "Access Key ID", "AKIA…")}
        {field("secretAccessKey", "secret-key", "Secret Access Key", "保存后不再显示原文")}
        {!rotateOnly && <div>
          <Row label="路径风格（Path-style）" detail="使用 endpoint/bucket/key 访问，MinIO、R2 及部分兼容服务需要开启。">
            <Toggle testId="storage-path-style" label="路径风格" checked={draft.forcePathStyle} disabled={disabled}
              onChange={forcePathStyle => change({ forcePathStyle })} />
          </Row>
          <Row label="允许本机或局域网 HTTP / 内网地址（如 MinIO）" detail="默认仅允许公网 HTTPS。即使开启，仍会拦截云元数据地址与重定向。" last>
            <Toggle testId="storage-allow-local" label="允许本机或局域网 HTTP / 内网地址" checked={draft.allowInsecureLocal} disabled={disabled}
              onChange={allowInsecureLocal => change({ allowInsecureLocal })} />
          </Row>
        </div>}
        <TestSteps id="storage-test" result={result} />
        {error && <ErrorLine testId="storage-form-error">{error}</ErrorLine>}
        <div className="set-form__actions">
          <Button testId="storage-test" label="测试连接" busyLabel="正在测试连接…" busy={busy === "test"} disabled={disabled || !complete} onClick={runTest} />
          <Button testId="storage-save" label={rotateOnly ? "保存新密钥" : "保存为默认"} busyLabel="正在保存…" variant="primary" busy={busy === "save"}
            disabled={disabled || !status.ready || !result?.ok} onClick={save} />
        </div>
      </div>
    </Section>
    <Policy bucket={draft.bucket} prefix={draft.prefix} />
  </>;
}

/** On a phone: the switch, a test and what is configured. The keys are typed on a computer. */
export function PhoneStorage({ port }: { port: UserS3StoragePort | undefined }) {
  if (!port) return null;
  return <PhoneOwnStorage port={port} />;
}

function PhoneOwnStorage({ port }: { port: UserS3StoragePort }) {
  const status = useStatus(port);
  const { config } = status;
  const [test, setTest] = useState<S3TestResult>();
  const { busy, error, run } = useAction();
  const facts = config ? [
    ["地址", config.endpoint], ["访问密钥", `已保存 · ${config.accessKeyIdMask}`],
    ...status.lastSuccessAt !== undefined ? [["最近成功", dateTime(status.lastSuccessAt)]] : [],
    ...status.lastFailure ? [["最近失败", status.lastFailure]] : [],
  ] as [string, string][] : [];
  return <>
    <RotationNotice status={status} />
    {error && <ErrorLine testId="storage-action-error">{error}</ErrorLine>}
    <Group label="当前存储" note={config
      ? "切换开关会端到端加密同步至账号下的全部设备；修改或更换外部 S3 密钥请在电脑上打开“设置 → 存储”。"
      : "默认使用服务端内部加密存储；新增外部 S3 配置请在电脑上打开“设置 → 存储”。"}>
      <div className="settings-row" data-wrap>
        <span className="settings-row__title">附件存储</span>
        <span className="settings-row__value" data-testid="storage-status-mode">{whereText(status)}</span>
      </div>
      <div className="settings-row">
        <span className="settings-row__title">{EXTERNAL}</span>
        <Toggle testId="storage-external-toggle" label={EXTERNAL} checked={status.mode === "user_s3"}
          disabled={busy !== undefined || !config || !status.ready} onChange={on => run("toggle", switchFailure(on), setExternal(port, on))} />
      </div>
      {facts.map(([label, value]) => (
        <div key={label} className="settings-row" data-wrap><span className="settings-row__title">{label}</span><span className="settings-row__value">{value}</span></div>
      ))}
    </Group>
    {config && (
      <Group label="连接测试">
        <div className="settings-test">
          <Button testId="storage-status-test" label="测试连接" busyLabel="正在测试连接…" busy={busy === "test"} disabled={busy !== undefined}
            onClick={() => run("test", TEST_FAILURE, async () => setTest(await port.testConnection(undefined, setTest)))} />
          <TestSteps id="storage-status-test" result={test} />
        </div>
      </Group>
    )}
  </>;
}
