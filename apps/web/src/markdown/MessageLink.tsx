import React, { useContext, type MouseEvent, type ReactNode } from "react";
import { github } from "@bosun/client-core";
import { isPlainPress } from "../components/pr-panel/GitHubAnchor.tsx";
import { drawnImage, linkedFile } from "../files/paths.ts";
import { MessageLinksContext } from "./context.ts";
import { DrawnImageLink } from "./DrawnImageLink.tsx";
import { PullRequestLink } from "./PullRequestLink.tsx";
import { externalLinkUrl } from "./web-url.ts";

/** A link in a message. Web and mail addresses open outside the app, and a thread's address opens the thread. A file of the project, and a pull request or issue of its repository, opens beside the thread. Anything else is only text. */
export function MessageLink({ href = "", children }: { href?: string | undefined; children?: ReactNode }) {
  const { openThread, openFile, openGitHub, pullRequest, pictures } = useContext(MessageLinksContext);
  const external = externalLinkUrl(href);
  if (external && pullRequest && github.githubLink(external)?.kind === "pr") return <PullRequestLink url={external}>{children}</PullRequestLink>;
  if (external) {
    const onClick = openGitHub && ((event: MouseEvent) => { if (isPlainPress(event) && openGitHub(external)) event.preventDefault(); });
    return <a className="md-link" data-href={external} href={external} title={external} target="_blank" rel="noopener noreferrer" onClick={onClick}>{children}</a>;
  }
  const thread = /^bosun:\/\/thread\/([\w-]+)(?:\/|$)/.exec(href)?.[1];
  if (thread && openThread) return <button type="button" className="md-link" data-href={href} onClick={() => openThread(thread)}>{children}</button>;
  const drawn = drawnImage(href);
  if (drawn !== undefined) return <DrawnImageLink name={drawn}>{children}</DrawnImageLink>;
  const file = openFile && pictures && linkedFile(href, pictures.projectRoot, pictures.folder);
  if (file) return <button type="button" className="md-link" data-href={href} title={href} onClick={() => openFile(file.path, file.line)}>{children}</button>;
  return <span className="md-link md-link--inert" data-href={href} title={href}>{children}</span>;
}
