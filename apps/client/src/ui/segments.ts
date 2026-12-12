import { token } from "nsh";

/** Keep the visible rail independent from the 44pt hit areas on touch screens. */
export const segmentRail = "flex-row items-center gap-0.5 rounded-[8px] bg-fill-weak p-0.5";
export const segmentThumb = (selected: boolean) =>
  selected ? "rounded-[6px] bg-surface-strong" : "rounded-[6px]";
export const segmentLabel = (selected: boolean) =>
  selected ? "whitespace-nowrap font-medium text-title" : "whitespace-nowrap font-medium text-description hover:text-title";
export const segmentShadow = (selected: boolean) =>
  selected ? { boxShadow: [{ x: 0, y: 1, blur: 2, color: token("segment-shadow") }] } : {};
