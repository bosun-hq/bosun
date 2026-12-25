import React from "react";

const files = import.meta.glob<string>("../assets/icons/*.svg", { query: "?raw", import: "default", eager: true });

/** The markup inside each icon's `<svg>`, by file name. */
const shapes = new Map<string, { attributes: string; body: string }>();
for (const [path, svg] of Object.entries(files)) {
  const [, attributes = "", body = ""] = /<svg([^>]*)>([\s\S]*)<\/svg>/.exec(svg) ?? [];
  shapes.set(path.slice(path.lastIndexOf("/") + 1, -4), { attributes, body });
}

const attribute = (attributes: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(attributes)?.[1];
/** The files are drawn in black. Icons take the colour of the text around them. */
const inherit = (value: string | undefined) => (value === "#000" ? "currentColor" : value);

/** One of Bosun's own icons, by its file name in `assets/icons`. */
export function Icon({ name, size = 16, color, className }: { name: string; size?: number; color?: string; className?: string }) {
  const shape = shapes.get(name);
  if (!shape) return null;
  const of = (key: string) => attribute(shape.attributes, key);
  return (
    <svg
      aria-hidden
      data-icon={name}
      className={className}
      width={size}
      height={size}
      viewBox={of("viewBox") ?? "0 0 24 24"}
      fill={inherit(of("fill")) ?? "currentColor"}
      stroke={inherit(of("stroke"))}
      strokeWidth={of("stroke-width")}
      strokeLinecap={of("stroke-linecap") as "round" | undefined}
      strokeLinejoin={of("stroke-linejoin") as "round" | undefined}
      style={{ flexShrink: 0, ...(color ? { color } : {}) }}
      dangerouslySetInnerHTML={{ __html: shape.body.replaceAll('"#000"', '"currentColor"') }}
    />
  );
}
