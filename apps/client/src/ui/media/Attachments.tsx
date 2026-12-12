// Composer attachments (Desktop-Media 发送前): one 56pt chip per file, a thumbnail or the file's
// type on the left, the name and its upload state in the middle, remove on the right.
import { Image, Text, View } from "nsh";
import { localUrl } from "../../data/attachments";
import { asGroup } from "../a11y";
import type { PendingAttachment } from "../../data/types";
import type { Store } from "../../store";
import { Button, Icon } from "../kit";
import { toneClass } from "./Files";
import { chipStatus, fileKind } from "./model";

/** The chip's 40pt thumbnail: verified local image bytes when available, else a tiny page in the image's colors. */
function Thumb(props: { a: () => PendingAttachment }) {
  return (
    <If
      when={localUrl(props.a().local)}
      else={
        <View class="h-10 w-10 shrink-0 rounded-lg p-1.5" style={{ backgroundColor: props.a().tint ?? "#eef3f9", gap: 3, boxShadow: "inset 0 0 0 1px rgba(0,0,0,.04)" }}>
          <View class="h-1 w-[60%] rounded-sm" style={{ backgroundColor: "rgba(0,0,0,.08)" }} />
          <View class="flex-1 justify-end rounded-[3px] bg-surface p-0.5">
            <View class="h-1 w-2.5 rounded-sm" style={{ backgroundColor: props.a().accent ?? "#2a78d6" }} />
          </View>
        </View>
      }
    >
      {(url) => (
        <View class="h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-fill">
          <Image testID={`attachment-thumb:${props.a().id}`} src={url()} class="h-full w-full" style={{ objectFit: "cover" }} />
        </View>
      )}
    </If>
  );
}

const statusClass = { description: "text-description", subtitle: "text-subtitle", danger: "text-danger" } as const;

export function AttachmentChip(props: {
  a: () => PendingAttachment;
  store?: Store;
  sending?: () => boolean;
  onRetry?: (id: string) => void;
  onRemove?: (id: string) => void;
}) {
  const a = () => props.a();
  const st = () => chipStatus(a(), props.sending ? props.sending() : !!props.store?.waitingSend());
  const kind = () => fileKind(a().name);
  const progress = () => Math.round(Math.max(0, Math.min(1, a().progress ?? 0)) * 100);
  const retry = () => {
    if (props.onRetry) props.onRetry(a().id);
    else void props.store?.retryAttachment(a().id);
  };
  const remove = () => {
    if (props.onRemove) props.onRemove(a().id);
    else props.store?.removeAttachment(a().id);
  };
  return (
    <View {...asGroup}
      testID={`attachment:${a().id}`}
      accessibilityLabel={`${a().name}，${st().text}${st().retry ? "重试" : ""}`}
      class="relative h-14 w-[200px] max-w-full flex-row items-center gap-2.5 rounded-xl border bg-surface pl-2 pr-1.5"
      classList={{ "border-hairline": a().status !== "failed", "border-danger-border": a().status === "failed" }}
    >
      <If
        when={a().kind === "image"}
        else={
          <View class={`h-10 w-10 shrink-0 items-center justify-center rounded-lg ${toneClass[kind().tone][0]}`}>
            <Text class={`text-[10px] font-bold ${toneClass[kind().tone][1]}`}>{kind().label}</Text>
          </View>
        }
      >
        <Thumb a={props.a} />
      </If>
      <View class="min-w-0 flex-1">
        <Text class="truncate text-[13px] font-medium text-title">{a().name}</Text>
        <View class="flex-row items-center gap-1">
          <Text testID={`attachment-status:${a().id}`} class={`min-w-0 shrink truncate text-xs leading-4 ${statusClass[st().tone]}`}>
            {st().text}
          </Text>
          <If when={st().retry}>
            <View role="button" testID={`retry:${a().id}`} accessibilityLabel={`重试上传 ${a().name}`} onPress={retry} class="shrink-0">
              <Text class="text-xs font-semibold leading-4 text-danger underline">重试</Text>
            </View>
          </If>
        </View>
      </View>
      <View
        role="button"
        testID={`remove-attachment:${a().id}`}
        accessibilityLabel={`移除 ${a().name}`}
        onPress={remove}
        class="h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full bg-fill active:bg-fill-medium"
      >
        <Icon name="x" size={12} />
      </View>
      <If when={a().status === "uploading"}>
        <View class="absolute bottom-1 left-2 right-2 h-[3px] overflow-hidden rounded-sm bg-fill">
          <View testID={`progress:${a().id}`} class="h-[3px] rounded-sm bg-primary" style={{ width: `${progress()}%` }} />
        </View>
      </If>
    </View>
  );
}

/** Reusable tray of attachment chips (used by both thread composer and new-thread composer). */
export function AttachmentListTray(props: {
  items: () => PendingAttachment[];
  sending?: () => boolean;
  onRetry: (id: string) => void;
  onRemove: (id: string) => void;
  testID?: string;
}) {
  return (
    <View testID={props.testID ?? "composer-attachments"} class="flex-row flex-wrap gap-2 px-3 pt-2.5">
      <If when={props.items().find(item => item.pastedText)}>
        {(item) => <Text testID="pasted-text-notice" class="w-full text-xs tabular-nums text-description">
          {`已将 ${Math.ceil(item().bytes / 1024)} KB 粘贴文本转为文件附件`}
        </Text>}
      </If>
      <Each of={props.items()} key={(a) => a.id}>
        {(a) => <AttachmentChip a={a} sending={props.sending} onRetry={props.onRetry} onRemove={props.onRemove} />}
      </Each>
    </View>
  );
}

/** The composer's row of chips (wraps). */
export function AttachmentTray(props: { store: Store }) {
  return (
    <AttachmentListTray
      items={props.store.attachments}
      sending={() => !!props.store.waitingSend()}
      onRetry={(id) => void props.store.retryAttachment(id)}
      onRemove={(id) => props.store.removeAttachment(id)}
    />
  );
}

/** Pre-check notice shown before/when picking files if no attachment storage is configured or available. */
export function StorageUnavailableBanner(props: { store: Store }) {
  const s = props.store;
  return (
    <If when={s.storageWarning()}>
      {(warning) => (
        <View
          testID="attachment-storage-warning"
          class="mx-3 mt-2.5 flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-warning-border bg-warning-bg px-3 py-2"
        >
          <Text testID="attachment-storage-warning-text" class="min-w-0 flex-1 text-xs leading-4 text-warning-fg">
            {warning().message}
          </Text>
          <View class="shrink-0 flex-row items-center gap-1.5">
            <If when={warning().settingsAction}>
              <Button
                testID="attachment-storage-open-settings"
                label="设置 → 存储"
                compact
                variant="secondary"
                onPress={() => {
                  s.clearStorageWarning();
                  s.openSettingsSection("storage");
                }}
              />
            </If>
            <View
              role="button"
              testID="attachment-storage-dismiss"
              accessibilityLabel="关闭提示"
              onPress={s.clearStorageWarning}
              class="h-6 w-6 items-center justify-center rounded-full active:bg-fill"
            >
              <Icon name="x" size={12} />
            </View>
          </View>
        </View>
      )}
    </If>
  );
}
