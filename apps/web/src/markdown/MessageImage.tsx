import React from "react";
import { Icon } from "../components/Icon.tsx";
import { parseWebUrl } from "./web-url.ts";

/** Why a picture is not shown, and where it would come from. */
function reason(src: string): string {
  const web = parseWebUrl(src);
  if (web.ok) return `此主机未获准访问（${web.host}）${web.secure ? "" : " · 未加密"}`;
  if (web.reason === "login") return "含登录信息的地址不加载";
  if (web.reason === "invalid") return "无法确认的地址，不加载";
  if (/^data:/i.test(src.trim())) return "内嵌数据 · 未加载";
  return `${/^[a-z][a-z0-9+.-]*:/i.test(src.trim()) ? "无法确认的地址" : "相对路径"} · 未加载`;
}

/** A picture that a message links to. It is never fetched: asking for it would tell its host that the message was read. */
export function MessageImage({ src = "", alt = "" }: { src?: string | undefined; alt?: string | undefined }) {
  const why = reason(src);
  return (
    <span className="md-image" role="img" aria-label={`图片未加载：${alt || "无说明"}，${why}`}>
      <Icon name="image" size={13} />
      <span className="truncate">{alt || "图片"}</span>
      <small>· {why}</small>
    </span>
  );
}
