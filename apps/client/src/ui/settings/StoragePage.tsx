import { cleanup, Clipboard, signal, Text, View } from "nsh";
import type { S3Provider } from "@bosun/crypto";
import { buildMinimalIamPolicy, S3_PROVIDER_PRESETS, type S3TestResult, type S3TestStepResult } from "@bosun/crypto/s3-client";
import {
  draftFingerprint, s3ProviderLabel, type S3DraftInput, type S3StorageStatus, type UserS3StoragePort,
} from "../../data/s3-storage";
import type { Store } from "../../store";
import { Actions, SecretField } from "../enrollment/parts";
import { Button, Dot } from "../kit";
import { Bullets, DangerButton, Modal } from "./AccountPage";
import { Choice, Section, SettingRow, Toggle } from "./parts";

type FormMode = "none" | "create" | "edit" | "rotate";

function formatTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function stepDotClass(status: S3TestStepResult["status"]): string {
  switch (status) {
    case "passed": return "bg-success";
    case "failed": return "bg-danger";
    case "running": return "bg-info";
    default: return "bg-fill-strong";
  }
}

function stepStatusText(status: S3TestStepResult["status"]): string {
  switch (status) {
    case "passed": return "通过";
    case "failed": return "失败";
    case "running": return "进行中…";
    case "skipped": return "已跳过";
    case "pending": return "等待";
  }
}

function TestStepsPanel(props: { result: () => S3TestResult | null; testIDPrefix: string }) {
  return (
    <If when={props.result()}>{(res) => (
      <View testID={`${props.testIDPrefix}-steps`} class="gap-2 rounded-xl border border-hairline bg-background px-4 py-3">
        <Each of={res().steps}>{(step, idx) => (
          <View testID={`${props.testIDPrefix}-step:${step().id}`} class="flex-row items-center justify-between gap-3">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <Dot color={stepDotClass(step().status)} />
              <Text class="text-[13px] text-body">{`${idx() + 1}. ${step().label}`}</Text>
            </View>
            <Text class="shrink-0 text-xs text-description" classList={{ "text-danger": step().status === "failed", "text-success-fg": step().status === "passed" }}>
              {stepStatusText(step().status)}
            </Text>
          </View>
        )}</Each>
        <If when={res().error}>{(err) => (
          <Text testID={`${props.testIDPrefix}-error`} class="pt-1 text-xs leading-4 text-danger">{err()}</Text>
        )}</If>
        <If when={res().ok}>
          <Text testID={`${props.testIDPrefix}-ok`} class="pt-1 text-xs leading-4 text-success-fg">连接测试全部通过，可以保存配置。</Text>
        </If>
      </View>
    )}</If>
  );
}

function modeHeadline(status: S3StorageStatus): { dot: string; text: string } {
  switch (status.mode) {
    case "user_s3":
      return {
        dot: "bg-success",
        text: status.config ? `外部 S3（${s3ProviderLabel(status.config.provider)} · ${status.config.bucket}）` : "外部 S3",
      };
    case "user_s3_paused":
      return { dot: "bg-fill-strong", text: "服务端内部默认存储（已保留外部 S3 配置）" };
    case "unsupported":
      return { dot: "bg-warning", text: "需要更新 Bosun 以读取当前账号的存储配置" };
    case "server":
      return { dot: "bg-fill-strong", text: "服务端内部默认存储（默认）" };
  }
}

export function StoragePage(props: { store: Store; port?: UserS3StoragePort }) {
  const port = props.port ?? props.store.storage;

  if (!port) {
    return (
      <View testID="settings-storage-page" class="gap-7">
        <Section title="当前存储">
          <SettingRow label="附件存储" detail="所有附件在本地端到端加密后通过服务端内部存储上传，服务端只能看到密文。" last>
            <View class="flex-row items-center gap-2">
              <Dot color="bg-fill-strong" />
              <Text class="text-sm text-subtitle">服务端内部默认存储（默认）</Text>
            </View>
          </SettingRow>
        </Section>
      </View>
    );
  }

  const status = signal<S3StorageStatus>(port.status());
  const stopSub = port.subscribe(() => status.set(port.status()));
  cleanup(stopSub);

  const formMode = signal<FormMode>("none");
  const provider = signal<S3Provider>("aws");
  const endpoint = signal(S3_PROVIDER_PRESETS[0]!.defaultEndpoint);
  const region = signal(S3_PROVIDER_PRESETS[0]!.defaultRegion);
  const bucket = signal("");
  const prefix = signal("");
  const accessKeyId = signal("");
  const secretAccessKey = signal("");
  const forcePathStyle = signal(S3_PROVIDER_PRESETS[0]!.forcePathStyle);
  const allowInsecureLocal = signal(false);

  const testing = signal(false);
  const saving = signal(false);
  const toggling = signal(false);
  const retryingDeletes = signal(false);
  const deleteDialogOpen = signal(false);
  const deleting = signal(false);

  const formTestResult = signal<S3TestResult | null>(null);
  const testedFingerprint = signal<string | null>(null);
  const statusTestResult = signal<S3TestResult | null>(null);
  const actionError = signal<string | null>(null);
  const copyState = signal<"idle" | "copied" | "failed">("idle");
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => { if (copyTimer) clearTimeout(copyTimer); });

  const currentDraft = (): S3DraftInput => ({
    provider: provider(),
    endpoint: endpoint(),
    region: region(),
    bucket: bucket(),
    prefix: prefix(),
    accessKeyId: accessKeyId(),
    secretAccessKey: secretAccessKey(),
    forcePathStyle: forcePathStyle(),
    allowInsecureLocal: allowInsecureLocal(),
  });

  const activeForm = (): FormMode => formMode();

  const externalToggleChecked = () => status().mode === "user_s3" || formMode() === "create";

  const presetMeta = () => S3_PROVIDER_PRESETS.find(p => p.id === provider()) ?? S3_PROVIDER_PRESETS[0]!;

  const invalidateTest = () => {
    testedFingerprint.set(null);
    if (formTestResult()) formTestResult.set(null);
    if (actionError()) actionError.set(null);
  };

  const applyPreset = (next: S3Provider) => {
    const preset = S3_PROVIDER_PRESETS.find(p => p.id === next) ?? S3_PROVIDER_PRESETS[0]!;
    provider.set(next);
    endpoint.set(preset.defaultEndpoint);
    region.set(preset.defaultRegion);
    forcePathStyle.set(preset.forcePathStyle);
    allowInsecureLocal.set(preset.allowInsecureLocal);
    invalidateTest();
  };

  const openEdit = (mode: "edit" | "rotate") => {
    const cfg = status().config;
    if (!cfg) return;
    provider.set(cfg.provider);
    endpoint.set(cfg.endpoint);
    region.set(cfg.region);
    bucket.set(cfg.bucket);
    prefix.set(cfg.prefix);
    // Secret and Access Key are NEVER pre-populated from saved config!
    accessKeyId.set("");
    secretAccessKey.set("");
    forcePathStyle.set(cfg.forcePathStyle);
    allowInsecureLocal.set(cfg.allowInsecureLocal);
    formTestResult.set(null);
    testedFingerprint.set(null);
    actionError.set(null);
    formMode.set(mode);
  };

  const cancelForm = () => {
    accessKeyId.set("");
    secretAccessKey.set("");
    formTestResult.set(null);
    testedFingerprint.set(null);
    actionError.set(null);
    formMode.set("none");
  };

  const formReadyForTest = () => {
    const d = currentDraft();
    return Boolean(
      d.endpoint.trim() && d.region.trim() && d.bucket.trim() && d.accessKeyId.trim() && d.secretAccessKey,
    );
  };

  const canSave = () => {
    if (testing() || saving() || !status().ready || !status().canEdit) return false;
    const res = formTestResult();
    return !!res?.ok && testedFingerprint() === draftFingerprint(currentDraft());
  };

  const runFormTest = async () => {
    if (testing() || !formReadyForTest()) return;
    testing.set(true);
    actionError.set(null);
    const draft = currentDraft();
    const mode = activeForm();
    const fp = draftFingerprint(draft);
    try {
      const res = await port.testConnection(
        draft,
        snap => formTestResult.set(snap),
        mode === "rotate" ? { rotateOnly: true } : undefined,
      );
      formTestResult.set(res);
      testedFingerprint.set(res.ok ? fp : null);
    } catch {
      testedFingerprint.set(null);
      actionError.set("连接测试未能完成，请重试。");
    } finally {
      testing.set(false);
    }
  };

  const saveForm = async () => {
    if (!canSave()) return;
    saving.set(true);
    actionError.set(null);
    const mode = activeForm();
    const draft = currentDraft();
    try {
      await port.saveConfig(draft, { rotateOnly: mode === "rotate" });
      // Clear secret material from component state immediately after save!
      accessKeyId.set("");
      secretAccessKey.set("");
      formTestResult.set(null);
      testedFingerprint.set(null);
      statusTestResult.set(null);
      formMode.set("none");
    } catch {
      actionError.set("保存配置失败，请确认已连接到账号服务后重试。");
    } finally {
      saving.set(false);
    }
  };

  const runStatusTest = async () => {
    if (testing()) return;
    testing.set(true);
    actionError.set(null);
    try {
      const res = await port.testConnection(undefined, snap => statusTestResult.set(snap));
      statusTestResult.set(res);
    } catch {
      actionError.set("连接测试未能完成，请重试。");
    } finally {
      testing.set(false);
    }
  };

  const handleExternalToggle = async (next: boolean) => {
    const s = status();
    if (toggling() || saving() || !s.canEdit || !s.ready || s.mode === "unsupported") return;
    actionError.set(null);
    if (next) {
      if (s.config) {
        toggling.set(true);
        try {
          await port.setEnabled(true);
        } catch {
          actionError.set("开启外部 S3 存储失败，请重试。");
        } finally {
          toggling.set(false);
        }
      } else {
        formTestResult.set(null);
        testedFingerprint.set(null);
        formMode.set("create");
      }
      return;
    }
    if (s.config && s.config.enabled) {
      toggling.set(true);
      try {
        await port.setEnabled(false);
      } catch {
        actionError.set("切回服务端内部默认存储失败，请重试。");
      } finally {
        toggling.set(false);
      }
      return;
    }
    if (formMode() === "create") {
      cancelForm();
    }
  };

  const confirmDelete = async () => {
    if (deleting()) return;
    deleting.set(true);
    actionError.set(null);
    try {
      await port.deleteConfig();
      deleteDialogOpen.set(false);
      statusTestResult.set(null);
      formMode.set("none");
    } catch {
      actionError.set("删除配置失败，请重试。");
    } finally {
      deleting.set(false);
    }
  };

  const retryDeletes = async () => {
    if (retryingDeletes()) return;
    retryingDeletes.set(true);
    try {
      await port.retryDeletes();
    } finally {
      retryingDeletes.set(false);
    }
  };

  const iamPolicyText = () => {
    const cfg = status().config;
    const b = activeForm() !== "none" ? bucket() : (cfg?.bucket ?? bucket());
    const p = activeForm() !== "none" ? prefix() : (cfg?.prefix ?? prefix());
    return buildMinimalIamPolicy(b, p);
  };

  const copyPolicy = () => {
    void Clipboard.writeText(iamPolicyText()).then(
      () => {
        copyState.set("copied");
        if (copyTimer) clearTimeout(copyTimer);
        copyTimer = setTimeout(() => copyState.set("idle"), 2_000);
      },
      () => copyState.set("failed"),
    );
  };

  const headline = () => modeHeadline(status());

  return (
    <View testID="settings-storage-page" class="gap-7">
      <If when={status().rotationRecommended && !!status().config}>
        <View testID="storage-rotation-banner" class="gap-3 rounded-2xl border border-warning-border bg-warning-bg px-4 py-3.5">
          <View class="gap-1">
            <Text class="text-sm font-medium text-warning-fg">建议更换 S3 访问密钥</Text>
            <Text class="text-xs leading-5 text-body">
              {status().removedDeviceNames.length > 0
                ? `已移除设备（${status().removedDeviceNames.join("、")}）仍可能持有旧的 S3 密钥。请先前往服务商作废旧密钥，再在此更换新密钥。`
                : "已移除的设备仍可能持有旧的 S3 密钥。请先前往服务商作废旧密钥，再在此更换新密钥。"}
            </Text>
          </View>
          <If when={status().canEdit}>
            <View class="flex-row">
              <Button testID="storage-banner-rotate" label="更换密钥" variant="secondary" compact onPress={() => openEdit("rotate")} />
            </View>
          </If>
        </View>
      </If>

      <If when={actionError()}>{(msg) => (
        <Text testID="storage-action-error" class="text-sm text-danger">{msg()}</Text>
      )}</If>

      <Section title="当前存储">
        <SettingRow
          label="存储位置"
          detail="所有附件均在本地端到端加密后上传；默认通过服务端内部存储托管密文，服务端无法解密。"
        >
          <View class="flex-row items-center gap-2">
            <Dot color={headline().dot} />
            <Text testID="storage-status-mode" class="text-sm text-subtitle">{headline().text}</Text>
          </View>
        </SettingRow>

        <SettingRow
          label="使用外部 S3 存储"
          detail={externalToggleChecked()
            ? "开启后新附件上传至你配置的外部 S3，开关与配置会端到端加密同步至全部设备。"
            : "默认关闭并使用服务端内部默认存储；开启后可配置或切换至已保存的外部 S3，并同步到全部设备。"}
          last={!status().config && status().pendingDeletes === 0 && status().failedDeletes === 0}
        >
          <Toggle
            id="storage-external-toggle"
            label="使用外部 S3 存储"
            value={externalToggleChecked()}
            disabled={toggling() || saving() || !status().canEdit || !status().ready || status().mode === "unsupported"}
            onChange={(next) => void handleExternalToggle(next)}
          />
        </SettingRow>

        <If when={status().config}>{(cfg) => (
          <>
            <SettingRow label="存储桶与地址">
              <View class="items-end gap-0.5">
                <Text testID="storage-status-bucket" class="font-mono text-[13px] text-title">{cfg().bucket}{cfg().prefix ? ` / ${cfg().prefix}` : ""}</Text>
                <Text class="font-mono text-xs text-description">{cfg().endpoint} · {cfg().region}</Text>
              </View>
            </SettingRow>

            <SettingRow label="访问密钥" detail="密钥已通过账号密钥端到端加密同步，保存后不再显示原文。">
              <View class="flex-row items-center gap-2">
                <Text testID="storage-status-key" class="font-mono text-[13px] text-subtitle">已保存 · {cfg().accessKeyIdMask}</Text>
                <If when={status().canEdit}>
                  <Button testID="storage-rotate-keys" label="更换密钥" variant="tertiary" compact onPress={() => openEdit("rotate")} />
                </If>
              </View>
            </SettingRow>

            <If when={status().lastSuccessAt !== undefined}>
              <SettingRow label="最近成功">
                <Text testID="storage-last-success" class="font-mono text-[13px] text-subtitle">{formatTimestamp(status().lastSuccessAt!)}</Text>
              </SettingRow>
            </If>

            <If when={status().lastFailure}>{(err) => (
              <SettingRow label="最近失败">
                <Text testID="storage-last-failure" class="text-xs text-danger">{err()}</Text>
              </SettingRow>
            )}</If>

            <If when={status().pendingDeletes > 0 || status().failedDeletes > 0}>
              <SettingRow label="待清理对象" detail="已删除线程关联的 S3 密文将在联网后自动补删。">
                <View class="flex-row items-center gap-2.5">
                  <Text testID="storage-pending-deletes" class="text-[13px] text-subtitle">
                    {status().pendingDeletes} 个待删除{status().failedDeletes > 0 ? `（${status().failedDeletes} 个失败）` : ""}
                  </Text>
                  <Button testID="storage-retry-deletes" label={retryingDeletes() ? "正在重试…" : "重试清理"} variant="secondary" compact
                    disabled={retryingDeletes()} onPress={() => void retryDeletes()} />
                </View>
              </SettingRow>
            </If>

            <SettingRow label="管理配置" last>
              <View class="flex-row flex-wrap items-center justify-end gap-2">
                <Button testID="storage-status-test" label={testing() ? "正在测试…" : "测试连接"} variant="secondary" compact
                  disabled={testing()} onPress={() => void runStatusTest()} />
                <If when={status().canEdit}>
                  <Button testID="storage-edit" label="编辑" variant="tertiary" compact onPress={() => openEdit("edit")} />
                  <Button testID="storage-delete" label="删除配置" variant="tertiary" compact
                    disabled={!status().ready} onPress={() => deleteDialogOpen.set(true)} />
                </If>
              </View>
            </SettingRow>

            <TestStepsPanel result={statusTestResult} testIDPrefix="storage-status-test" />
          </>
        )}</If>
      </Section>

      <If when={activeForm() !== "none" && status().canEdit}>
        <Section
          title={activeForm() === "rotate" ? "更换 S3 密钥" : activeForm() === "edit" ? "编辑外部 S3 存储" : "配置外部 S3 存储"}
          action={<Button testID="storage-form-cancel" label="取消" variant="tertiary" compact onPress={cancelForm} />}
        >
          <View testID="storage-form" class="gap-4 pt-1">
            <If when={activeForm() !== "rotate"}>
              <SettingRow label="服务商预设" detail="选择服务商自动填入常用端点与路径风格。">
                <Choice<S3Provider>
                  id="storage-provider"
                  label="服务商预设"
                  value={provider()}
                  options={S3_PROVIDER_PRESETS.map(p => ({ value: p.id, label: p.label }))}
                  onChange={applyPreset}
                />
              </SettingRow>

              <SecretField
                id="storage-endpoint"
                label="Endpoint"
                value={endpoint()}
                set={v => { endpoint.set(v); invalidateTest(); }}
                submit={() => void runFormTest()}
                disabled={testing() || saving()}
                masked={false}
                placeholder={presetMeta().endpointPlaceholder}
              />

              <View class="flex-row gap-3">
                <View class="min-w-0 flex-1">
                  <SecretField
                    id="storage-region"
                    label="Region"
                    value={region()}
                    set={v => { region.set(v); invalidateTest(); }}
                    submit={() => void runFormTest()}
                    disabled={testing() || saving()}
                    masked={false}
                    placeholder={presetMeta().defaultRegion}
                  />
                </View>
                <View class="min-w-0 flex-1">
                  <SecretField
                    id="storage-bucket"
                    label="Bucket"
                    value={bucket()}
                    set={v => { bucket.set(v); invalidateTest(); }}
                    submit={() => void runFormTest()}
                    disabled={testing() || saving()}
                    masked={false}
                    placeholder="my-bosun-blobs"
                  />
                </View>
              </View>

              <SecretField
                id="storage-prefix"
                label="对象前缀（可选）"
                value={prefix()}
                set={v => { prefix.set(v); invalidateTest(); }}
                submit={() => void runFormTest()}
                disabled={testing() || saving()}
                masked={false}
                placeholder="bosun/"
              />
            </If>

            <If when={activeForm() === "rotate"}>
              <Text class="text-xs leading-5 text-description">
                保留当前存储桶（{bucket()}）与编号，旧附件仍可正常读取。请填入新密钥并通过测试连接后保存。
              </Text>
            </If>

            <SecretField
              id="storage-access-key"
              label="Access Key ID"
              value={accessKeyId()}
              set={v => { accessKeyId.set(v); invalidateTest(); }}
              submit={() => void runFormTest()}
              disabled={testing() || saving()}
              masked={false}
              placeholder="AKIA…"
            />

            <SecretField
              id="storage-secret-key"
              label="Secret Access Key"
              value={secretAccessKey()}
              set={v => { secretAccessKey.set(v); invalidateTest(); }}
              submit={() => void runFormTest()}
              disabled={testing() || saving()}
              masked={true}
              placeholder="保存后不再显示原文"
            />

            <If when={activeForm() !== "rotate"}>
              <SettingRow label="路径风格（Path-style）" detail="使用 endpoint/bucket/key 访问，MinIO、R2 及部分兼容服务需要开启。">
                <Toggle id="storage-path-style" label="路径风格" value={forcePathStyle()}
                  disabled={testing() || saving()} onChange={v => { forcePathStyle.set(v); invalidateTest(); }} />
              </SettingRow>

              <SettingRow label="允许本机或局域网 HTTP / 内网地址（如 MinIO）" detail="默认仅允许公网 HTTPS。即使开启，仍会拦截云元数据地址与重定向。" last>
                <Toggle id="storage-allow-local" label="允许本机或局域网 HTTP / 内网地址" value={allowInsecureLocal()}
                  disabled={testing() || saving()} onChange={v => { allowInsecureLocal.set(v); invalidateTest(); }} />
              </SettingRow>
            </If>

            <TestStepsPanel result={formTestResult} testIDPrefix="storage-test" />

            <Actions>
              <Button
                testID="storage-test"
                label={testing() ? "正在测试连接…" : "测试连接"}
                variant="secondary"
                disabled={testing() || saving() || !formReadyForTest()}
                onPress={() => void runFormTest()}
              />
              <Button
                testID="storage-save"
                label={saving() ? "正在保存…" : activeForm() === "rotate" ? "保存新密钥" : "保存为默认"}
                variant="primary"
                disabled={!canSave()}
                onPress={() => void saveForm()}
              />
            </Actions>
          </View>
        </Section>
      </If>

      <If when={activeForm() !== "none" || !!status().config}>
        <Section
          title="最小权限策略（IAM Policy）"
          action={
            <Button
              testID="storage-copy-policy"
              label={copyState() === "copied" ? "已复制" : copyState() === "failed" ? "复制失败" : "复制策略"}
              variant="tertiary"
              compact
              onPress={copyPolicy}
            />
          }
        >
          <View class="gap-2 pt-1">
            <Text class="px-1 text-xs leading-4 text-description">
              仅授予当前存储桶和前缀的写入、读取与删除权限，不包含列桶或其他资源权限。
            </Text>
            <View testID="storage-iam-policy" class="rounded-xl border border-hairline bg-background px-3.5 py-3">
              <Text class="font-mono text-xs leading-5 text-body">{iamPolicyText()}</Text>
            </View>
          </View>
        </Section>
      </If>

      <If when={deleteDialogOpen()}>
        <Modal id="storage-delete-dialog" title="删除个人 S3 配置？" close={() => deleteDialogOpen.set(false)} dismissable={!deleting()} height={290}>
          {(request) => (
            <>
              <Bullets lines={[
                "删除配置后，之前存放在该存储桶的附件将无法下载",
                "新上传的附件将回退到服务器默认存储",
                "存储桶内已有的加密对象不会被自动删除",
              ]} />
              <View class="mt-1.5 flex-row items-center justify-end gap-2">
                <Button testID="storage-delete-cancel" label="取消" variant="tertiary" disabled={deleting()} onPress={request} />
                <DangerButton id="storage-delete-confirm" label="删除配置" text={deleting() ? "正在删除…" : "删除配置"}
                  busy={deleting()} onPress={() => void confirmDelete()} />
              </View>
            </>
          )}
        </Modal>
      </If>
    </View>
  );
}
