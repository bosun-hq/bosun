import { cleanup, signal, Text, View } from "nsh";
import type { S3TestResult, S3TestStepResult } from "@bosun/crypto/s3-client";
import { formatS3StorageSummary, s3ProviderLabel, type S3StorageStatus, type UserS3StoragePort } from "../../../data/s3-storage";
import { Dot } from "../../kit";
import { GroupRow, PillButton } from "../kit";
import { Block, LabelValue, PageFrame, Rule, SwitchRow, ValueRow, ValueText } from "./parts";

export function StorageSettingsRow(props: { port: UserS3StoragePort; onPress: () => void }) {
  const status = signal<S3StorageStatus>(props.port.status());
  cleanup(props.port.subscribe(() => status.set(props.port.status())));
  return <ValueRow label="存储" value={formatS3StorageSummary(status())} testID="row:storage" onPress={props.onPress} />;
}

function formatTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function stepText(status: S3TestStepResult["status"]): string {
  switch (status) {
    case "passed": return "通过";
    case "failed": return "失败";
    case "running": return "进行中…";
    case "skipped": return "已跳过";
    case "pending": return "等待";
  }
}

function stepDot(status: S3TestStepResult["status"]): string {
  switch (status) {
    case "passed": return "bg-success";
    case "failed": return "bg-danger";
    case "running": return "bg-info";
    default: return "bg-fill-strong";
  }
}

export function StoragePage(props: { port: UserS3StoragePort; onBack: () => void }) {
  const status = signal<S3StorageStatus>(props.port.status());
  const stopSub = props.port.subscribe(() => status.set(props.port.status()));
  cleanup(stopSub);

  const testing = signal(false);
  const toggling = signal(false);
  const retrying = signal(false);
  const toggleError = signal<string | null>(null);
  const testResult = signal<S3TestResult | null>(null);

  const runTest = async () => {
    if (testing()) return;
    testing.set(true);
    try {
      const res = await props.port.testConnection(undefined, snap => testResult.set(snap));
      testResult.set(res);
    } finally {
      testing.set(false);
    }
  };

  const toggleExternal = async (next: boolean) => {
    const s = status();
    if (toggling() || !s.config || !s.ready || s.mode === "unsupported") return;
    toggling.set(true);
    toggleError.set(null);
    try {
      await props.port.setEnabled(next);
    } catch {
      toggleError.set("切换外部 S3 存储失败，请重试。");
    } finally {
      toggling.set(false);
    }
  };

  const retryDeletes = async () => {
    if (retrying()) return;
    retrying.set(true);
    try {
      await props.port.retryDeletes();
    } finally {
      retrying.set(false);
    }
  };

  const modeInfo = () => {
    const s = status();
    switch (s.mode) {
      case "user_s3":
        return { dot: "bg-success", text: s.config ? `${s3ProviderLabel(s.config.provider)} · ${s.config.bucket}` : "外部 S3" };
      case "user_s3_paused":
        return { dot: "bg-fill-strong", text: "服务端内部默认存储（已保留外部 S3）" };
      case "unsupported":
        return { dot: "bg-warning", text: "需要更新 Bosun" };
      case "server":
        return { dot: "bg-fill-strong", text: "服务端内部默认存储（默认）" };
    }
  };

  return (
    <PageFrame title="存储" testID="settings-page:storage" onBack={props.onBack}>
      <>
        <If when={status().rotationRecommended && !!status().config}>
          <View testID="mobile-storage-rotation-banner" class="gap-1 rounded-2xl border border-warning-border bg-warning-bg px-4 py-3">
            <Text class="text-sm font-medium text-warning-fg">建议在桌面端更换 S3 密钥</Text>
            <Text class="text-xs leading-5 text-body">
              已移除的设备仍可能持有旧的 S3 访问密钥。请在服务商作废旧密钥，并在桌面端「设置 → 存储」更换新密钥。
            </Text>
          </View>
        </If>

        <If when={toggleError()}>{(err) => (
          <Text testID="mobile-storage-toggle-error" class="px-1 text-xs text-danger">{err()}</Text>
        )}</If>

        <Block
          label="当前存储"
          footnote={status().config
            ? "切换开关会端到端加密同步至账号下的全部设备；修改或更换外部 S3 密钥请在桌面端「设置 → 存储」完成。"
            : "默认使用服务端内部加密存储；新增外部 S3 配置请在桌面端「设置 → 存储」完成。"}
        >
          <GroupRow testID="mobile-storage-mode" label={`附件存储，${modeInfo().text}`}>
            <LabelValue label="附件存储">
              <Dot color={modeInfo().dot} />
              <ValueText>{modeInfo().text}</ValueText>
            </LabelValue>
          </GroupRow>
          <Rule />
          <SwitchRow
            testID="mobile-storage-external-toggle"
            label="使用外部 S3 存储"
            checked={status().mode === "user_s3"}
            disabled={toggling() || !status().config || !status().ready || status().mode === "unsupported"}
            onChange={(next) => void toggleExternal(next)}
          />
          <If when={status().config}>{(cfg) => (
            <>
              <Rule />
              <GroupRow testID="mobile-storage-endpoint" label={`地址，${cfg().endpoint}`}>
                <LabelValue label="地址">
                  <ValueText wrap>{cfg().endpoint}</ValueText>
                </LabelValue>
              </GroupRow>
              <Rule />
              <GroupRow testID="mobile-storage-key" label={`访问密钥，已保存 ${cfg().accessKeyIdMask}`}>
                <LabelValue label="访问密钥">
                  <ValueText>{`已保存 · ${cfg().accessKeyIdMask}`}</ValueText>
                </LabelValue>
              </GroupRow>
            </>
          )}</If>
          <If when={status().lastSuccessAt !== undefined}>
            <Rule />
            <GroupRow testID="mobile-storage-success" label="最近成功">
              <LabelValue label="最近成功">
                <ValueText>{formatTimestamp(status().lastSuccessAt!)}</ValueText>
              </LabelValue>
            </GroupRow>
          </If>
          <If when={status().lastFailure}>{(err) => (
            <>
              <Rule />
              <GroupRow testID="mobile-storage-failure" label={`最近失败，${err()}`}>
                <LabelValue label="最近失败">
                  <Text class="min-w-0 shrink text-xs text-danger">{err()}</Text>
                </LabelValue>
              </GroupRow>
            </>
          )}</If>
        </Block>

        <If when={status().pendingDeletes > 0 || status().failedDeletes > 0}>
          <Block label="待清理对象">
            <GroupRow testID="mobile-storage-deletes" label={`待删除对象，${status().pendingDeletes} 个`}>
              <LabelValue label="待删除对象">
                <ValueText>{`${status().pendingDeletes} 个${status().failedDeletes > 0 ? `（${status().failedDeletes} 个失败）` : ""}`}</ValueText>
              </LabelValue>
            </GroupRow>
            <View class="px-3.5 pb-3 pt-1">
              <PillButton testID="mobile-storage-retry-deletes" label={retrying() ? "正在重试…" : "重试清理"}
                disabled={retrying()} onPress={() => void retryDeletes()} />
            </View>
          </Block>
        </If>

        <If when={!!status().config}>
          <Block label="连接测试">
            <View class="gap-3 px-3.5 py-3">
              <PillButton testID="mobile-storage-test" label={testing() ? "正在测试连接…" : "测试连接"}
                disabled={testing()} onPress={() => void runTest()} />
              <If when={testResult()}>{(res) => (
                <View testID="mobile-storage-test-steps" class="gap-2 pt-1">
                  <Each of={res().steps}>{(step, idx) => (
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="min-w-0 flex-1 flex-row items-center gap-2">
                        <Dot color={stepDot(step().status)} />
                        <Text class="text-xs text-body">{`${idx() + 1}. ${step().label}`}</Text>
                      </View>
                      <Text class="shrink-0 text-xs text-description" classList={{ "text-danger": step().status === "failed", "text-success-fg": step().status === "passed" }}>
                        {stepText(step().status)}
                      </Text>
                    </View>
                  )}</Each>
                  <If when={res().error}>{(err) => <Text testID="mobile-storage-test-error" class="text-xs text-danger">{err()}</Text>}</If>
                  <If when={res().ok}><Text testID="mobile-storage-test-ok" class="text-xs text-success-fg">连接测试通过</Text></If>
                </View>
              )}</If>
            </View>
          </Block>
        </If>
      </>
    </PageFrame>
  );
}
