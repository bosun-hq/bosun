// Lets `bun` load the client's UI modules without the nsh toolchain: a small stand-in for `nsh` (signals, host
// elements, `If`, `Each`) and a renderer that turns a component into plain data. Only the golden snapshot uses it, in
// its own process (golden-main.ts), so none of this reaches another test.
import { plugin } from "bun";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

export const SRC = join(import.meta.dir, "../../apps/client/src");

// ---- reactivity: enough for components and the store to read current values ----------------------------------------

type Effect = { deps: Set<Set<Effect>>; run: () => void };
let current: Effect | null = null;
let depth = 0;

function signal(initial?: unknown) {
  let value = initial;
  const subscribers = new Set<Effect>();
  const read = () => {
    if (current) { subscribers.add(current); current.deps.add(subscribers); }
    return value;
  };
  const set = (next: unknown) => {
    if (next === value) return;
    value = next;
    for (const effect of [...subscribers]) effect.run();
  };
  return Object.assign(read, { set, update: (fn: (v: unknown) => unknown) => set(fn(value)), peek: () => value });
}
function effect(fn: () => unknown) {
  const self: Effect = {
    deps: new Set(),
    run() {
      if (depth > 25) return;
      for (const set of self.deps) set.delete(self);
      self.deps.clear();
      const previous = current;
      current = self;
      depth++;
      try { fn(); } finally { current = previous; depth--; }
    },
  };
  self.run();
}
const untracked = <T>(fn: () => T): T => {
  const previous = current;
  current = null;
  try { return fn(); } finally { current = previous; }
};

// ---- elements ------------------------------------------------------------------------------------------------------

type Element = { type: unknown; props: Record<string, unknown>; children: unknown[] };
const FRAGMENT = Symbol("fragment");
const If = Symbol("If");
const Each = Symbol("Each");
const element = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Element =>
  ({ type, props: props ?? {}, children });
Object.assign(globalThis, { __h: element, __F: FRAGMENT, If, Each });

/** Components drawn as their name and props instead of their inner drawing. */
const LEAVES = new Set(["Icon", "Dot", "LimitIcon", "Glyph"]);
const KEPT = ["testID", "class", "classList", "style", "color", "name", "accessibilityLabel", "label", "title", "value", "size", "detail", "runtime", "series"];

export type Node = { tag: string; [key: string]: unknown; children?: (Node | string)[] };

export function render(input: unknown): (Node | string)[] {
  if (input === null || input === undefined || input === false || input === true || input === "") return [];
  if (typeof input === "string") return [input];
  if (typeof input === "number") return [String(input)];
  if (Array.isArray(input)) return input.flatMap(render);
  if (typeof input === "function") return render((input as () => unknown)());
  const { type, props, children } = input as Element;
  const own = children.length ? children : props.children === undefined ? [] : [props.children];
  if (type === FRAGMENT) return render(own);
  if (type === If) {
    const value = props.when;
    if (!value) return render(props.else);
    return own.flatMap(child => typeof child === "function" ? render((child as (get: () => unknown) => unknown)(() => value)) : render(child));
  }
  if (type === Each) {
    const draw = own[0] as (item: () => unknown, index: () => number) => unknown;
    return ((props.of ?? []) as unknown[]).flatMap((item, index) => render(draw(() => item, () => index)));
  }
  if (typeof type === "function") {
    if (LEAVES.has(type.name)) return [node(type.name, props, [])];
    return render((type as (p: unknown) => unknown)({ ...props, children: own.length > 1 ? own : own[0] }));
  }
  // Elements handed to a host element as props (a popover's trigger, a header) are drawn before its children.
  const slots = ["trigger", "header", "footer", "badge", "actions"].flatMap(key => render(props[key]));
  return [node(String(type), props, [...slots, ...own.flatMap(render)])];
}

function node(tag: string, props: Record<string, unknown>, children: (Node | string)[]): Node {
  const out: Node = { tag };
  // Distinguish equal-sized logos without recording the local checkout path.
  if (tag === "Image" && typeof props.src === "string" && (props.src.includes(join("brand", "runtimes")) || basename(props.src) === "prompt.svg")) {
    out.asset = basename(props.src);
  }
  for (const key of KEPT) {
    let value = props[key];
    if (value === undefined || typeof value === "function") continue;
    if (key === "classList") {
      value = Object.entries(value as Record<string, unknown>).filter(([, on]) => on).map(([name]) => name).join(" ");
      if (!value) continue;
    }
    out[key] = value;
  }
  if (children.length) out.children = children;
  return out;
}

export function find(nodes: (Node | string)[], matches: (node: Node) => boolean): Node[] {
  return nodes.flatMap(entry => typeof entry === "string" ? [] : matches(entry) ? [entry] : find(entry.children ?? [], matches));
}
export const byTestID = (nodes: (Node | string)[], prefix: string) => find(nodes, n => typeof n.testID === "string" && n.testID.startsWith(prefix));
export const texts = (nodes: (Node | string)[]): string[] => nodes.flatMap(entry => typeof entry === "string" ? [entry] : texts(entry.children ?? []));

// ---- module stand-ins ----------------------------------------------------------------------------------------------

const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(path) ? [path] : [];
});

const noop = () => undefined;
const special: Record<string, unknown> = {
  signal, effect, untracked,
  // Snapshots describe a settled frame. Native timing and intermediate frames
  // are exercised by the client tests in NSH.
  Easing: { bezier: (...points: number[]) => points },
  reduceMotion: () => true,
  createAnimatedValue: (initial: number) => {
    const value = signal(initial);
    return Object.assign(value, {
      toJSON: () => value(),
      interpolate: ({ inputRange: [x, y], outputRange: [a, b] }: {
        inputRange: [number, number]; outputRange: [number, number];
      }) => a + (b - a) * (Number(value()) - x) / (y - x),
    });
  },
  computed: (fn: (previous?: unknown) => unknown) => () => fn(),
  batch: (fn: () => unknown) => fn(),
  cleanup: noop,
  token: (name: string) => `token:${name}`,
  windowSize: () => ({ width: 1440, height: 900 }),
  safeArea: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  safeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  keyboardFrame: () => ({ height: 0 }),
  platform: { os: "macos" },
  Storage: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} },
};

export function install(): void {
  const wanted = new Map<string, Set<string>>();
  for (const file of files(SRC)) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/(?:import|export)\s+(?:type\s+)?(?:\*\s+as\s+\w+|(\w+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*"((?:nsh|bosun)(?:\/[\w-]+)?)"/g)) {
      const [, byDefault, named, specifier] = match;
      const names = wanted.get(specifier!) ?? new Set<string>();
      if (byDefault) names.add("default");
      for (const part of (named ?? "").split(",")) {
        const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim();
        if (name) names.add(name);
      }
      wanted.set(specifier!, names);
    }
  }
  const transpiler = new Bun.Transpiler({
    loader: "tsx",
    tsconfig: JSON.stringify({ compilerOptions: { jsx: "react", jsxFactory: "__h", jsxFragmentFactory: "__F" } }),
  });
  plugin({
    name: "nsh-stand-in",
    setup(build) {
      for (const [specifier, names] of wanted) {
        const exports = Object.fromEntries([...names].map(name =>
          [name, name in special ? special[name] : /^[A-Z]/.test(name) ? name : noop]));
        build.module(specifier, () => ({ loader: "object", exports }));
      }
      build.onLoad({ filter: /apps\/client\/src\/.*\.tsx$/ }, args =>
        ({ loader: "js", contents: transpiler.transformSync(readFileSync(args.path, "utf8")) }));
    },
  });
}
