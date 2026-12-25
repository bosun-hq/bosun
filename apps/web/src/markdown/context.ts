import { createContext, useContext } from "react";
import type { PictureSource } from "../state/pictures.ts";
import type { Formula } from "./math.ts";

export interface MessageLinks {
  /** Opens a thread that a `bosun://thread/…` link names. */
  openThread?: (threadId: string) => void;
  /** Reads the pictures of the thread's messages and of its project. */
  pictures?: PictureSource;
  /** Opens a file of the thread's project, by its path from there. Missing where files cannot be shown. */
  openFile?: (path: string, line?: number) => void;
  /** Opens what the thread changed, at a file. */
  openDiff?: (path: string) => void;
  /** Opens a pull request or issue of the thread's repository. False when the address is none of those. */
  openGitHub?: (url: string) => boolean;
}

/** What the links of a message can open inside the app. */
export const MessageLinksContext = createContext<MessageLinks>({});

export interface MessageText {
  formulas: readonly Formula[];
  /** The reply is still being written. */
  streaming: boolean;
}

/** What the blocks of one message share. */
export const MessageTextContext = createContext<MessageText>({ formulas: [], streaming: false });
export const useMessageText = () => useContext(MessageTextContext);
