import React, { useContext, type ReactNode } from "react";
import { linkedFile } from "../files/paths.ts";
import { MessageLinksContext } from "./context.ts";
import { externalLinkUrl } from "./web-url.ts";

/** A link in a message. Web and mail addresses open outside the app, and a thread's address opens the thread. A file of the project opens beside the thread. Anything else is only text. */
export function MessageLink({ href = "", children }: { href?: string | undefined; children?: ReactNode }) {
  const { openThread, openFile, pictures } = useContext(MessageLinksContext);
  const external = externalLinkUrl(href);
  if (external) return <a className="md-link" data-href={external} href={external} title={external} target="_blank" rel="noopener noreferrer">{children}</a>;
  const thread = /^bosun:\/\/thread\/([\w-]+)(?:\/|$)/.exec(href)?.[1];
  if (thread && openThread) return <button type="button" className="md-link" data-href={href} onClick={() => openThread(thread)}>{children}</button>;
  const file = openFile && pictures && linkedFile(href, pictures.projectRoot, pictures.folder);
  if (file) return <button type="button" className="md-link" data-href={href} title={href} onClick={() => openFile(file.path, file.line)}>{children}</button>;
  return <span className="md-link md-link--inert" data-href={href} title={href}>{children}</span>;
}
