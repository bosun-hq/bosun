import logo from "../../assets/brand/app-icon-macos.png";
import checklist from "./callback-checklist.png";
import { localFile } from "../../src/data/attachments";
import type { FileNode, FilePreview } from "../../src/data/files";
import { diffSpans } from "../../src/data/diffs";
import { SIGN_DIFF } from "../../src/data/fixtures";

type FileFixture = FilePreview | (() => Promise<FilePreview>);

async function localPng(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("Could not load preview test image");
  return localFile(new Uint8Array(await response.arrayBuffer()), "image/png");
}

const source = SIGN_DIFF.lines.filter((line) => line.type !== "del").map(diffSpans);
const file = (path: string): FileNode => ({ path, name: path.split("/").pop()!, kind: "file" });
const dir = (path: string, children: FileNode[]): FileNode => ({ path, name: path.split("/").pop()!, kind: "directory", children });

const paymentFiles: Record<string, FileFixture> = {
  "src/pay_core/sign.py": {
    kind: "text",
    format: "code",
    text: source.map((line) => line.map((span) => span.text).join("")).join("\n"),
    lines: source,
  },
  "tests/test_sign.py": {
    kind: "text",
    format: "code",
    text: "def test_signature():\n    assert sign_callback(b'order-42')",
  },
  "docs/callbacks.md": {
    kind: "text",
    format: "markdown",
    text: "# Callback verification\n\nKeep the raw request body for signature verification.\n\n- Preserve the original bytes.\n- Verify the header before processing the order.\n\n![Callback diagram](https://example.invalid/diagram.png)\n\n[Reference](https://example.invalid/reference)",
  },
  "docs/callback-checklist.pdf": async () => ({
    kind: "pdf-raster", pages: [{ image: await localPng(checklist.url), width: 560, height: 660 }], truncated: false,
  }),
  "assets/bosun.png": async () => ({ kind: "raster", image: await localPng(logo.url) }),
  "assets/replay.bin": { kind: "binary" },
  "README.md": { kind: "text", format: "markdown", text: "# Payments\n\nRun the signature tests before deploying." },
};

const paymentTree: FileNode[] = [
  dir("assets", [file("assets/bosun.png"), file("assets/replay.bin")]),
  dir("docs", [file("docs/callbacks.md"), file("docs/callback-checklist.pdf")]),
  dir("src", [dir("src/pay_core", [file("src/pay_core/sign.py")])]),
  dir("tests", [file("tests/test_sign.py")]),
  file("README.md"),
];

export function fileFixtures(project: string): { tree: FileNode[]; files: Record<string, FileFixture> } {
  if (project.startsWith("pay-")) return { tree: paymentTree, files: paymentFiles };
  return {
    tree: [file("README.md")],
    files: { "README.md": { kind: "text", format: "markdown", text: `# ${project}\n\nProject overview` } },
  };
}
