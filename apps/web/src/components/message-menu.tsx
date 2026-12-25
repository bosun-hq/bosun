import { useRef } from "react";
import { FORK_COPY, messageQuote, messageTimeParts } from "@bosun/client-core";
import { copyText } from "../markdown/CodeBlock.tsx";
import { tableCsv } from "../markdown/table-csv.ts";
import { externalLinkUrl } from "../markdown/web-url.ts";
import { useContextMenu, type MenuItems } from "./Menu.tsx";
import { MenuSheet } from "./MenuSheet.tsx";
import type { OnFork, OnQuote } from "./Messages.tsx";

/** The text that is selected inside the element. */
export function selectedIn(element: HTMLElement | null): string {
  const selection = document.getSelection();
  const { anchorNode, focusNode } = selection ?? {};
  return anchorNode && focusNode && element?.contains(anchorNode) && element.contains(focusNode) ? selection!.toString().trim() : "";
}

export const selectionQuote = (itemId: string, text: string) =>
  ({ ...messageQuote({ id: itemId, md: text }), id: `text:${itemId}:${text.length}:${text.slice(0, 32)}` });

/** Makes the text of a message selectable on a touch screen, until the selection is gone. */
function selectText(message: HTMLElement) {
  message.dataset.select = "";
  document.getSelection()?.selectAllChildren(message.querySelector(".md-body") ?? message);
  const done = () => {
    if (!document.getSelection()?.isCollapsed) return;
    delete message.dataset.select;
    document.removeEventListener("selectionchange", done);
  };
  document.addEventListener("selectionchange", done);
}

/** The menu of a message: at the pointer, and on the phone in a sheet after a long press. It has what the pressed link or table cell offers too. */
export function useMessageMenu({ item, live = false, phone = false, onQuote, onFork, restarts = false }: {
  item: { id: string; md: string; ts: number };
  live?: boolean;
  phone?: boolean;
  onQuote?: OnQuote | undefined;
  onFork?: OnFork | undefined;
  restarts?: boolean;
}) {
  const selected = useRef("");
  const { on, menu } = useContextMenu({
    label: "消息操作",
    testId: `msg-menu:${item.id}`,
    links: true,
    items: (pressed): MenuItems => {
      const link = pressed.closest<HTMLElement>(".md-link");
      const url = link?.dataset.href?.trim() ?? "";
      const label = link?.textContent?.trim() ?? "";
      const table = pressed.closest(".md-table");
      const cell = table && !link ? pressed.closest("td, th")?.textContent?.replace(/ [↑↓]$/, "").trim() : undefined;
      const csv = table ? tableCsv.get(table) : undefined;
      const text = live ? "" : selected.current;
      const time = phone ? messageTimeParts(item.ts)?.full : undefined;
      return [
        link && url && !link.classList.contains("md-link--inert") && {
          id: "link-open", label: "打开链接",
          onSelect: () => { link.click(); },
        },
        link && url && { id: "link-copy", label: "复制链接", onSelect: () => copyText(externalLinkUrl(url) ?? url) },
        link && label && label !== url && { id: "link-copy-text", label: "复制文本", onSelect: () => copyText(label) },
        cell && { id: "cell-copy", label: "复制单元格", onSelect: () => copyText(cell) },
        csv && { id: "table-copy", label: "复制表格（CSV）", onSelect: () => copyText(csv()) },
        "rule",
        text && { id: "msg-copy-selection", label: "复制选中文字", onSelect: () => copyText(text) },
        text && onQuote && { id: "msg-quote-selection", label: "引用选中文字", onSelect: () => onQuote(selectionQuote(item.id, text)) },
        item.md && { id: "msg-copy", label: phone ? "复制" : "复制整条消息", ...(time ? { detail: time } : {}), onSelect: () => copyText(item.md) },
        phone && item.md && {
          id: "msg-select", label: "选择文字",
          onSelect: () => { const message = pressed.closest<HTMLElement>(".msg"); if (message) setTimeout(() => selectText(message)); },
        },
        !live && onQuote && item.md.trim() && { id: "msg-quote", label: "引用到输入框", onSelect: () => onQuote(messageQuote(item)) },
        !live && onFork && { id: "msg-menu-fork", label: FORK_COPY.fork, onSelect: () => onFork(item.id, false) },
        !live && onFork && restarts && { id: "msg-menu-restart", label: FORK_COPY.restart, onSelect: () => onFork(item.id, true) },
      ];
    },
    render: phone ? props => <MenuSheet title="消息操作" testId="message-actions-sheet" {...props} /> : undefined,
  });
  return {
    menu,
    on: {
      ...on,
      onContextMenu: (event: React.MouseEvent<HTMLElement>) => { selected.current = selectedIn(event.currentTarget); on.onContextMenu!(event); },
      onPointerDown: (event: React.PointerEvent<HTMLElement>) => { selected.current = ""; on.onPointerDown!(event); },
    },
  };
}
