import React, { isValidElement, useMemo, type ComponentProps, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import { ReplyBlock } from "../markdown/ChartBlock.tsx";
import { CodeBlock } from "../markdown/CodeBlock.tsx";
import { MessageTextContext, useMessageText } from "../markdown/context.ts";
import { CHART_LANGS, fenceTables, openFence, type ChartLang } from "../markdown/fences.ts";
import { FormulaView } from "../markdown/formula.tsx";
import { extractMath, markMath, MATH_ELEMENT, restoreMath } from "../markdown/math.ts";
import { closeOpenMarks } from "../markdown/writing.ts";
import { MessageImage } from "../markdown/MessageImage.tsx";
import { MessageLink } from "../markdown/MessageLink.tsx";
import { fencePastedCode } from "../markdown/pasted.ts";
import { Icon } from "./Icon.tsx";
import "../styles/markdown.css";

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName: string; hProperties: Record<string, string> };
}

/** Shows a line break as one. Agents write lists with one entry per line, which Markdown would run together. */
function remarkLineBreaks() {
  const visit = (node: MarkdownNode) => {
    if (!node.children) return;
    node.children = node.children.flatMap(child => {
      if (child.type !== "text" || !child.value?.includes("\n")) {
        visit(child);
        return [child];
      }
      return child.value.split(/[ \t]*\n/).flatMap((value, i): MarkdownNode[] => {
        const text = value ? [{ type: "text", value }] : [];
        return i === 0 ? text : [{ type: "break" }, ...text];
      });
    });
  };
  return visit;
}

/** Draws the indentation that `fencePastedCode` keeps as spaces, so that a copy of the text has spaces too. */
function remarkIndents() {
  const visit = (node: MarkdownNode) => {
    if (!node.children) return;
    node.children = node.children.flatMap((child, i, all): MarkdownNode[] => {
      visit(child);
      const spaces = child.type === "text" && (i === 0 || all[i - 1]!.type === "break") ? /^\u00a0+/.exec(child.value ?? "")?.[0] : undefined;
      if (!spaces) return [child];
      return [
        // The spaces right after a break would be dropped.
        { type: "text", value: "" },
        { type: "indent", children: [{ type: "text", value: " ".repeat(spaces.length) }], data: { hName: "span", hProperties: { className: "md-indent" } } },
        { type: "text", value: child.value!.slice(spaces.length) },
      ];
    });
  };
  return visit;
}

const textOf = (children: ReactNode) => (Array.isArray(children) ? children.join("") : String(children ?? ""));

const OpenFenceContext = React.createContext<{ lang: string; body: string } | null>(null);

function Fence({ className = "", children }: { className?: string; children?: ReactNode }) {
  const { streaming, formulas } = useMessageText();
  const open = React.useContext(OpenFenceContext);
  const code = textOf(children).replace(/\n$/, "");
  const language = /language-(\S+)/.exec(className)?.[1] ?? "";
  // The block that a reply ends inside is still being written.
  const live = !!open && open.lang === language && open.body.trim() === code.trim();
  // Tables draw their own formulas.
  if ((CHART_LANGS as readonly string[]).includes(language)) return <ReplyBlock name={language as ChartLang} text={code} live={live} />;
  return <CodeBlock code={restoreMath(code, formulas)} language={language} live={live} streaming={streaming} />;
}

const components: Components & Record<string, unknown> = {
  a: ({ href, children }: ComponentProps<"a">) => <MessageLink href={href}>{children}</MessageLink>,
  img: ({ src, alt }: ComponentProps<"img">) => <MessageImage src={typeof src === "string" ? src : undefined} alt={alt} />,
  code: function InlineCode({ children }: ComponentProps<"code">) {
    return <code>{restoreMath(textOf(children), useMessageText().formulas)}</code>;
  },
  pre: ({ children }: ComponentProps<"pre">) =>
    isValidElement<{ className?: string; children?: ReactNode }>(children) ? <Fence {...children.props} /> : <>{children}</>,
  // The boxes of a task list show what is done. The agent ticks them, not the reader.
  input: ({ checked }: ComponentProps<"input">) => (
    <span className="md-check" role="checkbox" aria-checked={!!checked} aria-readonly="true">{checked && <Icon name="check" size={11} />}</span>
  ),
  [MATH_ELEMENT]: function MathMark({ formula }: { formula?: string }) {
    const found = useMessageText().formulas[Number(formula)];
    return found ? <FormulaView formula={found} /> : null;
  },
};

/** Addresses are checked where a link is drawn, so none is dropped here. */
const keepUrl = (url: string) => url;

/** Parsing is slow, and the app draws every message again whenever anything changes. */
export const MarkdownBody = React.memo(function MarkdownBody({ markdown, streaming = false, typed = false, size }: {
  markdown: string;
  /** The message is still being written. */
  streaming?: boolean;
  /** A person typed it. Code that they pasted without a fence is shown as code. */
  typed?: boolean;
  /** "card" is the smaller text inside a card. */
  size?: "card";
}) {
  const message = useMemo(() => {
    const { text, formulas } = extractMath(typed ? fencePastedCode(markdown) : markdown, streaming);
    return { text: fenceTables(streaming ? closeOpenMarks(text) : text), formulas, streaming };
  }, [markdown, streaming, typed]);
  const { text, formulas } = message;
  const open = useMemo(() => (streaming ? openFence(text) : null), [streaming, text]);
  const plugins = useMemo(
    () => [remarkGfm, remarkCjkFriendly, remarkLineBreaks, ...(typed ? [remarkIndents] : []), () => (tree: unknown) => markMath(tree as Parameters<typeof markMath>[0], formulas)],
    [formulas, typed],
  );
  return (
    <MessageTextContext.Provider value={message}>
      <OpenFenceContext.Provider value={open}>
        <div className={size === "card" ? "md-body md-body--card" : "md-body"}>
          <ReactMarkdown remarkPlugins={plugins} components={components as Components} urlTransform={keepUrl}>{text}</ReactMarkdown>
        </div>
      </OpenFenceContext.Provider>
    </MessageTextContext.Provider>
  );
});
