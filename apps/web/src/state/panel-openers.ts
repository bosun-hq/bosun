import { createContext, useContext } from "react";
import type { github, ThreadId } from "@bosun/client-core";

export interface PanelOpeners {
  /** Opens the plan of the thread, at something that the person decides when one is given. */
  openPlan?: (threadId: ThreadId, itemId?: string) => void;
  /** Takes the reader to an item in the conversation. */
  showInChat?: (threadId: ThreadId, itemId: string) => void;
  openThread?: (threadId: ThreadId, itemId?: string) => void;
  /** Opens a project file of the thread, at a line when one is given. Without a path it opens the list of files. */
  openFile?: (threadId: ThreadId, path?: string, line?: number) => void;
  /** Opens what the thread changed, at a file when one is given. */
  openDiff?: (threadId: ThreadId, path?: string) => void;
  /** Opens the page of a server that the thread runs. */
  openServer?: (threadId: ThreadId, port: number) => void;
  /** Opens a pull request or an issue that the machine of `threadId` can read. It shows beside `inThread` when that is another one. */
  openGitHub?: (threadId: ThreadId, target: github.GitHubTarget, inThread?: ThreadId) => void;
}

const Openers = createContext<PanelOpeners>({});
export const PanelOpenersProvider = Openers.Provider;
/** What can be opened in the right panel from here. An opener is missing where there is no such view, so its button is not drawn. */
export const usePanelOpeners = (): PanelOpeners => useContext(Openers);
