// Where a PR or issue reference leads. The desktop shows a pull request as a tab of the right panel and has no opener; the iPhone shell
// registers one that pushes the preview page, so a message link, a timeline card and a details row all end there without each
// knowing which window they are in.
import type { GitHubTarget } from "@bosun/protocol";
import type { Store } from "../store";

export type GitHubOpener = (target: GitHubTarget) => boolean;

const openers = new WeakMap<Store, GitHubOpener>();

/** Registers the window's opener for a store; the returned function removes it. An opener answers false for what it cannot show. */
export function setGitHubOpener(store: Store, opener: GitHubOpener): () => void {
  openers.set(store, opener);
  return () => { if (openers.get(store) === opener) openers.delete(store); };
}

export const hasGitHubOpener = (store: Store): boolean => openers.has(store);

/** True when the window took the target; false leaves the caller's own way (the desktop's tab, or the browser). */
export function openGitHub(store: Store, target: GitHubTarget): boolean {
  return openers.get(store)?.(target) ?? false;
}
