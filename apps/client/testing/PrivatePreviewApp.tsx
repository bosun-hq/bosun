import { mount, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { highlightFile } from "../src/data/file-highlighting";
import type { FileNode, FilePreview } from "../src/data/files";
import { rasterizePdf } from "../src/data/native-pdf-preview";
import { previewPdf } from "../src/data/pdf-preview";
import { createStore } from "../src/store";
import { FilePanel } from "../src/ui/FilePanel";
import { twoPagePdf } from "./pdf-fixture";

class PreviewFixture extends FakeDataSource {
  override async listFiles(): Promise<FileNode[]> {
    return ["code.ts", "document.pdf"].map(name => ({ kind: "file", name, path: name }));
  }

  override async readFile(_thread: string, path: string, signal?: AbortSignal): Promise<FilePreview> {
    if (path === "document.pdf") {
      return previewPdf(twoPagePdf("http://127.0.0.1:1/external"), rasterizePdf, signal);
    }
    const text = "const verification = 42;";
    return { kind: "text", text, format: "code", lines: highlightFile(path, text, text.length) };
  }
}

mount(() => {
  const source = new PreviewFixture();
  source.setConnection("connected");
  const store = createStore(source);
  return <View class="flex-1 flex-row">
    <FilePanel store={store} thread="fixture" />
  </View>;
});
