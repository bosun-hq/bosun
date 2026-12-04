// Headless UI test app for P2.6-A & P2.6-C (cross-machine / cross-device media & file preview):
// Wraps a FakeDataSource with real `readProjectBlob`, `readAttachment`, and `attachmentExporter`
// so every unified resource-preview path (inline Markdown images, security denials, 12-image cap,
// tool-call image thumbnails, Lightbox, FilePanel, scratch threads, Settings encrypted cache) runs live.
import { ProtocolError } from "@bosun/protocol";
import { host, mount, signal, Text, View } from "nsh";
import { Desktop } from "../Desktop";
import { localFile, sha256Hex } from "../src/data/attachments";
import type { AttachmentExporter } from "../src/data/export-attachment";
import type { FileNode, FilePreview } from "../src/data/files";
import type { DataSource } from "../src/data/source";
import type { DataEvent, ThreadSnapshot, TimelineItem } from "../src/data/types";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

// Valid 1x1 PNG (bytes A)
const PNG_A = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);
// Valid 2x1 PNG (bytes B)
const PNG_B = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);
// HEIC header bytes
const HEIC_BYTES = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0]);
const PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n1 0 obj <<>> endobj\n%%EOF\n");

const PROJECT_ROOT = "/Users/dev/demo-media";
const OTHER_ROOT = "/Users/dev/demo-other";

const savedFiles = signal<string[]>([]);
const requestedBlobs = signal<string[]>([]);
const chartFetchCount = signal(0);
const exportMode = signal<"ok" | "cancel" | "fail">(
  host.params.exportMode === "cancel" ? "cancel" : host.params.exportMode === "fail" ? "fail" : "ok",
);
let emitExtraEvent: ((event: DataEvent) => void) | undefined;

const exporter: AttachmentExporter = async (name, _bytes) => {
  savedFiles.update((list) => [...list, name]);
  if (exportMode() === "fail") throw new Error("synthetic export error");
  return exportMode() === "ok";
};

function makeMediaTestSource(): DataSource {
  const extraFiles: FileNode[] = [
    {
      name: "docs",
      path: "docs",
      kind: "directory",
      children: [
        { name: "chart.png", path: "docs/chart.png", kind: "file" },
        { name: "wide.png", path: "docs/wide.png", kind: "file" },
        { name: "spec.pdf", path: "docs/spec.pdf", kind: "file" },
        { name: "oversized.pdf", path: "docs/oversized.pdf", kind: "file" },
        { name: "photo.heic", path: "docs/photo.heic", kind: "file" },
        { name: "huge.bin", path: "docs/huge.bin", kind: "file" },
        {
          name: "guides",
          path: "docs/guides",
          kind: "directory",
          children: [
            { name: "readme.md", path: "docs/guides/readme.md", kind: "file" },
            { name: "pic.png", path: "docs/guides/pic.png", kind: "file" },
          ],
        },
      ],
    },
    {
      name: "src",
      path: "src",
      kind: "directory",
      children: [{ name: "app.ts", path: "src/app.ts", kind: "file" }],
    },
  ];

  const otherFiles: FileNode[] = [
    {
      name: "src",
      path: "src",
      kind: "directory",
      children: [{ name: "other.ts", path: "src/other.ts", kind: "file" }],
    },
  ];

  const threadSummary = {
    id: "t-p26c",
    title: "P2.6-C 跨设备媒体预览",
    location: {
      machineId: "mac-mini",
      runtime: "Claude Code" as const,
      project: "demo-media",
      path: PROJECT_ROOT,
      model: "claude-sonnet-4-5",
      branch: "main",
      mode: "需审批" as const,
    },
    updatedAt: Date.now() + 10_000,
    badge: null,
    messageCount: 4,
    waiting: [],
    subtasks: [],
  };

  const scratchSummary = {
    id: "t-scratch",
    title: "临时对话",
    location: {
      machineId: "mac-mini",
      runtime: "Claude Code" as const,
      project: "临时对话",
      scratch: true as const,
      path: "",
      model: "claude-sonnet-4-5",
      branch: "",
      mode: "需审批" as const,
    },
    updatedAt: Date.now() + 9_000,
    badge: null,
    messageCount: 1,
    waiting: [],
    subtasks: [],
  };

  const otherSummary = {
    id: "t-other",
    title: "另一个项目线程",
    location: {
      machineId: "mac-mini",
      runtime: "Claude Code" as const,
      project: "demo-other",
      path: OTHER_ROOT,
      model: "claude-sonnet-4-5",
      branch: "main",
      mode: "需审批" as const,
    },
    updatedAt: Date.now() + 8_000,
    badge: null,
    messageCount: 1,
    waiting: [],
    subtasks: [],
  };

  const twentyMd = Array.from({ length: 20 }, (_, i) => `![batch-${i + 1}](docs/batch-${i + 1}.png)`).join("\n");

  const p26cItems: TimelineItem[] = [
      {
        kind: "assistant",
        id: "a-inline",
        streaming: false,
        md: [
          "下面展示跨机器项目图片与安全拒绝：",
          "![架构图](docs/chart.png)",
          `![绝对路径图](${PROJECT_ROOT}/docs/abs.png)`,
          `![中文路径](file://${PROJECT_ROOT}/%E6%88%AA%E5%9B%BE/%E6%95%88%E6%9E%9C%201.png)`,
          "![越界图](/etc/passwd)",
          "![密钥图](.env.local)",
          "![远程图](https://other.example.org/r.png)",
          "代码位置：[src/app.ts:2](src/app.ts:2)",
        ].join("\n\n"),
      },
      {
        kind: "worklog",
        id: "w-tool-img",
        toolCall: true,
        summary: "读取 shot.png",
        steps: [],
        calls: [
          {
            id: "tc-img-1",
            status: "ok",
            kind: "read",
            summary: "读取 shot.png",
            verb: "读取",
            target: "shot.png",
            path: `${PROJECT_ROOT}/docs/chart.png`,
            duration: "0.2s",
            attachments: [
              {
                name: "shot.png",
                size: `${PNG_B.length} B`,
                bytes: PNG_B.length,
                width: 2,
                height: 1,
                attachmentId: "att-tool-1",
                mime: "image/png",
              },
            ],
          },
        ],
      },
      {
        kind: "assistant",
        id: "a-twenty",
        streaming: false,
        md: twentyMd,
      },
    ];
  const scratchItems: TimelineItem[] = [{ kind: "assistant", id: "a-scratch", streaming: false, md: "![临时图](docs/chart.png)" }];

  const p26cSnapshot: ThreadSnapshot = {
    summary: threadSummary,
    run: null,
    queued: [],
    details: { pullRequests: [], servers: [], scripts: [], previousAgents: 0 },
    seq: 1,
  };

  const scratchSnapshot: ThreadSnapshot = {
    summary: scratchSummary,
    run: null,
    queued: [],
    details: { pullRequests: [], servers: [], scripts: [], previousAgents: 0 },
    seq: 1,
  };

  const otherSnapshot: ThreadSnapshot = {
    summary: otherSummary,
    run: null,
    queued: [],
    details: { pullRequests: [], servers: [], scripts: [], previousAgents: 0 },
    seq: 1,
  };

  const extraListeners = new Set<(event: DataEvent) => void>();
  emitExtraEvent = (event: DataEvent) => {
    for (const fn of extraListeners) fn(event);
  };

  class MediaPreviewSource extends FakeDataSource {
    override subscribe(fn: (event: DataEvent) => void) {
      const off = super.subscribe(fn);
      extraListeners.add(fn);
      return () => {
        off();
        extraListeners.delete(fn);
      };
    }
    override async threads() {
      return [
        { ...threadSummary, seq: 1 },
        { ...scratchSummary, seq: 1 },
        { ...otherSummary, seq: 1 },
        ...(await super.threads()),
      ];
    }
    override async thread(id: string) {
      if (id === "t-p26c") return p26cSnapshot;
      if (id === "t-scratch") return scratchSnapshot;
      if (id === "t-other") return otherSnapshot;
      return super.thread(id);
    }
    override async timeline(id: string, limit: number, cursor?: Parameters<FakeDataSource["timeline"]>[2]) {
      if (id === "t-p26c") {
        if (cursor) return [];
        return p26cItems.map((item, idx) => ({
          threadId: id,
          item,
          seq: idx + 1,
          position: { firstEpoch: 1, firstSeq: idx + 1, epoch: 1, seq: idx + 1 },
        }));
      }
      if (id === "t-scratch") {
        if (cursor) return [];
        return scratchItems.map((item, idx) => ({
          threadId: id,
          item,
          seq: idx + 1,
          position: { firstEpoch: 1, firstSeq: idx + 1, epoch: 1, seq: idx + 1 },
        }));
      }
      if (id === "t-other") {
        if (cursor) return [];
        return [{
          threadId: id,
          item: { kind: "assistant" as const, id: "a-other", streaming: false, md: "另一个线程内容" },
          seq: 1,
          position: { firstEpoch: 1, firstSeq: 1, epoch: 1, seq: 1 },
        }];
      }
      return super.timeline(id, limit, cursor);
    }
    override async listFiles(id: string, signal?: AbortSignal, path?: string) {
      if (id === "t-p26c" && !path) return extraFiles;
      if (id === "t-other" && !path) return otherFiles;
      return super.listFiles(id, signal, path);
    }
    override async readFile(id: string, path: string): Promise<FilePreview | undefined> {
      if (id === "t-p26c") {
        if (path === "src/app.ts") {
          return { kind: "text", format: "code", text: "export const a = 1;\nexport const targetLine = 42;\nexport const b = 3;" };
        }
        if (path === "docs/guides/readme.md") {
          return {
            kind: "text",
            format: "markdown",
            text: "# Guide\n\n![sub-pic](./pic.png)\n\n![parent-chart](../chart.png)",
          };
        }
        if (path === "docs/spec.pdf") {
          const page = await localFile(PNG_A, "image/png");
          return { kind: "pdf-raster", pages: [{ image: page, width: 612, height: 792 }], truncated: false };
        }
        if (path === "docs/oversized.pdf") {
          return {
            kind: "binary",
            bytes: new Uint8Array(PDF_BYTES),
            mime: "application/pdf",
            note: "此 PDF 超过内嵌渲染上限，可保存后查看",
          };
        }
        if (path === "docs/photo.heic") return { kind: "binary" };
        if (path === "docs/huge.bin") throw new ProtocolError("too_large", "File exceeds 32 MiB");
        if (path === "docs/chart.png" || path === "docs/wide.png") return { kind: "binary" };
      }
      if (id === "t-other" && path === "src/other.ts") {
        return { kind: "text", format: "code", text: "export const otherThread = true;" };
      }
      return super.readFile(id, path);
    }
    async readProjectBlob(_id: string, path: string) {
      requestedBlobs.update((list) => [...list, path]);
      if (path === "docs/chart.png") chartFetchCount.update((n) => n + 1);
      if (path === "docs/spec.pdf" || path === "docs/oversized.pdf") {
        const bytes = new Uint8Array(PDF_BYTES);
        return { bytes, digest: await sha256Hex(bytes), truncated: false };
      }
      if (path === "docs/photo.heic") {
        return { bytes: new Uint8Array(HEIC_BYTES), digest: await sha256Hex(HEIC_BYTES), truncated: false };
      }
      if (path === "docs/huge.bin") {
        throw new ProtocolError("too_large", "File exceeds 32 MiB");
      }
      if (path === "docs/wide.png") {
        const bytes = new Uint8Array(PNG_B);
        return { bytes, digest: await sha256Hex(bytes), truncated: false };
      }
      const bytes = new Uint8Array(PNG_A);
      return { bytes, digest: await sha256Hex(bytes), truncated: false };
    }
    async readAttachment(_id: string, _item: string, attId: string) {
      if (attId === "att-tool-1") return { bytes: new Uint8Array(PNG_B), name: "shot.png", mime: "image/png" };
      return { bytes: new Uint8Array(PNG_A), name: "att.png", mime: "image/png" };
    }
  }
  return new MediaPreviewSource();
}

const nativeExport = host.params.nativeExport === "1";

mount(() => (
  <View class="h-full w-full">
    <Desktop
      fixture={!nativeExport}
      source={makeMediaTestSource()}
      projectSource={new FakeProjectSource()}
      {...(!nativeExport && { attachmentExporter: exporter })}
    />
    <View
      role="button"
      testID="media-probe-tick"
      class="absolute bottom-0 right-0 h-2 w-2 opacity-0"
      onPress={() => {
        emitExtraEvent?.({
          type: "thread",
          seq: 2,
          summary: {
            id: "t-p26c",
            title: "P2.6-C 跨设备媒体预览",
            location: {
              machineId: "mac-mini",
              runtime: "Claude Code",
              project: "demo-media",
              path: PROJECT_ROOT,
              model: "claude-sonnet-4-5",
              branch: "main",
              mode: "需审批",
            },
            updatedAt: Date.now() + 20_000,
            badge: null,
            messageCount: 5,
            waiting: [],
            subtasks: [],
          },
        });
      }}
    >
      <Text>tick</Text>
    </View>
    <Text testID="media-probe-saved" class="absolute bottom-0 left-2 text-[1px] opacity-0">{`saved:${savedFiles().join(",")}`}</Text>
    <Text testID="media-probe-blobs" class="hidden">{requestedBlobs().join(",")}</Text>
    <Text testID="media-probe-chart-count" class="absolute bottom-0 left-0 text-[1px] opacity-0">{`chart-fetches:${chartFetchCount()}`}</Text>
  </View>
));
