/** A page is an opaque reference to names the machine offered to this client.
 * Only a page and a row number travel back. No client-supplied paths. */
export const FOLDER_PAGE_SIZE = 64;
export type FolderNavigation = { folder: string; child: number } | { folder: string; next: true };
export type ProjectFolders = { folder: string; names: string[]; more: boolean; canAdd: boolean };

export function isFolderName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= 255 && !name.startsWith(".") &&
    !!name.trim() && !/[\\/\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff\ufffd]/u.test(name);
}

export function readProjectFolders(value: unknown): ProjectFolders | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 4) return;
  const { folder, names, more, canAdd } = value as Partial<ProjectFolders>;
  if (typeof folder !== "string" || !/^[A-Za-z0-9_-]{24}$/.test(folder) || !Array.isArray(names) ||
      names.length > FOLDER_PAGE_SIZE || !names.every(isFolderName) || new Set(names).size !== names.length ||
      typeof more !== "boolean" || (more && names.length !== FOLDER_PAGE_SIZE) || typeof canAdd !== "boolean") return;
  return { folder, names, more, canAdd };
}
