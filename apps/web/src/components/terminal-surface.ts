import type { TerminalSink } from "@bosun/client-core";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

/** Ghostty's default colours, in both themes of the app. */
const THEME = {
  background: "#282c34", foreground: "#ffffff", cursor: "#ffffff80", cursorAccent: "#282c34", selectionBackground: "#ffffff40",
  black: "#1d1f21", red: "#cc6666", green: "#b5bd68", yellow: "#f0c674", blue: "#81a2be", magenta: "#b294bb", cyan: "#8abeb7", white: "#c5c8c6",
  brightBlack: "#666666", brightRed: "#d54e53", brightGreen: "#b9ca4a", brightYellow: "#e7c547", brightBlue: "#7aa6da", brightMagenta: "#c397d8",
  brightCyan: "#70c0b1", brightWhite: "#eaeaea",
};

export interface TerminalSurface {
  sink: TerminalSink;
  size: { cols: number; rows: number };
  focus(): void;
  dispose(): void;
}

/** Draws one terminal into `host` and follows its size. */
export function openTerminalSurface(host: HTMLElement, on: {
  input: (bytes: Uint8Array) => void;
  resize: (cols: number, rows: number) => void;
  title: (title: string) => void;
}): TerminalSurface {
  const term = new Terminal({
    fontFamily: `"FiraCode Nerd Font", ${getComputedStyle(host).fontFamily}`,
    fontSize: 13,
    lineHeight: 1.25,
    scrollback: 5000,
    cursorBlink: true,
    theme: THEME,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);
  term.textarea?.setAttribute("aria-label", "终端");
  fit.fit();
  const encoder = new TextEncoder();
  term.onData(data => on.input(encoder.encode(data)));
  term.onBinary(data => on.input(Uint8Array.from(data, char => char.charCodeAt(0))));
  term.onResize(({ cols, rows }) => on.resize(cols, rows));
  term.onTitleChange(on.title);
  const observer = new ResizeObserver(() => {
    // A hidden panel has no size, and its terminal keeps the one it had.
    if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit();
  });
  observer.observe(host);
  return {
    get size() { return { cols: term.cols, rows: term.rows }; },
    sink: {
      write: bytes => term.write(bytes),
      gap: () => {
        term.reset();
        term.write("\r\n\u001b[2m[输出已丢失]\u001b[0m\r\n");
      },
      reset: () => term.reset(),
    },
    focus: () => term.focus(),
    dispose: () => {
      observer.disconnect();
      term.dispose();
    },
  };
}
