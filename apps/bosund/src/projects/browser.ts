import { FOLDER_PAGE_SIZE, isFolderName, type ProjectFolders } from "@bosun/protocol";
import { randomBytes } from "node:crypto";
import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { CommandError } from "../commands.ts";
import { verifyDirectoryName, type TerminalDirectory } from "../terminal/cwd.ts";
import { deniedCandidatePath } from "./discover.ts";
import type { FileProjectRegistry } from "./registry.ts";

type Page = ProjectFolders & {
  client: string;
  session: number;
  directory: TerminalDirectory;
  expires: number;
  generation: string | undefined;
};

const below = (path: string, root: string) => path === root || path.startsWith(root + sep);
const collator = new Intl.Collator(undefined, { numeric: true });
const order = (a: string, b: string) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

/** Machine-local, short-lived pages. Only the directory actually opened can be registered. */
export class ProjectFolderBrowser {
  private readonly pages = new Map<string, Page>();

  constructor(private readonly projects: FileProjectRegistry, private readonly home: string,
    private readonly state: string, private readonly now: () => number) {}

  async run(request: Record<string, unknown>, client: string, session: number, authorize: () => void) {
    const { op, expiresAt, folder, child, next } = request;
    const adding = op === "project_folder_add";
    if ((!adding && op !== "project_folders") ||
        Object.keys(request).some(key => !["op", "expiresAt", "folder", "child", "next"].includes(key)) ||
        typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt > this.now() + 60_000 ||
        (folder !== undefined && typeof folder !== "string") ||
        (child !== undefined && (!Number.isSafeInteger(child) || typeof child !== "number" || child < 0)) ||
        (next !== undefined && next !== true) || (next && child !== undefined) ||
        (adding ? (!folder || next || child !== undefined) : (folder !== undefined) !== (child !== undefined || !!next))) {
      throw new CommandError("invalid");
    }
    const page = typeof folder === "string" ? this.pages.get(folder) : undefined;
    const check = () => {
      authorize();
      if (expiresAt <= this.now()) throw new CommandError("expired");
      if (folder !== undefined && (!page || page.client !== client || page.session !== session ||
          page.expires <= this.now() || !verifyDirectoryName(page.directory) ||
          page.generation !== this.projects.candidateGeneration(page.directory.path))) throw new CommandError("unknown_candidate");
    };
    check();
    if (adding) {
      if (!page?.canAdd) throw new CommandError("not_readable");
      return this.projects.addBrowsedDirectory(page.directory.path, page.directory, check);
    }

    const [home, state] = await Promise.all([realpath(this.home), realpath(this.state)])
      .catch(() => { throw new CommandError("not_readable"); });
    if (!isAbsolute(this.home) || home === sep || below(home, state)) throw new CommandError("not_readable");
    const selected = page && typeof child === "number" ? page.names[child] : undefined;
    if (child !== undefined && !selected) throw new CommandError("invalid");
    const path = page ? (selected ? join(page.directory.path, selected) : page.directory.path) : home;
    if (!below(path, home) || below(path, state) || deniedCandidatePath(path)) throw new CommandError("not_readable");
    const pin = await this.projects.folderAccess(path);
    if (pin.status !== "ready" || pin.directory.path !== path) {
      throw new CommandError(pin.status === "busy" ? "busy" : "not_readable");
    }
    const after = next && page?.more ? page.names.at(-1) : undefined;
    if (next && !after) throw new CommandError("invalid");
    const entries = await readdir(path, { withFileTypes: true }).catch(() => { throw new CommandError("not_readable"); });
    check();
    if (!verifyDirectoryName(pin.directory)) throw new CommandError("not_readable");
    const names = entries.filter(entry => entry.isDirectory() && isFolderName(entry.name) &&
      !deniedCandidatePath(entry.name) && !below(join(path, entry.name), state) &&
      !(path === join(home, "Library") && entry.name === "Keychains") &&
      (!after || order(entry.name, after) > 0)).map(entry => entry.name).sort(order);
    const listing: ProjectFolders = {
      folder: randomBytes(18).toString("base64url"), names: names.slice(0, FOLDER_PAGE_SIZE),
      more: names.length > FOLDER_PAGE_SIZE, canAdd: path !== home && !below(state, path),
    };
    for (const [key, value] of this.pages) {
      if (value.expires <= this.now() || this.pages.size >= 256) this.pages.delete(key);
    }
    this.pages.set(listing.folder, { ...listing, client, session, directory: pin.directory,
      generation: this.projects.candidateGeneration(path), expires: this.now() + 5 * 60_000 });
    return listing;
  }
}
