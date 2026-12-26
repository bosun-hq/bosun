/** The account's own S3 storage in the desktop app. The app holds the keys and talks to the bucket; the page only sees what may be shown. */
import { S3ClientError, type S3ErrorCode, type S3TestResult, type S3TestStepId, type S3TestStepStatus } from "@bosun/crypto/s3-client";
import { ProtocolError } from "@bosun/protocol";
import type { S3DraftInput, S3StorageStatus, UserS3StoragePort } from "./s3-storage.ts";
import type { DeviceRosterItem } from "./types.ts";

/** What the app reports. `lastFailure` is a code. */
export type DesktopStorageView = Pick<S3StorageStatus, "mode" | "config" | "lastSuccessAt" | "lastFailure">;

interface Host {
  /** Absent until the settings of the account were read. */
  view(): DesktopStorageView | undefined;
  connected(): boolean;
  devices(): DeviceRosterItem[];
  dispatch(action: Record<string, unknown>): Promise<Record<string, unknown>>;
  subscribe(listener: () => void): () => void;
}

const WORDS: Record<Exclude<S3ErrorCode, "aborted">, string> = {
  invalid_config: "S3 配置项格式无效，请检查 Endpoint、区域、桶名与密钥",
  invalid_endpoint: "Endpoint 地址无效",
  insecure_http: "公网地址必须使用 HTTPS；本机或局域网的 HTTP 地址需要先勾选允许",
  private_address_blocked: "已拦截本机或局域网地址；若为局域网 MinIO，请先勾选允许本机或局域网地址",
  metadata_blocked: "已按安全策略拒绝访问云元数据或链路本地地址",
  redirect_blocked: "服务端返回了重定向（已按安全策略拦截），请确认 Endpoint、区域与路径风格",
  signature_error: "Access Key 或 Secret Key 不正确（签名验证失败）",
  access_denied: "密钥没有这个存储桶的写入、读取或删除权限",
  bucket_not_found: "存储桶不存在，请检查桶名、区域与路径风格",
  object_not_found: "对象不存在或已删除",
  wrong_region: "区域（Region）与存储桶不匹配，请检查 Region 设置",
  path_style_required: "访问方式不匹配，请检查区域、桶名，或切换「路径风格（Path-style）」",
  clock_skew: "本机时钟与服务器时间偏差过大，请校准系统时间",
  tls_error: "TLS 证书验证失败，请检查 HTTPS 证书",
  timeout: "连接或传输超时，请检查网络与 Endpoint",
  network_error: "无法连接到 S3 存储服务，请检查 Endpoint 和网络连接",
  size_exceeded: "对象大小超过上限",
  integrity_failed: "附件校验失败（密文可能已被篡改或损坏）",
  server_error: "存储服务暂时返回错误，请稍后重试",
};

const wordsFor = (code: string): string => Object.hasOwn(WORDS, code) ? WORDS[code as keyof typeof WORDS] : "存储请求失败，请重试";

const STEPS: readonly { id: S3TestStepId; label: string }[] = [
  { id: "put", label: "写入加密测试对象" },
  { id: "get", label: "读取并校验解密" },
  { id: "delete", label: "删除测试对象" },
];

/** `at` is the step that runs or failed. The ones before it went well. */
function steps(at: number, now: S3TestStepStatus, after: S3TestStepStatus) {
  return STEPS.map((step, index) => ({ ...step, status: index < at ? "passed" : index === at ? now : after }));
}

export class DesktopUserS3Storage implements UserS3StoragePort {
  constructor(private readonly host: Host) {}

  status(): S3StorageStatus {
    const view = this.host.view();
    const { mode = "server", config, lastSuccessAt, lastFailure } = view ?? {};
    const since = config && (config.keyRotatedAt ?? config.updatedAt);
    const removed = since === undefined ? [] : this.host.devices().filter(({ revokedAt }) => revokedAt !== undefined && revokedAt > since);
    return {
      mode,
      ...(config && { config }),
      ...(lastSuccessAt !== undefined && { lastSuccessAt }),
      ...(lastFailure !== undefined && { lastFailure: wordsFor(lastFailure) }),
      rotationRecommended: removed.length > 0,
      removedDeviceNames: removed.map(({ name }) => name),
      ready: view !== undefined && this.host.connected(),
    };
  }

  subscribe(listener: () => void): () => void {
    let seen = JSON.stringify(this.status());
    return this.host.subscribe(() => {
      const now = JSON.stringify(this.status());
      if (now === seen) return;
      seen = now;
      listener();
    });
  }

  knowsStorageId(storageId: string): boolean {
    return this.host.view()?.config?.storageId === storageId;
  }

  async testConnection(draft?: S3DraftInput, onStep?: (result: S3TestResult) => void, opts?: { rotateOnly?: boolean }): Promise<S3TestResult> {
    // The app answers once, at the end.
    onStep?.({ ok: false, checkedAt: Date.now(), steps: steps(0, "running", "pending") });
    const { checkedAt, failed } = await this.host.dispatch({ kind: "testStorage", ...(draft && { draft }), rotateOnly: !!opts?.rotateOnly }) as {
      checkedAt: number;
      failed: { step: S3TestStepId; code: S3ErrorCode } | null;
    };
    const result: S3TestResult = failed
      ? {
        ok: false, checkedAt, code: failed.code, error: wordsFor(failed.code),
        steps: steps(STEPS.findIndex(({ id }) => id === failed.step), "failed", "skipped"),
      }
      : { ok: true, checkedAt, steps: steps(STEPS.length, "passed", "passed") };
    onStep?.(result);
    return result;
  }

  saveConfig(draft: S3DraftInput, opts?: { rotateOnly?: boolean }): Promise<void> {
    return this.change({ kind: "saveStorage", draft, rotateOnly: !!opts?.rotateOnly });
  }

  setEnabled(enabled: boolean): Promise<void> {
    return this.change({ kind: "switchStorage", enabled });
  }

  deleteConfig(): Promise<void> {
    return this.change({ kind: "deleteStorage" });
  }

  private async change(action: Record<string, unknown>): Promise<void> {
    try {
      await this.host.dispatch(action);
    } catch (error) {
      const code = error instanceof ProtocolError ? error.code as string : "";
      throw Object.hasOwn(WORDS, code) ? new S3ClientError(code as S3ErrorCode, wordsFor(code)) : error;
    }
  }
}
