// Desktop right-click context menus for links, table cells, and rendered messages.
import { Clipboard, type Point } from "nsh";
import { isAvailable as desktopAvailable, Menu, type MenuItem } from "nsh/desktop";
import type { Store } from "../store";
import { canOpenMessageLink, openMessageLink } from "./links";

export type LinkContextMenuOptions = {
  store?: Store;
  url: string;
  label: string;
  onOpen?: () => void;
  canOpen?: boolean;
  extra?: readonly (MenuItem | null | undefined | false)[];
};

/** Builds the native menu items for a right-clicked link (打开链接 / 复制链接 / 复制文本 + optional extras). */
export function linkContextMenuItems(opts: LinkContextMenuOptions): MenuItem[] {
  const url = opts.url.trim();
  const label = opts.label.trim();
  const allowed = opts.canOpen ?? canOpenMessageLink(opts.store, url);
  const items: MenuItem[] = [];
  if (allowed && url) {
    items.push({
      label: "打开链接",
      onSelect: () => {
        if (opts.onOpen) opts.onOpen();
        else openMessageLink(opts.store, url);
      },
    });
  }
  if (url) {
    items.push({
      label: "复制链接",
      onSelect: () => { void Clipboard.writeText(url).catch(() => {}); },
    });
  }
  if (label && label !== url) {
    items.push({
      label: "复制文本",
      onSelect: () => { void Clipboard.writeText(label).catch(() => {}); },
    });
  }
  const extras = (opts.extra ?? []).filter((item): item is MenuItem => Boolean(item));
  if (extras.length > 0) {
    if (items.length > 0) items.push({ type: "separator" });
    items.push(...extras);
  }
  return items;
}

/** Shows the native desktop link context menu at `at`. */
export function popupLinkContextMenu(opts: LinkContextMenuOptions & { at?: Point }): void {
  if (!desktopAvailable) return;
  const items = linkContextMenuItems(opts);
  if (items.length > 0) void Menu.popup(items, opts.at);
}

/** Builds the native menu items for a right-clicked data table cell. */
export function tableCellContextMenuItems(opts: { text: string; csv: () => string }): MenuItem[] {
  const items: MenuItem[] = [];
  if (opts.text) {
    items.push({
      label: "复制单元格",
      onSelect: () => { void Clipboard.writeText(opts.text).catch(() => {}); },
    });
  }
  items.push({
    label: "复制表格（CSV）",
    onSelect: () => { void Clipboard.writeText(opts.csv()).catch(() => {}); },
  });
  return items;
}

/** Shows the native desktop table cell context menu at `at`. */
export function popupTableCellContextMenu(opts: { text: string; csv: () => string; at?: Point }): void {
  if (!desktopAvailable) return;
  const items = tableCellContextMenuItems(opts);
  if (items.length > 0) void Menu.popup(items, opts.at);
}
