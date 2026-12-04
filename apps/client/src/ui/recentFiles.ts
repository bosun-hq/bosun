// Shared NSH Storage-backed recent-files store shared across main Composer, SplitPane Composer, and MobileComposer.
import { Storage } from "nsh";
import { createRecentFilesStore, registerRecentFilesStore } from "../data/recent-files";

export const recentFilesStore = createRecentFilesStore(Storage);
registerRecentFilesStore(recentFilesStore);
