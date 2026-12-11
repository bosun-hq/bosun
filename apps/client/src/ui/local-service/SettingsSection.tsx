// 设置 → 这台 Mac (P3.A.5 & P3.B.4):
// Shows only status, version, 重新启动, 停用/启用, and read-only visibility of any preserved
// other-account Bosun data directories on this Mac. Zero install/pair/foreign-service choices.
import { Clipboard, signal, Text, View } from "nsh";
import type { LocalMachineState, OtherDataDirectory } from "../../enrollment/local-mode";
import { Button, Dot, Spinner } from "../kit";
import { Glyph } from "../settings/AccountPage";
import { Section } from "../settings/parts";
import type { LocalService } from "./service";

function statusSummary(state: LocalMachineState): {
  dot: "success" | "warning" | "danger" | "busy" | "muted";
  title: string;
  detail?: string;
  version?: string;
} {
  switch (state.status) {
    case "ready":
      return {
        dot: "success",
        title: state.mode === "local" ? "运行中 · 本机模式" : "运行中",
        detail: state.mode === "local" ? "已自动接入这台 Mac，不登录也能直接工作" : "已自动接入当前账号，优先通过本机通道连接",
        version: state.version,
      };
    case "starting":
      return { dot: "busy", title: "正在启动本机…", detail: "正在准备本机运行环境，你可以先在输入框编写任务", version: state.version };
    case "restarting":
      return { dot: "busy", title: "正在重新启动…", detail: "正在重新加载本机服务，请稍候", version: state.version };
    case "disabled":
      if (state.reason) return { dot: "muted", title: "未内置本机服务", detail: state.reason };
      return { dot: "muted", title: "已停用", detail: "停用后打开 Bosun 不会自动启动本机服务，直到你再次点击「启用」", version: state.version };
    case "newer_version_running":
      return {
        dot: "warning",
        title: "已有新版本在运行",
        detail: `本机正在运行更新版本的 Bosun（${state.runningVersion}），当前版本不会接管它`,
      };
    case "schema_too_new":
      return {
        dot: "warning",
        title: "需要更新 Bosun",
        detail: "本机数据由更新版本的 Bosun 创建，当前版本不会打开或改动它，请更新 Bosun",
      };
    case "failed":
      return { dot: "danger", title: "启动失败", detail: state.reason || "本机服务暂时无法启动，请重试", version: state.version };
  }
}

const dotClass = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
  muted: "bg-fill-strong",
} as const;

function OtherDataNotice(props: { dirs: readonly OtherDataDirectory[] }) {
  const expanded = signal(false);
  const copied = signal<string | null>(null);
  return (
    <View testID="settings-other-data-dirs" class="mt-2 rounded-xl border border-hairline bg-fill-weak px-3.5 py-3">
      <View class="flex-row items-center justify-between gap-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text testID="settings-other-data-title" class="text-[13px] font-medium text-title">这台 Mac 上还有另一份 Bosun 数据</Text>
          <Text class="text-xs leading-4 text-description">属于其他账号或旧安装的数据已原样保留，未被修改、合并或删除。</Text>
        </View>
        <Button
          testID="settings-other-data-toggle"
          label={expanded() ? "收起路径" : "查看路径"}
          compact
          variant="tertiary"
          onPress={() => expanded.update((v) => !v)}
        />
      </View>
      <If when={expanded()}>
        <View testID="settings-other-data-paths" class="mt-2.5 gap-1.5 border-t border-hairline pt-2.5">
          <Each of={props.dirs} key={(d) => d.path}>
            {(entry) => (
              <View class="flex-row items-center justify-between gap-2">
                <Text testID="settings-other-data-path" class="min-w-0 flex-1 select-text font-mono text-xs text-subtitle">{entry().path}</Text>
                <Button
                  testID="settings-other-data-copy"
                  label={copied() === entry().path ? "已复制" : "复制"}
                  compact
                  variant="tertiary"
                  onPress={() => {
                    void Clipboard.writeText(entry().path).then(() => {
                      copied.set(entry().path);
                      setTimeout(() => { if (copied() === entry().path) copied.set(null); }, 1500);
                    }).catch(() => {});
                  }}
                />
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

/** 设置 › 机器 › 这台 Mac */
export function ThisMacPage(props: { service: LocalService }) {
  return (
    <View testID="settings-this-mac-page" class="gap-8">
      <View class="flex-row items-center gap-4">
        <View class="h-14 w-14 items-center justify-center"><Glyph name="mini" size={24} /></View>
        <Text class="min-w-0 flex-1 text-[22px] font-semibold leading-7 text-title">这台 Mac</Text>
      </View>
      <LocalServiceSection service={props.service} />
    </View>
  );
}

export function LocalServiceSection(props: { service: LocalService }) {
  const { service } = props;
  const info = () => statusSummary(service.state());
  const status = () => service.state().status;
  const turnedOff = () => { const state = service.state(); return state.status === "disabled" && !state.reason; };
  const busy = () => service.busy() || status() === "starting" || status() === "restarting";
  const otherDirs = () => service.state().otherDataDirs;

  return (
    <Section title="这台 Mac">
      <View testID="settings-local-service" class="min-h-[65px] flex-row items-center gap-4 px-1 py-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="flex-row items-center gap-2">
            <If when={info().dot === "busy"} else={<Dot color={dotClass[info().dot as keyof typeof dotClass]} size={8} />}>
              <Spinner size={12} />
            </If>
            <Text testID="settings-local-service-title" class="text-sm font-medium leading-[22px] text-title">{info().title}</Text>
            <If when={info().version}>
              <Text testID="settings-local-service-version" class="font-mono text-xs text-helper">{`v${info().version}`}</Text>
            </If>
          </View>
          <If when={info().detail}>
            <Text testID="settings-local-service-detail" class="text-xs leading-4 text-description">{info().detail}</Text>
          </If>
        </View>
        <View class="flex-row items-center gap-2">
          <If when={turnedOff()}>
            <Button
              testID="settings-local-service:enable"
              label="启用"
              variant="primary"
              compact
              disabled={busy()}
              onPress={() => void service.enable()}
            />
          </If>
          <If when={status() === "failed"}>
            <Button
              testID="settings-local-service:retry"
              label="重试"
              variant="primary"
              compact
              disabled={busy()}
              onPress={() => void service.retry()}
            />
          </If>
          <If when={status() === "ready" || status() === "failed" || status() === "starting" || status() === "restarting"}>
            <Button
              testID="settings-local-service:restart"
              label="重新启动"
              compact
              disabled={busy()}
              onPress={() => void service.restart()}
            />
            <Button
              testID="settings-local-service:disable"
              label="停用"
              variant="tertiary"
              compact
              disabled={busy()}
              onPress={() => void service.disable()}
            />
          </If>
        </View>
      </View>
      <If when={otherDirs().length > 0}>
        <OtherDataNotice dirs={otherDirs()} />
      </If>
    </Section>
  );
}
