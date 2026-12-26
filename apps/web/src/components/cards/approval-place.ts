import type { ThreadSummary } from "@bosun/client-core";

/** macOS gives /tmp and /var by their real place too. */
const plain = (path: string) => path.replace(/^\/private(?=\/(?:tmp|var)\/)/, "");

/** Where a command would run: by the project's name inside the thread's own folder, and as a whole path anywhere else. */
export function approvalPlace({ location, workspace, attachment }: Pick<ThreadSummary, "location" | "workspace" | "attachment">, cwd: string): string {
  const branch = workspace?.branch ?? attachment?.branch?.replace(/^refs\/heads\//, "");
  const name = [location.project, branch].filter(Boolean).join(" · ");
  const path = plain(cwd);
  // Bosun keeps the working tree that it made for a thread in `worktrees/<id>`.
  const tree = [workspace?.id, attachment?.workspace].filter(Boolean).map(id => `/worktrees/${id}`).find(end => `${path}/`.includes(`${end}/`));
  const root = tree ? path.slice(0, path.indexOf(tree) + tree.length) : plain(location.path);
  const inside = root && (path === root || path.startsWith(`${root}/`)) ? path.slice(root.length + 1) : cwd;
  if (!inside || inside === ".") return name || location.machineName;
  return /^[/~]/.test(inside) || !name ? inside : `${name}/${inside}`;
}
