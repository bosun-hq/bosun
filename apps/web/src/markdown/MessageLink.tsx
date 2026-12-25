import React, { useContext, type ReactNode } from "react";
import { MessageLinksContext } from "./context.ts";
import { externalLinkUrl } from "./web-url.ts";

/** A link in a message. Web and mail addresses open outside the app, and a thread's address opens the thread. Anything else is only text. */
export function MessageLink({ href = "", children }: { href?: string | undefined; children?: ReactNode }) {
  const { openThread } = useContext(MessageLinksContext);
  const external = externalLinkUrl(href);
  if (external) return <a className="md-link" href={external} title={external} target="_blank" rel="noopener noreferrer">{children}</a>;
  const thread = /^bosun:\/\/thread\/([\w-]+)(?:\/|$)/.exec(href)?.[1];
  if (thread && openThread) return <button type="button" className="md-link" onClick={() => openThread(thread)}>{children}</button>;
  return <span className="md-link md-link--inert" title={href}>{children}</span>;
}
