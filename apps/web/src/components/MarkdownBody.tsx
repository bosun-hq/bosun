import React, { useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import hljs from "highlight.js/lib/core";
import typescript from "highlight.js/lib/languages/typescript";
import javascript from "highlight.js/lib/languages/javascript";
import bash from "highlight.js/lib/languages/bash";
import json from "highlight.js/lib/languages/json";
import rust from "highlight.js/lib/languages/rust";
import python from "highlight.js/lib/languages/python";
import css from "highlight.js/lib/languages/css";
import xml from "highlight.js/lib/languages/xml";
import diff from "highlight.js/lib/languages/diff";
import { Check, Copy } from "lucide-react";

hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("ts", typescript);
hljs.registerLanguage("tsx", typescript);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("js", javascript);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("sh", bash);
hljs.registerLanguage("json", json);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("python", python);
hljs.registerLanguage("py", python);
hljs.registerLanguage("css", css);
hljs.registerLanguage("html", xml);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("diff", diff);

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const highlighted = useMemo(() => {
    const clean = code.replace(/\n$/, "");
    try {
      if (language && hljs.getLanguage(language)) {
        return hljs.highlight(clean, { language }).value;
      }
      return hljs.highlightAuto(clean).value;
    } catch {
      return null;
    }
  }, [code, language]);

  const handleCopy = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(code).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="code-block">
      <div className="code-block__head">
        <span className="mono">{language || "text"}</span>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          style={{ minHeight: 32, padding: "0 8px", fontSize: 12 }}
          aria-label="复制代码"
          onClick={handleCopy}
        >
          {copied ? <Check size={14} strokeWidth={1.8} /> : <Copy size={14} strokeWidth={1.8} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre className="code-block__pre">
        {highlighted ? (
          <code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted }} />
        ) : (
          <code>{code}</code>
        )}
      </pre>
    </div>
  );
}

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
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

/** Parsing is slow, and the app draws every message again whenever anything changes. */
export const MarkdownBody = React.memo(function MarkdownBody({ markdown }: { markdown: string }) {
  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkCjkFriendly, remarkLineBreaks]}
        components={{
          code(props) {
            const { className, children } = props;
            const match = /language-([\w-]+)/.exec(className ?? "");
            const raw = String(children ?? "");
            const isBlock = Boolean(match) || raw.includes("\n");
            if (!isBlock) {
              return <code>{children}</code>;
            }
            return <CodeBlock language={match?.[1] ?? ""} code={raw} />;
          },
          pre({ children }) {
            return <>{children}</>;
          },
        }}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
});
