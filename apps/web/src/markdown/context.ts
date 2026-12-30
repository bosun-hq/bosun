import { createContext, useContext } from "react";
import type { WorkTaskPullRequest } from "@bosun/client-core";
import type { PictureSource } from "../state/pictures.ts";
import type { Formula } from "./math.ts";

export interface PullRequestPreview {
  repo: string;
  number: number;
  /** What the thread's machine last read of it. */
  known?: WorkTaskPullRequest | undefined;
  /** It opens inside the app. */
  here: boolean;
  offline: boolean;
}

export interface DrawnImage { itemId: string; id: string; name: string }

export interface MessageLinks {
  /** Opens a thread that a `bosun://thread/…` link names. */
  openThread?: (threadId: string) => void;
  /** Reads the pictures of the thread's messages and of its project. */
  pictures?: PictureSource;
  /** The image of the thread that Antigravity drew under this name, for a link in the message `messageId`. */
  drawn?: (name: string, messageId?: string) => DrawnImage | undefined;
  /** Opens a file of the thread's project, by its path from there. Missing where files cannot be shown. */
  openFile?: (path: string, line?: number) => void;
  /** Opens what the thread changed, at a file. */
  openDiff?: (path: string) => void;
  /** Opens a pull request or issue of the thread's repository. False when the address is none of those. */
  openGitHub?: (url: string) => boolean;
  /** What to show of a pull request before it is opened. */
  pullRequest?: (url: string) => PullRequestPreview | undefined;
  /** There is no pointer that could rest on a link. */
  phone?: boolean;
}

/** What the links of a message can open inside the app. */
export const MessageLinksContext = createContext<MessageLinks>({});

/** The item of the thread whose text is shown, so that a link in it finds what its own turn made. */
export const MessageItemContext = createContext<string | undefined>(undefined);

export interface MessageText {
  formulas: readonly Formula[];
  /** The reply is still being written. */
  streaming: boolean;
}

/** What the blocks of one message share. */
export const MessageTextContext = createContext<MessageText>({ formulas: [], streaming: false });
export const useMessageText = () => useContext(MessageTextContext);
