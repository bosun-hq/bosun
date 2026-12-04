import callbackImage from "../../assets/fixtures/callback-preview.png";
import { SIGN_DIFF } from "./fixtures";
import type { LineRange, PreviewSource, ReferenceContent, ThreadSummary } from "./types";

type Source = PreviewSource & ({ content: ReferenceContent } | { type: "image"; asset: string });

export function previewSources(thread: ThreadSummary): Source[] {
  const terminal: Source = {
    id: "terminal-output", label: "测试输出", type: "terminal",
    content: { type: "terminal", text: "$ bun test\n✓ verifies the original request body\n✓ accepts UTF-8 signatures\n2 passed" },
  };
  if (thread.id === "t-pay") {
    return [
      { id: "callback-log", label: "pay-callback.log", type: "file_range", content: {
        type: "file_range", range: [1203, 1205],
        text: "POST /v2/callback\nSignatureMismatch: HTTP 500\nrequest body contains UTF-8",
      } },
      { id: "callback-image", label: "IMG_2231.png", type: "image", asset: callbackImage.url },
      terminal,
    ];
  }
  if (thread.id === "t-sync") {
    return [
      { id: "sign-file", label: SIGN_DIFF.file!, type: "file_range", content: {
        type: "file_range", range: [88, 94],
        text: SIGN_DIFF.lines.filter((line) => line.newLine !== undefined).map((line) => line.text ?? line.spans?.map((span) => span.text).join("") ?? "").join("\n"),
      } },
      terminal,
    ];
  }
  return [
    { id: "readme", label: "README.md", type: "file_range", content: {
      type: "file_range", text: `# ${thread.location.project}\n\nRun bun test to verify your changes.`,
    } },
    terminal,
  ];
}

export async function readPreviewSource(source: Source): Promise<ReferenceContent> {
  if ("content" in source) return source.content;
  const response = await fetch(source.asset);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!response.ok || bytes.length > 64 * 1024) throw new Error("Invalid image fixture");
  let raw = "";
  for (let offset = 0; offset < bytes.length; offset += 4096) {
    raw += String.fromCharCode(...bytes.subarray(offset, offset + 4096));
  }
  return { type: "image", mime: "image/png", base64url: btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") };
}

export function readRange(content: ReferenceContent, range?: LineRange): ReferenceContent {
  if (!range) return content;
  if (content.type === "image") throw new Error("An image has no lines");
  const lines = content.text.split(/\r\n|\r|\n/);
  const offset = (content.range?.[0] ?? 1) - 1;
  const [first, last] = range;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first <= offset || last < first || last > offset + lines.length) {
    throw new Error("Invalid line range");
  }
  return { ...content, range, text: lines.slice(first - offset - 1, last - offset).join("\n") };
}
