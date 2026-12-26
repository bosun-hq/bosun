import { useEffect, useSyncExternalStore } from "react";
import type { BosunDataSource, EditorHost, EditorPort } from "@bosun/client-core";
import { isApple } from "../state/shortcuts.ts";
import {
  EDITOR_IDS, EDITOR_LABELS, knowsItself, localOpen, parseCommand, remoteAddress, targetOf, whyNot,
  type EditorId, type EditorPlace, type EditorTarget,
} from "./targets.ts";

const CHOICE_KEY = "bosun.web.editor.v1";
const NOTHING: EditorHost = { machineId: null, home: null, programs: {} };

function savedChoice(): EditorId | undefined {
  try {
    return EDITOR_IDS.find(id => id === window.localStorage.getItem(CHOICE_KEY));
  } catch {
    return;
  }
}

const codeOf = (err: unknown) => (err as { code?: string } | undefined)?.code;
const COMMON_FAILURES: Readonly<Record<string, string>> = {
  editor_wrong_machine: "本机 bosund 与该项目的机器不匹配",
  bosund_unavailable: "无法连接本机 bosund，请启动或更新 Bosun 守护进程",
};

interface EditorsState {
  host: EditorHost;
  choice: EditorId | undefined;
  /** This computer has answered once, so what it lacks is known. */
  known: boolean;
}

/** What the views share about the editors of this computer. Its actions fail with a message to show. */
export class Editors {
  private state: EditorsState = { host: NOTHING, choice: savedChoice(), known: false };
  private readonly listeners = new Set<() => void>();
  private reading: Promise<EditorHost> | undefined;

  constructor(private readonly port: EditorPort) {}

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  readonly snapshot = () => this.state;

  private change(next: Partial<EditorsState>) {
    this.state = { ...this.state, ...next };
    for (const listener of [...this.listeners]) listener();
  }

  /** The daemon can start, stop or join an account at any time, so it is asked again before each use. */
  refresh(): Promise<EditorHost> {
    return this.reading ??= this.port.discover()
      .catch(() => ({ ...this.state.host, machineId: null, legacyMachineId: null }))
      .then(host => {
        this.change({ host, known: true });
        return host;
      })
      .finally(() => { this.reading = undefined; });
  }

  target(place: EditorPlace | undefined): EditorTarget | undefined {
    return place && targetOf(place, this.state.host);
  }

  whyNot(id: EditorId, place: EditorPlace | undefined): string | undefined {
    return whyNot(id, this.target(place), this.state.host);
  }

  /** The chosen editor, or the first one that can open it. */
  preferred(place: EditorPlace | undefined): EditorId | undefined {
    const { choice } = this.state;
    return choice && !this.whyNot(choice, place) ? choice : EDITOR_IDS.find(id => !this.whyNot(id, place));
  }

  private choose(choice: EditorId) {
    this.change({ choice });
    try {
      window.localStorage.setItem(CHOICE_KEY, choice);
    } catch {
      // Only the memory is lost.
    }
  }

  /** With `choice`, that editor also becomes the default. */
  async open(place: EditorPlace, choice?: EditorId): Promise<void> {
    await this.refresh();
    const target = this.target(place);
    const id = choice ?? this.preferred(place);
    if (!target) throw new Error("无法确定项目或文件位置");
    if (!id) throw new Error(target.local || target.sshHost ? "本机没有可用于此位置的编辑器" : "机器清单中没有可用的 SSH 主机名");
    const reason = this.whyNot(id, place);
    if (reason) throw new Error(reason);
    if (choice) this.choose(choice);
    if (!target.local) {
      await this.port.openRemote(remoteAddress(id, target)!).catch(() => {
        throw new Error(`无法打开 ${EDITOR_LABELS[id]} 的链接，请检查本机安装和 SSH 配置`);
      });
    } else if (id !== "gateway") {
      await this.port.openLocally(localOpen(target, id)).catch((err: unknown) => {
        const code = codeOf(err) ?? "";
        throw new Error(code === "editor_path_unavailable"
          ? "项目或文件不存在，或文件位于项目目录以外"
          : COMMON_FAILURES[code] ?? `无法启动 ${EDITOR_LABELS[id]}，请检查编辑器和项目路径`);
      });
    }
  }

  canReveal(place: EditorPlace | undefined): boolean {
    return this.target(place)?.local ?? false;
  }

  /** Shows the project's folder in Finder or the file manager. */
  async reveal(place: EditorPlace): Promise<void> {
    await this.refresh();
    const target = this.target({ machine: place.machine, root: place.root });
    if (!target?.local) throw new Error("项目不在这台电脑上");
    await this.port.openLocally(localOpen(target, "reveal")).catch((err: unknown) => {
      const code = codeOf(err) ?? "";
      throw new Error(code === "editor_path_unavailable"
        ? "项目文件夹不存在"
        // An older daemon does not know this request and fails the same way.
        : COMMON_FAILURES[code] ?? "没能打开项目文件夹，请检查系统的文件管理器；本机 bosund 版本过旧时也会这样，请更新");
    });
  }

  async saveCommand(value: string): Promise<void> {
    const command = parseCommand(value);
    if (!command) throw new Error("请输入有效的 JSON 参数数组。首项为可执行文件绝对路径，并将 {path} 放在 -- 之后。");
    await this.port.saveCommand(command).catch(() => {
      throw new Error("无法保存自定义命令，请检查此设备的本地存储");
    });
    this.change({ host: { ...this.state.host, customCommand: JSON.stringify(command) } });
    this.choose("custom");
  }
}

export const revealLabel = () => `在${isApple() ? " Finder " : "文件管理器"}中显示项目文件夹`;

const made = new WeakMap<EditorPort, Editors>();
const never = () => () => {};
const nothing = () => undefined;
const LONGEST_WAIT = 10_000;

/** The editors of this computer, or nothing where the app cannot reach them. */
export function useEditors(source: BosunDataSource | undefined): Editors | undefined {
  const port = source?.editors;
  let editors = port && made.get(port);
  if (port && !editors) made.set(port, editors = new Editors(port));
  useSyncExternalStore<EditorsState | undefined>(editors?.subscribe ?? never, editors?.snapshot ?? nothing);
  useEffect(() => {
    if (!editors) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wait = LONGEST_WAIT / 2;
    let left = false;
    // A daemon that has not said which machine it is may still be starting.
    const ask = async () => {
      const host = document.hidden ? undefined : await editors.refresh();
      if (left || (host && knowsItself(host))) return;
      timer = setTimeout(() => void ask(), wait);
      wait = LONGEST_WAIT;
    };
    void ask();
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [editors]);
  return editors;
}
