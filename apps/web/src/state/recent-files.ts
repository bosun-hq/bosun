import { parseRecentFilesMap, RECENT_FILES_KEY, recordRecentFileInMap } from "@bosun/client-core";

/** The project files that were mentioned last on this device, by project. */
export function recentFiles(scope: string): readonly string[] {
  try {
    return parseRecentFilesMap(window.localStorage.getItem(RECENT_FILES_KEY))[scope] ?? [];
  } catch {
    return [];
  }
}

export function recordRecentFile(scope: string, path: string): void {
  try {
    const known = parseRecentFilesMap(window.localStorage.getItem(RECENT_FILES_KEY));
    window.localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(recordRecentFileInMap(known, scope, path)));
  } catch {
    // The list is a convenience, so a full or blocked storage changes nothing else.
  }
}

/** File names belong to the account's projects, so they go when it signs out. */
export function clearRecentFiles(): void {
  try {
    window.localStorage.removeItem(RECENT_FILES_KEY);
  } catch {
    // Storage that cannot be written holds no list either.
  }
}
