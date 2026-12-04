// 发布网站 on the desktop Artifact panel: the button, the confirmation dialog (destination, every file, who can open it), progress and
// the result. The flow itself (when 发布 may call the port, what a failure offers next) is `data/publish-flow.ts`; this file only
// draws it. Internal Artifacts stay end-to-end encrypted and account-only; publishing is a separate step the person confirms here.
import { cleanup, Clipboard, Scroll, signal, Text, View } from "nsh";
import type { ArtifactPublishPort, PublishPreview } from "../data/artifact-publish";
import {
  formatBytes, phaseLabel, pressAction, PUBLISH_ACCESS_TEXT, PUBLISH_SIDE_EFFECT_TEXT, publishFlows, stale, totals, versionKey,
  type PublishController, type PublishFlow,
} from "../data/publish-flow";
import type { ArtifactItem, ThreadId } from "../data/types";
import { Button, Icon, ink, Spinner } from "./kit";
import { openExternalLink } from "./links";
import { Modal } from "./settings/AccountPage";

/** The controller's flow as a signal for as long as the caller is drawn. */
function flowSignal(controller: PublishController) {
  const flow = signal<PublishFlow>(controller.flow());
  cleanup(controller.subscribe(flow.set));
  return flow;
}

function Row(props: { label: string; value: string; testID: string }) {
  return (
    <View class="flex-row items-start gap-3">
      <Text class="w-[72px] shrink-0 text-sm leading-[22px] text-description">{props.label}</Text>
      <Text testID={props.testID} class="min-w-0 flex-1 text-sm leading-[22px] text-title">{props.value}</Text>
    </View>
  );
}

function FileList(props: { preview: PublishPreview }) {
  const sum = () => totals(props.preview);
  return (
    <View class="gap-1.5">
      <View class="flex-row items-center justify-between gap-3">
        <Text class="text-sm leading-[22px] text-description">文件</Text>
        <Text testID="publish-files-total" class="text-xs tabular-nums text-description">
          {`${sum().files} 个文件 · 共 ${formatBytes(sum().bytes)}`}
        </Text>
      </View>
      <Scroll testID="publish-files" class="rounded-xl border border-hairline bg-background" style={{ maxHeight: 180 }} contentClass="py-1">
        <Each of={props.preview.files} key={(file) => file.path}>
          {(file) => (
            <View testID={`publish-file:${file().path}`} class="flex-row items-center gap-3 px-3 py-1">
              <Text class="min-w-0 flex-1 truncate font-mono text-xs leading-5 text-body">{file().path}</Text>
              <Text class="shrink-0 text-xs tabular-nums text-description">{formatBytes(file().size)}</Text>
              <Text class="w-[96px] shrink-0 truncate text-right text-xs text-description">{file().contentType.split(";")[0]!}</Text>
            </View>
          )}
        </Each>
      </Scroll>
    </View>
  );
}

function dialogTitle(flow: PublishFlow): string {
  switch (flow.step) {
    case "setup": return "需要先配置 here.now API 密钥";
    case "publishing": return "正在发布网站";
    case "published": return "网站已发布";
    case "failed": return "发布未完成";
    default: return "发布到 here.now？";
  }
}

export function PublishDialog(props: {
  controller: PublishController;
  artifact: () => ArtifactItem | undefined;
  close: () => void;
  openSettings: () => void;
}) {
  const flow = flowSignal(props.controller);
  const copied = signal<"idle" | "copied" | "failed">("idle");
  const busy = () => flow().step === "checking" || flow().step === "publishing";
  const key = () => { const artifact = props.artifact(); return artifact ? versionKey(artifact) : ""; };
  const outdated = () => stale(flow(), key());
  const finish = () => { props.controller.reset(); props.close(); };
  const start = () => { const artifact = props.artifact(); if (artifact) void props.controller.start(artifact); };
  const publish = () => { const artifact = props.artifact(); if (artifact) void props.controller.confirm(artifact); };
  const clearUnknownCreate = () => { const artifact = props.artifact(); if (artifact) void props.controller.clearUnknownCreate(artifact); };
  const settings = () => { finish(); props.openSettings(); };
  /** The preview behind the dialog, kept on screen while it is confirmed, published or failed (not after success). */
  const shownPreview = (): PublishPreview | null => {
    const current = flow();
    if (current.step === "confirm" || current.step === "publishing") return current.preview;
    return current.step === "failed" ? current.preview ?? null : null;
  };
  const failed = () => { const current = flow(); return current.step === "failed" ? current : null; };
  const publishing = () => { const current = flow(); return current.step === "publishing" ? current : null; };
  const published = () => { const current = flow(); return current.step === "published" ? current : null; };
  const copy = (url: string) => {
    void Clipboard.writeText(url).then(() => copied.set("copied"), () => copied.set("failed"));
  };

  return (
    <Modal id="artifact-publish-dialog" title={dialogTitle(flow())} close={() => { if (!busy()) props.controller.reset(); props.close(); }}
      height={shownPreview() ? (failed()?.next === "check_site" ? 650 : 560) : 300} dismissable={!busy()}>
      {(request) => (
        <>
          <If when={flow().step === "checking" || flow().step === "idle"}>
            <View testID="publish-checking" class="flex-row items-center gap-2.5 py-2">
              <Spinner size={16} />
              <Text class="text-sm text-body">正在整理要发布的文件…</Text>
            </View>
          </If>

          <If when={flow().step === "setup"}>
            <Text testID="publish-setup" class="text-sm leading-[22px] text-body">
              发布网站前，请先在这台 Mac 的设置 › 发布网站 中配置 here.now API 密钥。产物本身仍可在 Bosun 内照常打开。
            </Text>
          </If>

          {/* Destination, access and every file: shown before 发布, and kept on screen while it runs and after. */}
          <If when={shownPreview()}>
            {(current) => (
              <View class="gap-3">
                <Row label="目的地" value={current().destination} testID="publish-destination" />
                <Row label="访问范围" value={PUBLISH_ACCESS_TEXT} testID="publish-access" />
                <FileList preview={current()} />
                <Text testID="publish-side-effect" class="text-xs leading-5 text-description">{PUBLISH_SIDE_EFFECT_TEXT}</Text>
              </View>
            )}
          </If>

          <If when={publishing()}>
            {(current) => (
              <View testID="publish-progress" class="flex-row items-center gap-2.5">
                <Spinner size={14} />
                <Text testID="publish-phase" class="text-sm tabular-nums text-body">{phaseLabel(current().progress)}</Text>
              </View>
            )}
          </If>

          <If when={published()}>
            {(done) => (
              <View class="gap-3">
                <Text class="text-sm leading-[22px] text-body">{PUBLISH_ACCESS_TEXT}。</Text>
                <View class="rounded-xl border border-hairline bg-background px-3 py-2.5" selectable>
                  <Text testID="publish-url" class="font-mono text-sm text-title">{done().url}</Text>
                </View>
                <Text class="text-xs leading-5 text-description">撤下或删除站点需要在 here.now 上操作。</Text>
              </View>
            )}
          </If>

          <If when={outdated()}>
            <View testID="publish-stale" class="flex-row items-center gap-2 rounded-xl border border-warning-border bg-warning-bg px-3 py-2">
              <Icon name="alert" size={14} color={ink.warningFg} />
              <Text class="min-w-0 flex-1 text-xs text-warning-fg">产物已更新，请重新预览并确认要发布的文件。</Text>
            </View>
          </If>

          <If when={failed()}>
            {(failure) => (
              <View testID={`publish-error:${failure().code}`} role="alert" class="flex-row items-start gap-2">
                <View class="pt-0.5"><Icon name="alert" size={14} color={ink.danger} /></View>
                <Text testID="publish-error" class="min-w-0 flex-1 text-sm leading-[22px] text-danger">{failure().message}</Text>
              </View>
            )}
          </If>

          <If when={failed()?.next === "check_site" && failed()?.preview}>
            <Text class="text-sm leading-[22px] text-body">如果站点其实已创建，再次发布会创建第二个站点。</Text>
          </If>

          {/* Footer: the safe action first, so 发布 is never where focus starts. */}
          <View class="mt-1.5 flex-row flex-wrap items-center justify-end gap-2">
            <If when={flow().step === "publishing"}>
              <Button testID="publish-hide" label="在后台继续" variant="tertiary" onPress={request} />
            </If>
            <If when={flow().step === "checking" || flow().step === "idle"}>
              <Button testID="publish-cancel" label="取消" variant="tertiary" onPress={request} />
            </If>
            <If when={flow().step === "setup"}>
              <Button testID="publish-cancel" label="取消" variant="tertiary" onPress={finish} />
              <Button testID="publish-open-settings" label="打开发布设置" variant="primary" onPress={settings} />
            </If>
            <If when={flow().step === "confirm"}>
              <Button testID="publish-cancel" label="取消" variant="tertiary" onPress={finish} />
              <If when={outdated()} else={<Button testID="publish-confirm" label="发布" variant="primary" onPress={publish} />}>
                <Button testID="publish-repreview" label="重新预览" variant="primary" onPress={start} />
              </If>
            </If>
            <If when={published()}>
              {(done) => (
                <>
                  <Button testID="publish-copy" label={copied() === "copied" ? "已复制" : copied() === "failed" ? "复制失败" : "复制链接"}
                    variant="tertiary" onPress={() => copy(done().url)} />
                  <Button testID="publish-open" label="在浏览器打开" variant="secondary" onPress={() => openExternalLink(done().url)} />
                  <Button testID="publish-done" label="完成" variant="primary" onPress={finish} />
                </>
              )}
            </If>
            <If when={failed()}>
              {(failure) => (
                <>
                  <Button testID="publish-cancel" label="关闭" variant="tertiary" onPress={finish} />
                  <If when={failure().next === "retry" && !outdated()}>
                    <Button testID="publish-retry" label="重试" variant="primary" onPress={publish} />
                  </If>
                  <If when={failure().next === "repreview" || (failure().next === "retry" && outdated())}>
                    <Button testID="publish-repreview" label="重新预览" variant="primary" onPress={start} />
                  </If>
                  <If when={failure().next === "check_site" && failure().preview}>
                    <Button testID="publish-clear-unknown" label="我已在 here.now 核对过，没有创建站点"
                      variant="secondary" onPress={clearUnknownCreate} />
                  </If>
                  <If when={failure().next === "settings"}>
                    <Button testID="publish-open-settings" label="打开发布设置" variant="primary" onPress={settings} />
                  </If>
                </>
              )}
            </If>
          </View>
        </>
      )}
    </Modal>
  );
}

/** The panel's 发布网站 state: which controller, whether the dialog is shown. The controller outlives both (see `publishFlows`). */
export function createArtifactPublishing(options: {
  port: () => ArtifactPublishPort | undefined;
  thread: ThreadId;
  artifact: () => ArtifactItem | undefined;
}) {
  const open = signal(false);
  const controller = () => {
    const port = options.port();
    const artifact = options.artifact();
    return port && artifact ? publishFlows(port, options.thread, artifact.artifact) : undefined;
  };
  /** 发布网站: show where a publish already is, or start a fresh local preview. */
  const press = () => {
    const current = controller();
    const artifact = options.artifact();
    if (!current || !artifact) return;
    if (pressAction(current.flow(), versionKey(artifact)) === "start") void current.start(artifact);
    open.set(true);
  };
  return { open, controller, press, close: () => open.set(false) };
}
