// 设置 › 发布网站: this Mac's here.now API key, kept in the Mac's own secure credential store (never synced). The page shows only
// whether a key is configured, never the key; saving checks the format only, here.now checks the key itself when publishing.
import { signal, Text, View } from "nsh";
import type { ArtifactPublishPort } from "../../data/artifact-publish";
import { credentialFormatOk, failureOf } from "../../data/publish-flow";
import type { Store } from "../../store";
import { Actions, SecretField } from "../enrollment/parts";
import { Button, Dot } from "../kit";
import { Bullets, DangerButton, Modal } from "./AccountPage";
import { Section, SettingRow, Unavailable } from "./parts";

type KeyState = "loading" | "configured" | "missing" | "unknown";

export function PublishPage(props: { store: Store; port?: ArtifactPublishPort }) {
  const port = props.port ?? props.store.source.artifactPublisher;
  if (!port) {
    return (
      <View testID="settings-publish-page" class="gap-7">
        <Section title="发布网站">
          <Unavailable>当前客户端不支持发布网站。请在 macOS 版 Bosun 中配置。</Unavailable>
        </Section>
      </View>
    );
  }

  const state = signal<KeyState>("loading");
  const editing = signal(false);
  const value = signal("");
  const saving = signal(false);
  const error = signal<string | null>(null);
  const deleteOpen = signal(false);
  const deleting = signal(false);
  const deleteError = signal<string | null>(null);

  const refresh = async () => {
    try {
      state.set((await port.targets()).length > 0 ? "configured" : "missing");
    } catch (failure) {
      state.set("unknown");
      error.set(failureOf(failure).message);
    }
  };
  void refresh();

  const cancel = () => { value.set(""); error.set(null); editing.set(false); };
  const formatOk = () => credentialFormatOk(value());
  const save = async () => {
    if (saving() || !formatOk()) return;
    saving.set(true);
    error.set(null);
    try {
      await port.saveCredential(value());
      // The key leaves this page's state the moment it is stored.
      value.set("");
      editing.set(false);
      state.set("configured");
    } catch (failure) {
      error.set(failureOf(failure).message);
    } finally {
      saving.set(false);
    }
  };
  const remove = async () => {
    if (deleting()) return;
    deleting.set(true);
    deleteError.set(null);
    try {
      await port.deleteCredential();
      deleteOpen.set(false);
      state.set("missing");
    } catch (failure) {
      deleteError.set(failureOf(failure).message);
    } finally {
      deleting.set(false);
    }
  };

  const statusText = () => state() === "configured" ? "已配置" : state() === "missing" ? "未配置" : state() === "loading" ? "正在读取…" : "无法读取";

  return (
    <View testID="settings-publish-page" class="gap-7">
      <Section title="发布网站">
        <SettingRow label="发布目的地" detail="产物面板里的“发布网站”会把 HTML 或静态站点发布到 here.now 个人站点，每次发布前都会列出全部文件并请你确认。">
          <Text class="text-sm text-subtitle">here.now · 个人站点</Text>
        </SettingRow>
        <SettingRow label="here.now API 密钥" detail="只保存在这台 Mac 的安全凭据存储中，不会同步到其他设备。保存后不再显示原文。" last={!editing()}>
          <View class="flex-row items-center gap-2">
            <Dot color={state() === "configured" ? "bg-success" : "bg-fill-strong"} />
            <Text testID="publish-key-status" class="text-sm text-subtitle">{statusText()}</Text>
            <If when={!editing() && state() !== "loading"}>
              <Button testID="publish-key-edit" label={state() === "configured" ? "更换密钥" : "配置密钥"} variant="tertiary" compact
                onPress={() => { error.set(null); editing.set(true); }} />
            </If>
            <If when={!editing() && state() === "configured"}>
              <Button testID="publish-key-delete" label="删除" variant="tertiary" compact onPress={() => { deleteError.set(null); deleteOpen.set(true); }} />
            </If>
          </View>
        </SettingRow>
      </Section>

      <If when={!editing() ? error() : null}>{message => <Text testID="publish-key-error" class="px-1 text-sm text-danger">{message()}</Text>}</If>

      <If when={editing()}>
        <Section title={state() === "configured" ? "更换 here.now API 密钥" : "配置 here.now API 密钥"}
          action={<Button testID="publish-key-cancel" label="取消" variant="tertiary" compact disabled={saving()} onPress={cancel} />}>
          <View testID="publish-key-form" class="gap-3 pt-1">
            <SecretField id="publish-key-input" label="API 密钥" value={value()} masked autoFocus
              set={next => { value.set(next); if (error()) error.set(null); }} submit={() => void save()} disabled={saving()}
              placeholder="保存后不再显示原文" />
            <Text class="px-1 text-xs leading-4 text-description">
              保存时只检查格式（16–256 位字母、数字、- 或 _）。密钥在发布时才由 here.now 服务端验证。
            </Text>
            <If when={value().trim() !== "" && !formatOk()}>
              <Text testID="publish-key-format" class="px-1 text-xs leading-4 text-danger">密钥格式不对：应为 16–256 位字母、数字、- 或 _。</Text>
            </If>
            <If when={error()}>{message => <Text testID="publish-key-error" class="px-1 text-sm text-danger">{message()}</Text>}</If>
            <Actions>
              <Button testID="publish-key-save" label={saving() ? "正在保存…" : "保存密钥"} variant="primary"
                disabled={saving() || !formatOk()} onPress={() => void save()} />
            </Actions>
          </View>
        </Section>
      </If>

      <If when={deleteOpen()}>
        <Modal id="publish-key-delete-dialog" title="删除 here.now API 密钥？" close={() => deleteOpen.set(false)} dismissable={!deleting()} height={300}>
          {(request) => (
            <>
              <Bullets lines={[
                "只删除这台 Mac 上的密钥配置",
                "已发布的页面仍在 here.now 上，撤下或删除需要在 here.now 上操作",
                "之后再发布网站，需要先重新配置密钥",
              ]} />
              <If when={deleteError()}>{message => <Text testID="publish-key-delete-error" class="text-sm text-danger">{message()}</Text>}</If>
              <View class="mt-1.5 flex-row items-center justify-end gap-2">
                <Button testID="publish-key-delete-cancel" label="取消" variant="tertiary" disabled={deleting()} onPress={request} />
                <DangerButton id="publish-key-delete-confirm" label="删除密钥" text={deleting() ? "正在删除…" : "删除密钥"}
                  busy={deleting()} onPress={() => void remove()} />
              </View>
            </>
          )}
        </Modal>
      </If>
    </View>
  );
}
