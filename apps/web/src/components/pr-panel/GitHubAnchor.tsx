import type { AnchorHTMLAttributes, MouseEvent } from "react";
import { github, type ThreadId } from "@bosun/client-core";
import { usePanelOpeners } from "../../state/panel-openers.ts";

/** A press that should not open a new window or tab. */
export const isPlainPress = (event: MouseEvent) => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

/** The pull request of a thread. It opens beside the thread where its machine can read it, and on GitHub otherwise. */
export function GitHubAnchor({ threadId, inThread, href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { threadId?: ThreadId | undefined; inThread?: ThreadId | undefined; href: string; [data: `data-${string}`]: unknown }) {
  const { openGitHub } = usePanelOpeners();
  const target = threadId && openGitHub && github.githubLink(href);
  return (
    <a
      {...rest}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={event => {
        onClick?.(event);
        if (!target || event.defaultPrevented || !isPlainPress(event)) return;
        event.preventDefault();
        openGitHub(threadId, target, inThread);
      }}
    />
  );
}
