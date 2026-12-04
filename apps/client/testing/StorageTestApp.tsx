import { host, mount, signal, Text, View } from "nsh";
import type { UserS3StorageConfig } from "@bosun/crypto";
import type { S3TestResult } from "@bosun/crypto/s3-client";
import { memoryChatSettings } from "../src/data/chatSettings";
import { createFakeUserS3Storage } from "../src/data/s3-storage";
import type { UserItem } from "../src/data/types";
import { createStore } from "../src/store";
import { SettingsPage } from "../src/ui/settings/SettingsPage";
import { StoragePage as MobileStoragePage } from "../src/ui/mobile/settings/StoragePage";
import { MessageAttachments } from "../src/ui/Timeline";
import { FakeDataSource } from "./fixtures/fake";

const SEED_CONFIG: UserS3StorageConfig = {
  v: 1,
  storageId: "stg_aaaaaaaaaaaaaaaaaaaaaaaaaa",
  enabled: true,
  provider: "r2",
  endpoint: "https://acct.r2.cloudflarestorage.com",
  region: "auto",
  bucket: "bosun-team-blobs",
  prefix: "prod/",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  forcePathStyle: true,
  allowInsecureLocal: false,
  updatedAt: 1_760_000_000_000,
  keyRotatedAt: 1_760_000_000_000,
};

mount(() => {
  const mode = String(host.params.mode ?? "empty");
  const source = new FakeDataSource();

  const failTest: S3TestResult = {
    ok: false,
    code: "signature_error",
    error: "Access Key 或 Secret Key 不正确（签名验证失败）",
    checkedAt: 1_760_000_050_000,
    steps: [
      { id: "put", label: "写入加密测试对象", status: "failed", code: "signature_error", error: "Access Key 或 Secret Key 不正确（签名验证失败）" },
      { id: "get", label: "读取并校验解密", status: "skipped" },
      { id: "delete", label: "删除测试对象", status: "skipped" },
    ],
  };

  const passTest: S3TestResult = {
    ok: true,
    checkedAt: 1_760_000_060_000,
    steps: [
      { id: "put", label: "写入加密测试对象", status: "passed" },
      { id: "get", label: "读取并校验解密", status: "passed" },
      { id: "delete", label: "删除测试对象", status: "passed" },
    ],
  };

  const storage = createFakeUserS3Storage({
    ...(mode === "configured" || mode === "mobile" || mode === "rotation"
      ? {
        config: SEED_CONFIG,
        lastSuccessAt: 1_760_000_010_000,
        pendingDeletes: 2,
        failedDeletes: 1,
      }
      : {}),
    ...(mode === "rotation"
      ? {
        rotationRecommended: true,
        removedDeviceNames: ["MacBook Air"],
      }
      : {}),
    ...(mode === "mobile" || mode === "mobile-empty" ? { canEdit: false } : {}),
    testResult: (draft) => {
      if (draft && draft.secretAccessKey === "BAD_SECRET") return failTest;
      if (mode === "mobile-fail") return failTest;
      return passTest;
    },
  });

  Object.assign(source, { storage });
  const store = createStore(source, undefined, undefined, memoryChatSettings());
  const closed = signal(false);

  if (mode === "legacy-timeline") {
    const legacyItem: UserItem = {
      kind: "user",
      id: "itm_legacy_1",
      md: "旧客户端查看未知 storageId",
      attachments: [
        {
          name: "diagram.png",
          size: "12 KB",
          attachmentId: "att_unknown_storage",
          mime: "image/png",
          storageId: "stg_futureunknown999999999999",
        },
        {
          name: "future-v2.pdf",
          size: "48 KB",
          attachmentId: "att_future_scheme",
          mime: "application/pdf",
          storageId: "gcs_v2_future_bucket",
        },
      ],
    };
    return (
      <View testID="legacy-timeline-root" class="flex-1 bg-background p-6">
        <MessageAttachments item={() => legacyItem} store={store} />
      </View>
    );
  }

  if (mode === "mobile" || mode === "mobile-empty") {
    return (
      <View class="flex-1 bg-background">
        <If when={!closed()} else={<Text testID="mobile-back-done">back</Text>}>
          <MobileStoragePage port={storage} onBack={() => closed.set(true)} />
        </If>
      </View>
    );
  }

  return (
    <View class="flex-1 bg-background">
      <SettingsPage store={store} initialPage="storage" close={() => closed.set(true)} />
    </View>
  );
});
