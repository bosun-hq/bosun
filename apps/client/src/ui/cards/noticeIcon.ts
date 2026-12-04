// The icon of a notice (Desktop-Interactions, 状态与错误). Pure and free of nsh, so a root test can pin it: the slashed wifi for an
// offline machine, the info circle for an interruption or a compaction (the `stop` kind keeps its wire name), the alert triangle
// and the spinner as before.
import type { NoticeItem } from "../../data/types";
import type { GlyphName } from "../glyphs";
import type { IconName } from "../kit";

export type NoticeIcon = { icon: IconName } | { glyph: GlyphName };

const icons: Record<NoticeItem["icon"], NoticeIcon> = {
  alert: { icon: "alert" },
  offline: { glyph: "wifiOff" },
  stop: { glyph: "infoCircle" },
  spinner: { icon: "spinner" },
};

export function noticeIcon(kind: NoticeItem["icon"]): NoticeIcon {
  return icons[kind];
}
