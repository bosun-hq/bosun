/** The editors on this computer. Only the desktop app can ask for them and start them. */

export type EditorProgram = "vscode" | "cursor" | "zed" | "xcode" | "gateway";

export interface EditorHost {
  /** The machine that this computer is, while its daemon runs. */
  machineId: string | null;
  /** The id that older threads of this machine carry. */
  legacyMachineId?: string | null;
  home: string | null;
  /** The user's own command, a JSON array. */
  customCommand?: string | null;
  /** Where each editor is, for the ones that are installed. */
  programs: Partial<Record<EditorProgram, string | null>>;
}

export interface LocalOpen {
  machineId: string;
  editor: Exclude<EditorProgram, "gateway"> | "custom" | "reveal";
  /** The project's folder. `path` is this folder or something in it. */
  root: string;
  path: string;
  line?: number;
}

/** `openLocally` fails with the codes `bosund_unavailable`, `editor_wrong_machine`, `editor_path_unavailable` and `editor_failed`. */
export interface EditorPort {
  discover(): Promise<EditorHost>;
  /** The daemon on this computer opens it. */
  openLocally(request: LocalOpen): Promise<void>;
  /** Hands the address of a project on another machine to the editor that takes it. */
  openRemote(url: string): Promise<void>;
  saveCommand(command: readonly string[]): Promise<void>;
}
