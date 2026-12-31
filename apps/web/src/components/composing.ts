import type { KeyboardEvent as ReactKeyboardEvent } from "react";

/**
 * Whether a key belongs to an input method that is choosing words. Safari and the desktop app end the composition before they
 * report the Enter that ended it, so `isComposing` is already false there. Only its key code, 229, still tells.
 */
export function composes(event: KeyboardEvent | ReactKeyboardEvent): boolean {
  const native = "nativeEvent" in event ? event.nativeEvent : event;
  return native.isComposing || native.keyCode === 229;
}
