// Seed data for the Desktop-Media board: images the user sent (one, two, a grid of eight), files
// of every type, an agent's screenshot in each loading state, and a draft with attachment chips in
// every upload state. Made up; nothing here comes from a real session.
import type { SeedSummary } from "./fixtures";
import type { FileRef, ImageRef, PendingAttachment, TimelineItem } from "./types";

export const MEDIA_THREAD_ID = "t-media";

const MIN = 60_000;

// The three mock screenshots of the board: background and accent.
const warm = { tint: "#f3efe9", accent: "#d9a441" };
const blue = { tint: "#eef3f9", accent: "#2a78d6" };
const rose = { tint: "#f4eef0", accent: "#eb6834" };

export function mediaSummary(now: number): SeedSummary {
  return {
    id: MEDIA_THREAD_ID,
    title: "回调页面截图与日志",
    location: { machineId: "mac-mini", runtime: "Claude Code", project: "pay-gateway", path: "~/work/pay-gateway", model: "Opus", branch: "main", mode: "需审批" },
    updatedAt: now - 70 * MIN,
    badge: null,
    messageCount: 7,
  };
}

const img = (id: string, name: string, colors: { tint: string; accent: string }, extra: Partial<ImageRef> = {}): ImageRef => ({
  id,
  name,
  width: 1440,
  height: 900,
  bytes: 1_200_000,
  ...colors,
  ...extra,
});

/** pay-callback.log around the failing request (lines 1,198–1,210). */
export const CALLBACK_LOG: string[] = [
  "INFO  callback received order=88227",
  "INFO  signature ok key=k-2026-11",
  "INFO  responded 200 in 9ms",
  "INFO  callback received order=88229",
  "INFO  responded 200 in 11ms",
  "INFO  callback received order=88231",
  "ERROR SignatureMismatch expected=9f3a… got=c41e…",
  "INFO  responded 500 in 12ms",
  "INFO  callback received order=88232",
  "INFO  signature ok key=k-2026-11",
  "INFO  responded 200 in 8ms",
  "WARN  retry scheduled order=88231 in 60s",
  "INFO  callback received order=88235",
];

const ORDERS_CSV: string[] = [
  "order_id,amount,currency,status,created_at",
  "88227,129.00,CNY,paid,2026-11-25T10:01:12",
  "88229,58.50,CNY,paid,2026-11-25T10:01:40",
  "88231,299.00,CNY,failed,2026-11-25T10:02:03",
  "88232,12.80,CNY,paid,2026-11-25T10:02:31",
  "88235,1024.00,CNY,paid,2026-11-25T10:03:02",
];

export const MEDIA_FILES = {
  log: {
    id: "f-log",
    name: "pay-callback.log",
    bytes: 380_000,
    detail: "来自 iPhone · 已加密",
    lines: CALLBACK_LOG,
    firstLine: 1198,
  },
  pdf: { id: "f-pdf", name: "支付网关接入规范 v3.pdf", bytes: 2_100_000, detail: "18 页" },
  zip: { id: "f-zip", name: "coverage-report.zip", bytes: 14_800_000, detail: "dev-vm 生成 · 不支持预览", machine: "dev-vm" },
  mp4: { id: "f-mp4", name: "repro-screen.mp4", bytes: 9_600_000, detail: "0:42" },
  csv: { id: "f-csv", name: "orders-2026-11.csv", bytes: 96_000, detail: "1,204 行 · 预览前 200 行", lines: ORDERS_CSV, firstLine: 1 },
  bin: { id: "f-bin", name: "core.dump", bytes: 1_800_000_000, machine: "dev-vm", state: "remote" },
} satisfies Record<string, FileRef>;

export function mediaTimeline(): TimelineItem[] {
  return [
    {
      kind: "user",
      id: "media-u1",
      md: "线上偶发 500，看下截图",
      images: [img("m-img-1", "IMG_2231.png", warm, { machine: "iPhone" })],
      meta: "来自 iPhone · 已加密送达 Mac mini · 10:02",
    },
    {
      kind: "user",
      id: "media-u2",
      md: "",
      images: [img("m-img-2", "截图 1.png", blue), img("m-img-3", "截图 2.png", rose)],
      meta: "来自这台 Mac · 10:05",
    },
    {
      kind: "user",
      id: "media-u3",
      md: "",
      images: [warm, blue, rose, blue, warm, rose, blue, warm].map((c, i) => img(`m-grid-${i + 1}`, `IMG_22${40 + i}.png`, c, { machine: "iPhone" })),
      meta: "8 张图片 · 来自 iPhone · 10:07",
    },
    {
      kind: "user",
      id: "media-u4",
      md: "日志和接入规范也发你",
      files: [MEDIA_FILES.log, MEDIA_FILES.pdf],
      meta: "来自 iPhone · 已加密送达 Mac mini · 10:09",
    },
    {
      kind: "assistant",
      id: "media-a1",
      md: "改完后的回调页面截图（dev-vm 上用 Playwright 截的）：",
      streaming: false,
      images: [img("m-agent-1", "callback-after.png", blue, { machine: "dev-vm", bytes: 412_000 })],
      meta: "dev-vm · Codex · 10:41",
    },
    {
      kind: "assistant",
      id: "media-a2",
      md: "修复前后的对比图还在取：",
      streaming: false,
      images: [
        img("m-agent-2", "callback-before.png", warm, { machine: "dev-vm", state: "loading" }),
        img("m-agent-3", "callback-mobile.png", blue, { machine: "dev-vm", state: "offline" }),
        img("m-agent-4", "callback-old.png", rose, { machine: "dev-vm", state: "missing" }),
      ],
      meta: "dev-vm · Codex · 10:43",
    },
    {
      kind: "assistant",
      id: "media-a3",
      md: "测试覆盖率报告、复现录屏、当天订单和崩溃转储：",
      streaming: false,
      files: [MEDIA_FILES.zip, MEDIA_FILES.mp4, MEDIA_FILES.csv, MEDIA_FILES.bin],
      meta: "dev-vm · Codex · 10:52",
    },
  ];
}

/** The draft's chips: one per upload state of the board. */
export function mediaDraftAttachments(): PendingAttachment[] {
  return [
    { id: "pa-1", name: "截图 2026-11-25.png", bytes: 1_200_000, kind: "image", status: "encrypted", width: 1440, height: 900, ...blue },
    { id: "pa-2", name: "IMG_2231.png", bytes: 2_400_000, kind: "image", status: "uploading", progress: 0.62, width: 1170, height: 2532, ...warm },
    { id: "pa-3", name: "IMG_2232.png", bytes: 2_300_000, kind: "image", status: "failed", width: 1170, height: 2532, ...rose },
    { id: "pa-4", name: "屏幕录制.png", bytes: 18_400_000, kind: "image", status: "pending", width: 5120, height: 2880, ...blue },
    { id: "pa-5", name: "pay-callback.log", bytes: 380_000, kind: "file", status: "encrypted" },
  ];
}
