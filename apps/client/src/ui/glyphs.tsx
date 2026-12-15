// Icons of the Desktop-Media and Desktop-Charts boards, beside kit.tsx's (same one-colour SVGs,
// tinted with `tintColor`).
import { Image } from "nsh";
import circleX from "../../assets/icons/circle-x.svg";
import clock from "../../assets/icons/clock.svg";
import copy from "../../assets/icons/copy.svg";
import eye from "../../assets/icons/eye.svg";
import filter from "../../assets/icons/filter.svg";
import image from "../../assets/icons/image.svg";
import imageOff from "../../assets/icons/image-off.svg";
import infoCircle from "../../assets/icons/info-circle.svg";
import maximize from "../../assets/icons/maximize.svg";
import play from "../../assets/icons/play.svg";
import quote from "../../assets/icons/quote.svg";
import refresh from "../../assets/icons/refresh.svg";
import table from "../../assets/icons/table.svg";
import trash from "../../assets/icons/trash.svg";
import wifiOff from "../../assets/icons/wifi-off.svg";
import { ink } from "./kit";

const glyphs = { circleX, clock, copy, eye, filter, image, imageOff, infoCircle, maximize, play, quote, refresh, table, trash, wifiOff };
export type GlyphName = keyof typeof glyphs;

export function Glyph(props: { name: GlyphName; size?: number; color?: string }) {
  const size = props.size ?? 14;
  return <Image src={glyphs[props.name]} style={{ width: size, height: size, flexShrink: 0, tintColor: props.color ?? ink.subtitle }} />;
}
