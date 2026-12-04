import { openUrl, platform, signal } from "nsh";
import { AlertDialog } from "nsh/base";
import { editor } from "bosun/editor";
import { localStore } from "bosun/local-store";
import { hostKnown, localIdFor } from "./data/thisDevice";
import {
  EDITOR_IDS, EDITOR_LABELS, editorTarget, hasAmbiguousCodePosition, hasSshHost, parseCustomCommand, remoteEditorUrl,
  type BuiltinEditor, type EditorId, type EditorLocation, type EditorMachine, type EditorTarget, type FileReference,
} from "./editorTargets";

type Host = {
  machineId: string | null;
  legacyMachineId?: string | null;
  home: string | null;
  customCommand?: string | null;
  programs: Partial<Record<BuiltinEditor, string | null>>;
};
type Preference = { defaultEditor?: EditorId; custom?: string };
export type EditorSelection = { location: EditorLocation; machine: EditorMachine; file?: FileReference };
const SETTING = "open-in-editor";
const EMPTY_HOST: Host = { machineId: null, home: null, programs: {} };

export function createEditors() {
  const visible = platform.os === "macos" || platform.os === "linux";
  const host = signal<Host>(EMPTY_HOST);
  const preference = signal<Preference>({});
  const loading = signal(visible);
  // The local bosund's identity is known (or known to be missing) once the first discovery has settled. It does not
  // wait for the saved settings: a slow or locked settings store must not hide an action that needs only the host.
  const hostReady = signal(!visible);
  const busy = signal(false);
  // bosund can start, restart or finish "connect this Mac" after the client launched, so the identity read at
  // launch goes stale. Callers ask again when it matters. Every read, the launch one included, goes through here:
  // concurrent asks share one discovery, so an older answer can never overwrite a newer one. Resolves to whether
  // discovery itself worked.
  let refreshing: Promise<boolean> | undefined;
  function refreshHost(): Promise<boolean> {
    if (!visible) return Promise.resolve(false);
    return refreshing ??= (async () => {
      try {
        const native = await editor.discover();
        const discovered = native ? native as Host : EMPTY_HOST;
        host.set(discovered);
        if (!loading() && discovered.customCommand !== undefined) {
          const custom = discovered.customCommand;
          preference.update((previous) => ({
            ...previous, custom: custom && parseCustomCommand(custom) ? custom : undefined,
          }));
        }
        return !!native;
      } catch {
        host.update((previous) => ({ ...previous, machineId: null, legacyMachineId: null }));
        return false;
      }
    })().finally(() => { refreshing = undefined; });
  }
  if (visible) {
    const discovered = refreshHost();
    // Registered before the settings continuation below, so `host` is set when that one reads `customCommand`.
    void discovered.then(() => hostReady.set(true));
    void Promise.allSettled([discovered, localStore.getSetting(null, SETTING)]).then(async ([native, setting]) => {
      const stored = setting.status === "fulfilled" && setting.value && typeof setting.value === "object"
        ? setting.value as Preference : {};
      let custom = host().customCommand ?? undefined;
      if (custom && !parseCustomCommand(custom)) custom = undefined;
      // Move the previously saved command into the daemon's private settings once.
      const legacy = !custom && typeof stored.custom === "string" ? parseCustomCommand(stored.custom) : undefined;
      if (legacy && native.status === "fulfilled" && native.value) {
        try {
          await editor.configureCustom(legacy);
          custom = JSON.stringify(legacy);
        } catch {
          // The settings can be retried from the editor picker.
        }
      }
      preference.set({
        defaultEditor: stored.defaultEditor && EDITOR_IDS.includes(stored.defaultEditor) ? stored.defaultEditor : undefined,
        custom,
      });
      loading.set(false);
    });
  }

  function target({ location, machine, file }: EditorSelection) {
    const local = host();
    // One decision for "is this machine this computer": the id the local bosund reports (data/thisDevice.ts).
    return editorTarget(location, machine, localIdFor(local, location.machineId), local.home, file);
  }

  function unavailable(id: EditorId, target: EditorTarget | undefined): string | undefined {
    if (!target) return "无法确定项目或文件位置";
    if (target.local && id === "gateway") return "仅支持远程项目";
    if (!target.local) {
      if (id === "xcode") return "Xcode 无法通过 SSH 打开项目";
      if (id === "custom") return "自定义命令仅支持本机文件";
      if (id === "gateway" && target.file) return "JetBrains Gateway 仅支持打开项目";
      if (!hasSshHost(target)) return "机器清单中没有可用的 SSH 主机名";
      if ((id === "vscode" || id === "cursor") && target.file && hasAmbiguousCodePosition(target.path)) {
        return "此编辑器无法区分远程文件名中的冒号数字和行号";
      }
    }
    if (id !== "custom" && !host().programs[id]) return "未在本机找到";
    if (id === "custom" && !preference().custom) return "请先配置自定义命令";
  }

  function preferred(target: EditorTarget | undefined) {
    const saved = preference().defaultEditor;
    return saved && !unavailable(saved, target) ? saved : EDITOR_IDS.find((id) => !unavailable(id, target));
  }

  async function save(next: Preference) {
    await localStore.setSetting(null, SETTING, { defaultEditor: next.defaultEditor });
    preference.set(next);
  }

  async function open(selection: EditorSelection | undefined, choice?: EditorId) {
    if (!visible || loading() || busy()) return;
    busy.set(true);
    let id: EditorId | undefined;
    try {
      await refreshHost();
      const destination = selection && target(selection);
      id = choice ?? preferred(destination);
      const detail = !destination ? "无法确定项目或文件位置" :
        id ? unavailable(id, destination) :
        !destination.local && !hasSshHost(destination) ? "机器清单中没有可用的 SSH 主机名" : "本机没有可用于此位置的编辑器";
      if (detail || !id || !destination) {
        await showError(detail ?? "找不到编辑器");
        return;
      }
      if (choice) {
        try {
          await save({ ...preference(), defaultEditor: choice });
        } catch {
          await showError("无法保存此设备的默认编辑器，仍会打开所选编辑器");
        }
      }
      if (!destination.local) {
        const url = remoteEditorUrl(id, destination);
        if (!url || !(await openUrl(url)).opened) {
          await showError(`无法打开 ${EDITOR_LABELS[id]} 的链接，请检查本机安装和 SSH 配置`);
        }
      } else if (id !== "gateway") {
        await editor.openLocal({
          machineId: destination.machineId, root: destination.root, path: destination.path, line: destination.file?.line, editor: id,
        });
      }
    } catch (error) {
      const code = String(error);
      await showError(
        code.includes("EDITOR_PATH_UNAVAILABLE") ? "项目或文件不存在，或文件位于项目目录以外" :
        code.includes("EDITOR_WRONG_MACHINE") ? "本机 bosund 与该项目的机器不匹配" :
        code.includes("BOSUND_UNAVAILABLE") ? "无法连接本机 bosund，请启动或更新 Bosun 守护进程" :
        `无法启动 ${id ? EDITOR_LABELS[id] : "编辑器"}，请检查编辑器和项目路径`,
      );
    } finally {
      busy.set(false);
    }
  }

  /** Showing the project folder in Finder / the file manager (#605) works only for a project that is on THIS
   * machine: bosund of this machine does it, and a remote machine's path is never shown locally. Without a running
   * local bosund the local machine id is unknown, so nothing is offered. */
  function canReveal(selection: Pick<EditorSelection, "location" | "machine"> | undefined) {
    if (!visible || !hostReady() || !selection) return false;
    return !!target(selection)?.local;
  }

  async function reveal(selection: Pick<EditorSelection, "location" | "machine"> | undefined) {
    if (!visible || !hostReady() || busy()) return;
    busy.set(true);
    try {
      await refreshHost();
      const destination = selection && target(selection);
      if (!destination?.local) {
        await showError("项目不在这台电脑上", revealTitle());
        return;
      }
      await editor.openLocal({ machineId: destination.machineId, root: destination.root, path: destination.root, editor: "reveal" });
    } catch (error) {
      const code = String(error);
      await showError(
        code.includes("EDITOR_PATH_UNAVAILABLE") ? "项目文件夹不存在" :
        code.includes("EDITOR_WRONG_MACHINE") ? "本机 bosund 与该项目的机器不匹配" :
        code.includes("BOSUND_UNAVAILABLE") ? "无法连接本机 bosund，请启动或更新 Bosun 守护进程" :
        // 422 is also what a bosund without `reveal` answers, and the bridge passes no body: say both causes.
        code.includes("EDITOR_LAUNCH_FAILED") ? "没能打开项目文件夹，请检查系统的文件管理器；本机 bosund 版本过旧时也会这样，请更新" :
        "无法打开项目文件夹",
        revealTitle(),
      );
    } finally {
      busy.set(false);
    }
  }

  async function saveCustom(value: string) {
    const command = parseCustomCommand(value);
    if (!command) return "请输入有效的 JSON 参数数组。首项为可执行文件绝对路径，并将 {path} 放在 -- 之后。";
    if (busy() || loading()) return "请等待当前操作完成后重试";
    busy.set(true);
    try {
      await editor.configureCustom(command);
      const custom = JSON.stringify(command);
      preference.update((previous) => ({ ...previous, custom }));
      await save({ defaultEditor: "custom", custom });
    } catch {
      return "无法保存自定义命令，请检查此设备的本地存储";
    } finally {
      busy.set(false);
    }
  }

  /** Whether the local bosund has reported an id yet (data/thisDevice.ts). */
  const hostIdentified = () => hostKnown(host());

  return { visible, preference, loading, busy, hostIdentified, target, refreshHost, unavailable, preferred, open, canReveal, reveal, saveCustom };
}

/** What the folder icon names: Finder on macOS, the file manager on Linux. */
const revealApp = () => platform.os === "macos" ? "Finder" : "文件管理器";
export const revealLabel = () => platform.os === "macos" ? "在 Finder 中显示项目文件夹" : "在文件管理器中显示项目文件夹";
const revealTitle = () => platform.os === "macos" ? "在 Finder 中显示" : "在文件管理器中显示";

async function showError(message: string, title = "用编辑器打开") {
  await AlertDialog.show({ title, description: message, actions: [{ id: "ok", label: "好" }] });
}

export type Editors = ReturnType<typeof createEditors>;
