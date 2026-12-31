/** The words between the app and the page of an artifact about 批注. The page's side is in `page-script.js`. */

/** Marks a reply that the person wrote about a part of an artifact. A page can't send one. */
export const ANNOTATION_KIND = "artifact_annotation";

/** A part of a page, by what it is and where it stands, never by where it was on the screen. */
export interface Anchor {
  type: "element" | "region" | "text";
  /** A selector. */
  path: string;
  tag: string;
  role: string;
  /** Its own words, shortened. The page wrote them. */
  label: string;
  /** Shares of the element's box: the point, or the corner of the region. */
  x: number;
  y: number;
  w?: number;
  h?: number;
  /** The selected words, and where they start in the text of the element. */
  quote?: string;
  start?: number;
}
export interface PageAnchor { id: string; anchor: Anchor }

export interface Rect { x: number; y: number; w: number; h: number }
/** `hidden`: out of view. `lost`: the page has no such part now. */
export type Place = { id: string; state: "hidden" | "lost" } | { id: string; state: "shown"; x: number; y: number; rect: Rect; lines?: Rect[] };

export type AnnotationEvent =
  | { type: "hover"; rect: Rect | null; x: number; y: number; title: string }
  | { type: "drag"; rect: Rect | null; lines?: Rect[] }
  /** `more`: one more part, next to those that are chosen. */
  | { type: "pick"; anchor: Anchor; rect: Rect; lines?: Rect[]; more: boolean }
  | { type: "places"; places: Place[] }
  | { type: "escape" };

export const MAX_ANCHORS = 200;
/** Parts of one 批注. */
export const MAX_PARTS = 20;

const isObj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const near = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e6;
const share = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1;
const word = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;

/** Control characters could end the line that quotes the text. */
const clean = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();

function readRect(value: unknown): Rect | undefined {
  if (!isObj(value)) return undefined;
  const { x, y, w, h } = value;
  return near(x) && near(y) && near(w) && near(h) && w >= 0 && h >= 0 ? { x, y, w, h } : undefined;
}

export function readAnchor(value: unknown): Anchor | undefined {
  if (!isObj(value)) return undefined;
  const { type, path, tag, role, label, x, y, w, h, quote, start } = value;
  if ((type !== "element" && type !== "region" && type !== "text") || !word(path, 2_048) || !path || !word(tag, 40) || !tag || !word(role, 40) || !word(label, 80) || !share(x) || !share(y)) return undefined;
  const anchor = { type, path, tag, role: clean(role), label: clean(label), x, y } as const;
  if (type === "element") return anchor;
  if (type === "text") return word(quote, 300) && quote.trim() && near(start) && start >= 0 ? { ...anchor, quote, start } : undefined;
  return share(w) && share(h) && w > 0 && h > 0 ? { ...anchor, w, h } : undefined;
}

/** The lines of a selection. The page may leave them out. */
function readLines(value: unknown): { lines?: Rect[] } {
  if (!Array.isArray(value) || value.length === 0 || value.length > 40) return {};
  return { lines: value.flatMap(line => readRect(line) ?? []) };
}

function readPlace(value: unknown): Place | undefined {
  if (!isObj(value) || !word(value.id, 100)) return undefined;
  const { id, state, x, y } = value;
  if (state === "hidden" || state === "lost") return { id, state };
  const rect = readRect(value.rect);
  return state === "shown" && near(x) && near(y) && rect ? { id, state, x, y, rect, ...readLines(value.lines) } : undefined;
}

/** What the page's script said, or nothing when it is not in order. */
export function readAnnotationEvent(type: string, value: Record<string, unknown>): AnnotationEvent | undefined {
  if (type === "escape") return { type };
  if (type === "hover" || type === "drag") {
    const rect = value.rect === null ? null : readRect(value.rect);
    if (rect === undefined) return undefined;
    if (type === "drag") return { type, rect, ...readLines(value.lines) };
    const { x, y } = value;
    return { type, rect, x: near(x) ? x : 0, y: near(y) ? y : 0, title: word(value.role, 40) && word(value.label, 80) ? anchorTitle({ type: "element", role: clean(value.role), label: clean(value.label) }) : "" };
  }
  if (type === "pick") {
    const [anchor, rect] = [readAnchor(value.anchor), readRect(value.rect)];
    return anchor && rect && { type, anchor, rect, ...readLines(value.lines), more: value.more === true };
  }
  if (type === "places" && Array.isArray(value.places) && value.places.length <= MAX_ANCHORS) {
    return { type, places: value.places.flatMap(place => readPlace(place) ?? []) };
  }
  return undefined;
}

const ROLE_NAME: Record<string, string> = {
  button: "按钮", link: "链接", textbox: "输入框", combobox: "下拉框", checkbox: "复选框", radio: "单选框", switch: "开关", slider: "滑块", tab: "标签页", menuitem: "菜单项",
  heading: "标题", ol: "列表", ul: "列表", dl: "列表", body: "页面", main: "主要内容", nav: "导航", header: "页眉", footer: "页脚", section: "区块", article: "文章", aside: "侧栏", form: "表单", figure: "图",
  div: "区块", span: "文字", strong: "文字", b: "文字", em: "文字", i: "文字", small: "文字", label: "标签", blockquote: "引用", pre: "代码", code: "代码", td: "单元格", th: "表头", tr: "表格行", hr: "分隔线", figcaption: "图注", iframe: "内嵌页面", audio: "音频", img: "图片", svg: "图形", canvas: "画布", table: "表格", p: "段落", li: "列表项", video: "视频",
};

/** They hold many things, so their words would only be the first of them. */
const HOLDERS = new Set(["body", "main", "nav", "header", "footer", "section", "article", "aside", "form", "figure", "ol", "ul", "dl", "div", "table", "canvas"]);

/** "按钮 · 播放一天" */
export function anchorTitle({ type, role, label }: Pick<Anchor, "type" | "role" | "label">): string {
  if (type === "text") return `文字 · “${label}”`;
  const name = type === "region" ? `${ROLE_NAME[role] ?? ""}区域` : ROLE_NAME[role] ?? "元素";
  return label && (type === "region" || !HOLDERS.has(role)) ? `${name} · ${label}` : name;
}

/** "按钮 · 播放一天，等 3 处" */
export const partsTitle = ({ anchor, more = [] }: { anchor: Anchor; more?: readonly Anchor[] | undefined }): string =>
  more.length > 0 ? `${anchorTitle(anchor)}，等 ${more.length + 1} 处` : anchorTitle(anchor);
