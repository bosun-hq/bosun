// Message Markdown that never reaches the network on its own. TextView's default image rendering
// resolves an image's URL to size it, so a reply with `![x](https://…)` would make a request as
// soon as it is shown. Here images render as a chip (alt text and host, nothing loaded) that loads its
// own image only when a person presses it (./RemoteImage.tsx), HTML is shown as text (no `<img>`, no SVG
// `<image href>`), and links are only reported (a press opens nothing). PR preview data comes from the
// selected thread. Images a message really carries are attachments the client decrypted and checked
// (src/data/attachments.ts).
import { computed, split } from "nsh";
import { TextView, type TextViewBlock, type TextViewDocument, type TextViewProps } from "nsh/base";
import { isImagePath } from "../data/media-safety";
import type { Store } from "../store";
import { pullRequestLink } from "../data/pull-requests";
import { PullRequestMessageLink } from "./PullRequests";
import { PR_LINK_NODE, withPullRequestLinks } from "./pr-markdown";
import { openFence } from "./charts/markdown";
import { CodeBlock, trackLiveCodeBlock } from "./CodeBlock";
import { ProjectInlineImage } from "./media/ResourceImages";
import { MessageImage } from "./RemoteImage";
import { codeStateKey, markStreamed, tableStateKey } from "./streamed";

export { imageHost, InertImage } from "./RemoteImage";

const PROJECT_IMAGE_LINK_NODE = "bosun-project-image";

/** Rewrites standalone Markdown paragraphs containing only a local/project image link (`[caption](path.png)` or `file://...`)
 * into inline project image blocks (remote `http(s)` links are never rewritten). */
function withStandaloneImageLinks(document: TextViewDocument): TextViewDocument {
  const transformBlocks = (items: TextViewBlock[]): TextViewBlock[] => items.map((block) => {
    if (block.type === "paragraph") {
      const meaningful = block.content.filter((c) => !(c.type === "text" && c.text.trim() === ""));
      if (meaningful.length === 1 && meaningful[0]!.type === "link") {
        const link = meaningful[0]!;
        const url = link.url.trim();
        if (url && !/^https?:/i.test(url) && !/^data:/i.test(url) && isImagePath(url)) {
          const alt = TextView.plainText({ blocks: [{ type: "paragraph", content: link.content }] });
          return { type: "custom", name: PROJECT_IMAGE_LINK_NODE, attributes: { src: url, alt } };
        }
      }
      return block;
    }
    if (block.type === "blockquote") return { ...block, children: transformBlocks(block.children) };
    if (block.type === "details") return { ...block, children: transformBlocks(block.children) };
    if (block.type === "list") return { ...block, items: block.items.map((row) => ({ ...row, children: transformBlocks(row.children) })) };
    return block;
  });
  return {
    blocks: transformBlocks(document.blocks),
    footnotes: document.footnotes?.map((note) => ({ ...note, children: transformBlocks(note.children) })),
  };
}

type Props = Omit<TextViewProps, "html" | "document" | "links" | "renderImage" | "onImagePress" | "options"> & {
  streaming?: boolean;
  pullRequests?: Store;
  /** What names this text's code blocks for the state a person sets on them (wrapped or not): the message's id, so the
   * choice survives streamed chunks and a row unmounting from the virtual list. Without it, the view's own. */
  scope?: string;
  /** Optional project-relative directory for rebasing relative image links (used by FilePanel Markdown previews). */
  baseDir?: string;
};

let nextScope = 0;

/** Gives each code block of the document an id (`scope#n`, in reading order), which `CodeBlock` keeps its state by, and each custom
 * block (a table or chart fence) its place among them (the attribute `n`), which its state is keyed by; returns the last code block, and
 * the state keys of all of them. */
function numberBlocks(document: TextViewDocument, scope: string): { last?: { id: string; code: string }; keys: string[] } {
  let n = 0;
  let m = 0;
  let last: { id: string; code: string } | undefined;
  const keys: string[] = [];
  const visit = (blocks: TextViewBlock[]) => {
    for (const block of blocks) {
      if (block.type === "codeBlock") {
        block.id = `${scope}#${n++}`;
        last = { id: block.id, code: block.code };
        keys.push(codeStateKey(block.id));
      } else if (block.type === "blockquote" || block.type === "details") visit(block.children);
      else if (block.type === "list") for (const item of block.items) visit(item.children);
      else if (block.type === "custom") {
        if (block.name.startsWith("bosun-")) {
          block.attributes = { ...block.attributes, n: String(m) };
          keys.push(tableStateKey(scope, block.name, m++));
        }
        if (block.children) visit(block.children);
      }
    }
  };
  visit(document.blocks);
  for (const note of document.footnotes ?? []) visit(note.children);
  return { last, keys };
}

/** `TextView` for message text: no remote images, no HTML, links reported only. */
export function SafeMarkdown(props: Props) {
  // `split` keeps the props reactive (no destructuring).
  const [local, rest] = split(props, ["streaming", "pullRequests", "markdown", "renderCustom", "scope", "renderCodeBlock", "baseDir"]);
  const own = `md${++nextScope}`;
  const scope = () => local.scope ?? own;
  // A text with a fence is parsed here (the native parse is cheap, and the view would parse it anyway) so each code
  // block carries an id; a text without one goes to the view as it is.
  const parsed = computed(() => {
    const markdown = local.markdown;
    if (!markdown) return;
    const prLinks = !!local.pullRequests && !local.streaming && /github\.com/i.test(markdown);
    const projectImageLinks = !!local.pullRequests?.source.readProjectBlob && !local.streaming &&
      /\]\([^)]+\.(?:png|jpe?g|gif|webp|heic|heif|svg)(?:[?#][^)]*)?\)/i.test(markdown);
    if (!prLinks && !projectImageLinks && !markdown.includes("```") && !markdown.includes("~~~")) return;
    let document = TextView.parse(markdown, { html: false, streaming: !!local.streaming }, rest.extensions);
    if (prLinks) document = withPullRequestLinks(document);
    if (projectImageLinks) document = withStandaloneImageLinks(document);
    const { last, keys } = numberBlocks(document, scope());
    // What streams in front of the reader stays open (see ./streamed.ts): marked before the blocks are drawn.
    if (local.streaming) for (const key of keys) markStreamed(key);
    return { document, last };
  });
  // The block a streaming reply ends inside keeps its last line plain, and tokenises only what is new.
  // It is the last code block only when the fence the text ends in is that block: an open fence of an extension
  // (```bosun-chart, ```bosun-table) is a custom node, and the code block before it is finished.
  const open = computed(() => {
    const last = local.streaming && local.markdown ? parsed()?.last : undefined;
    const fence = last && openFence(local.markdown!);
    return last && fence && fence.body.trimEnd() === last.code.trimEnd() ? last.id : undefined;
  });
  // One owner per view: two views of the same item (or a row made again) never clear each other's mark.
  trackLiveCodeBlock(own, open);
  return (
    <TextView
      {...rest}
      markdown={parsed() ? undefined : local.markdown}
      document={parsed()?.document}
      renderCustom={(node) => {
        if (node.name === PROJECT_IMAGE_LINK_NODE && local.pullRequests && node.attributes?.src) {
          return (
            <ProjectInlineImage
              store={local.pullRequests}
              src={node.attributes.src}
              alt={node.attributes.alt ?? ""}
              scope={scope}
              streaming={() => !!local.streaming}
              baseDir={() => local.baseDir}
            />
          );
        }
        const url = node.attributes?.url;
        const ref = url && node.name === PR_LINK_NODE && pullRequestLink(url);
        if (ref && local.pullRequests) {
          return <PullRequestMessageLink refTarget={ref} url={url} label={node.text ?? ""} store={local.pullRequests} />;
        }
        return local.renderCustom?.(node);
      }}
      options={{ html: false, streaming: !!local.streaming }}
      links="report"
      renderCodeBlock={local.renderCodeBlock ?? CodeBlock}
      renderImage={(image) => <MessageImage image={image} scope={scope} streaming={() => !!local.streaming} store={local.pullRequests} baseDir={() => local.baseDir} />}
    />
  );
}
