import { createContext, useContext } from "react";
import type { PictureSource } from "../state/pictures.ts";
import type { Formula } from "./math.ts";

export interface MessageLinks {
  /** Opens a thread that a `bosun://thread/…` link names. */
  openThread?: (threadId: string) => void;
  /** Reads the pictures of the thread's messages and of its project. */
  pictures?: PictureSource;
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
