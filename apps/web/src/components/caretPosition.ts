const COPIED = [
  "borderBottomWidth", "borderLeftWidth", "borderRightWidth", "borderTopWidth", "boxSizing", "fontFamily", "fontSize", "fontStyle",
  "fontWeight", "letterSpacing", "lineHeight", "paddingBottom", "paddingLeft", "paddingRight", "paddingTop", "tabSize", "textIndent",
  "wordSpacing",
] as const;

/** Where the caret of a text field is drawn, relative to the field. Browsers do not tell, so a copy of the text is measured. */
export function caretPosition(field: HTMLTextAreaElement, index: number): { left: number; top: number } {
  const copy = document.createElement("div");
  const style = getComputedStyle(field);
  for (const name of COPIED) copy.style[name] = style[name];
  Object.assign(copy.style, {
    position: "absolute", visibility: "hidden", top: "0", left: "0", width: `${field.offsetWidth}px`,
    whiteSpace: "pre-wrap", overflowWrap: "break-word",
  });
  copy.textContent = field.value.slice(0, index);
  const mark = document.createElement("span");
  mark.textContent = "\u200b";
  copy.append(mark);
  document.body.append(copy);
  const position = { left: mark.offsetLeft, top: mark.offsetTop - field.scrollTop };
  copy.remove();
  return position;
}
