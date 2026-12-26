/**
 * 发布网站: an HTML artifact or a site goes to the person's here.now account. The flow is the one of the earlier app
 * (`apps/client/src/data/publish-flow.ts`). Nothing leaves this computer before the person confirmed the list of files.
 */
import { ProtocolError } from "@bosun/protocol";
import type { ArtifactItem, ThreadId } from "../types.ts";

export interface PublishFile { path: string; size: number; contentType: string }
export interface PublishPreview {
  id: string;
  destination: string;
  access: "public_link";
  files: PublishFile[];
  /** Files of the site that stay on this computer. */
  skipped: string[];
  /** Binds the account, the artifact's version, the key and the files. */
  digest: string;
}
export interface PublishProgress { phase: "creating" | "uploading" | "finalizing"; uploaded: number; total: number }

export const publishFailureMessages = {
  no_credentials: "请在本机发布设置中配置 here.now API 密钥。",
  invalid_credential_format: "密钥格式不对：应为 16–256 位字母、数字、- 或 _。",
  credentials_rejected: "请检查 here.now API 密钥和站点权限，然后重试。",
  interrupted: "上传中断。请检查网络，再重试续传。",
  finalize_retry: "站点确认未完成。请重试确认当前版本。",
  manifest_changed: "产物或发布配置已变化，请重新预览并确认。",
  unsupported_file: "请选择 HTML 或包含可发布入口页的静态站点。",
  too_large: "站点超出体积或文件数限制，请缩小后重新生成产物。",
  unavailable: "暂时无法发布，请检查产物是否可打开并稍后重试。",
  busy: "发布操作正在进行，请等待完成。",
  create_unknown: "创建结果未知。请先到 here.now 控制台检查是否已创建站点。",
  local_storage: "请解锁本机安全凭据存储，再重试。",
} as const;
export type PublishFailureCode = keyof typeof publishFailureMessages;

/** Fails with a `ProtocolError` whose code is a `PublishFailureCode`. */
export interface WebsitePublishPort {
  /** Whether this computer has a key for here.now. */
  configured(): Promise<boolean>;
  saveCredential(value: string): Promise<void>;
  deleteCredential(): Promise<void>;
  preview(thread: ThreadId, artifact: ArtifactItem): Promise<PublishPreview>;
  /** Answers the address of the site. */
  publish(thread: ThreadId, artifact: ArtifactItem, digest: string, progress?: (value: PublishProgress) => void): Promise<string>;
  /** The person saw that here.now made no site after `create_unknown`. */
  clearUnknownCreate(digest: string): Promise<void>;
}

const PROGRESS_MS = 400;

/** The desktop app does the work and keeps the key. */
export class DesktopWebsitePublisher implements WebsitePublishPort {
  constructor(private readonly dispatch: (action: Record<string, unknown>) => Promise<Record<string, unknown>>) {}

  private step(step: string, more: Record<string, unknown> = {}) {
    return this.dispatch({ kind: "websitePublish", step, ...more });
  }

  async configured(): Promise<boolean> { return (await this.step("status")).configured === true; }
  async saveCredential(value: string): Promise<void> { await this.step("saveKey", { key: value }); }
  async deleteCredential(): Promise<void> { await this.step("deleteKey"); }
  async clearUnknownCreate(digest: string): Promise<void> { await this.step("clearUnknown", { digest }); }

  async preview(threadId: ThreadId, { id, version }: ArtifactItem): Promise<PublishPreview> {
    return (await this.step("preview", { threadId, artifactId: id, version })).preview as PublishPreview;
  }

  async publish(threadId: ThreadId, { id, version }: ArtifactItem, digest: string, progress?: (value: PublishProgress) => void): Promise<string> {
    // The app answers once, at the end.
    const timer = setInterval(() => {
      void this.step("progress").then(({ progress: now }) => { if (now) progress?.(now as PublishProgress); }, () => {});
    }, PROGRESS_MS);
    try {
      return String((await this.step("publish", { threadId, artifactId: id, version, digest })).url);
    } finally {
      clearInterval(timer);
    }
  }
}

/** What a failure offers: `retry` publishes the same digest again; `repreview` goes back to a fresh preview and confirmation;
 * `settings` points at the local here.now key; `check_site` says to look on here.now first (no one-press retry); `wait` is another
 * publish in progress; `none` has nothing to offer but closing. */
export type PublishNext = "retry" | "repreview" | "settings" | "check_site" | "wait" | "none";

export function nextAfter(code: PublishFailureCode): PublishNext {
  switch (code) {
    case "interrupted":
    case "finalize_retry":
    case "local_storage":
      return "retry";
    case "manifest_changed":
    case "unavailable":
      return "repreview";
    case "no_credentials":
    case "invalid_credential_format":
    case "credentials_rejected":
      return "settings";
    case "create_unknown":
      return "check_site";
    case "busy":
      return "wait";
    case "unsupported_file":
    case "too_large":
      return "none";
  }
}

/** The version that a preview was made for. A preview of another one is never published. */
export function versionKey(artifact: Pick<ArtifactItem, "id" | "version">): string {
  return `${artifact.id}:${artifact.version}`;
}

export type PublishFlow =
  | { step: "idle" }
  /** Looking for the key and putting the files together. */
  | { step: "checking" }
  /** No publisher is configured on this computer. */
  | { step: "setup" }
  /** The preview is on screen; nothing has left this computer. */
  | { step: "confirm"; preview: PublishPreview; key: string }
  | { step: "publishing"; preview: PublishPreview; key: string; progress: PublishProgress | null }
  | { step: "published"; preview: PublishPreview; key: string; url: string }
  /** A failure; `preview` is absent when it happened before there was one. */
  | { step: "failed"; preview?: PublishPreview; key?: string; code: PublishFailureCode; message: string; next: PublishNext };

export type PublishEvent =
  | { type: "start" }
  | { type: "no_key" }
  | { type: "previewed"; preview: PublishPreview; key: string }
  | { type: "confirm"; key: string }
  | { type: "progress"; progress: PublishProgress }
  | { type: "published"; url: string }
  | { type: "failed"; code: PublishFailureCode; message: string }
  | { type: "reset" };

/** Whether 发布 (or 重试 with the same digest) may call `publish()` now, for the Artifact version currently shown as `key`. */
export function canPublish(flow: PublishFlow, key: string): boolean {
  if (flow.step === "confirm") return flow.key === key;
  if (flow.step === "failed") return flow.next === "retry" && !!flow.preview && flow.key === key;
  return false;
}

/** Whether a new preview may be asked for (the first press, 重新预览, or after setting up the key). */
export function canStart(flow: PublishFlow): boolean {
  return flow.step !== "checking" && flow.step !== "publishing";
}

/** What a press of 发布网站 does: `show` the dialog where a flow already is (in progress, a result, a failure that must be read or
 * retried with the same digest), or `start` a fresh local preview first. */
export function pressAction(flow: PublishFlow, key: string): "start" | "show" {
  switch (flow.step) {
    case "checking":
    case "publishing":
      return "show";
    case "confirm":
    case "published":
      return flow.key === key ? "show" : "start";
    case "failed":
      if (flow.next === "check_site") return "show";
      return flow.next === "retry" && flow.key === key ? "show" : "start";
    case "idle":
    case "setup":
      return "start";
  }
}

/** The preview on screen was made for another version than the one now shown: it must be previewed and confirmed again. */
export function stale(flow: PublishFlow, key: string): boolean {
  return (flow.step === "confirm" || (flow.step === "failed" && !!flow.preview)) && flow.key !== key;
}

export function step(flow: PublishFlow, event: PublishEvent): PublishFlow {
  switch (event.type) {
    case "start":
      return canStart(flow) ? { step: "checking" } : flow;
    case "no_key":
      return flow.step === "checking" ? { step: "setup" } : flow;
    case "previewed":
      return flow.step === "checking" ? { step: "confirm", preview: event.preview, key: event.key } : flow;
    case "confirm":
      if (!canPublish(flow, event.key) || (flow.step !== "confirm" && flow.step !== "failed") || !flow.preview || !flow.key) return flow;
      return { step: "publishing", preview: flow.preview, key: flow.key, progress: null };
    case "progress":
      return flow.step === "publishing" ? { ...flow, progress: event.progress } : flow;
    case "published":
      return flow.step === "publishing" ? { step: "published", preview: flow.preview, key: flow.key, url: event.url } : flow;
    case "failed": {
      const next = nextAfter(event.code);
      const failure = { code: event.code, message: event.message };
      if (flow.step === "publishing") return { step: "failed", preview: flow.preview, key: flow.key, ...failure, next };
      // Before a preview there is no digest to retry: the way on is a fresh preview.
      if (flow.step === "checking") return { step: "failed", ...failure, next: next === "retry" ? "repreview" : next };
      return flow;
    }
    case "reset":
      return flow.step === "publishing" || flow.step === "checking" ? flow : { step: "idle" };
  }
}

/** The fixed words for a failure, never the text of an error. */
export function failureOf(error: unknown): { code: PublishFailureCode; message: string } {
  const code = error instanceof ProtocolError && Object.hasOwn(publishFailureMessages, error.code) ? error.code as PublishFailureCode : "unavailable";
  return { code, message: publishFailureMessages[code] };
}

export function phaseLabel(progress: PublishProgress | null): string {
  if (!progress || progress.phase === "creating") return "正在创建站点…";
  if (progress.phase === "uploading") return `正在上传 ${progress.uploaded}/${progress.total}`;
  return "正在确认发布…";
}

export function totals(preview: PublishPreview): { files: number; bytes: number } {
  return { files: preview.files.length, bytes: preview.files.reduce((sum, file) => sum + file.size, 0) };
}

export const PUBLISH_ACCESS_TEXT = "知道链接的人都能访问，无需登录";
export const PUBLISH_SIDE_EFFECT_TEXT = "发布后这些文件离开 Bosun 的加密链路；撤下或删除站点需要在 here.now 上操作。";

/**
 * One Artifact version's flow and the calls it makes. It outlives the panel and the dialog (a publish keeps going when either closes,
 * and reopening shows where it is), so it is kept per port and Artifact in `publishFlows` below.
 */
export function createPublishController(options: {
  port: WebsitePublishPort; thread: ThreadId;
}) {
  let flow: PublishFlow = { step: "idle" };
  const listeners = new Set<(flow: PublishFlow) => void>();
  const set = (next: PublishFlow) => {
    if (next === flow) return;
    flow = next;
    for (const listener of listeners) listener(flow);
  };
  const send = (event: PublishEvent) => set(step(flow, event));
  let run = 0;

  /** The first press of 发布网站, 重新预览, or after setting up the key: nothing leaves this computer. */
  async function start(artifact: ArtifactItem): Promise<void> {
    if (!canStart(flow)) return;
    const mine = ++run;
    send({ type: "start" });
    try {
      const configured = await options.port.configured();
      if (mine !== run) return;
      if (!configured) { send({ type: "no_key" }); return; }
      const preview = await options.port.preview(options.thread, artifact);
      if (mine !== run) return;
      send({ type: "previewed", preview, key: versionKey(artifact) });
    } catch (error) {
      if (mine === run) send({ type: "failed", ...failureOf(error) });
    }
  }

  /** 发布 (or 重试): the one call that leaves this computer, with the digest of the preview the person confirmed. */
  async function confirm(artifact: ArtifactItem): Promise<void> {
    const key = versionKey(artifact);
    if (!canPublish(flow, key) || (flow.step !== "confirm" && flow.step !== "failed") || !flow.preview) return;
    const digest = flow.preview.digest;
    send({ type: "confirm", key });
    const mine = ++run;
    try {
      const url = await options.port.publish(options.thread, artifact, digest, progress => {
        if (mine === run) send({ type: "progress", progress });
      });
      if (mine !== run) return;
      send({ type: "published", url });
    } catch (error) {
      if (mine === run) send({ type: "failed", ...failureOf(error) });
    }
  }

  async function clearUnknownCreate(artifact: ArtifactItem): Promise<void> {
    const previous = flow;
    if (previous.step !== "failed" || previous.code !== "create_unknown" || !previous.preview) return;
    send({ type: "start" });
    try {
      await options.port.clearUnknownCreate(previous.preview.digest);
    } catch (error) {
      set({ ...previous, message: `${publishFailureMessages.create_unknown} ${failureOf(error).message}` });
      return;
    }
    set({ step: "idle" });
    await start(artifact);
  }

  return {
    flow: () => flow,
    subscribe(listener: (flow: PublishFlow) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start,
    confirm,
    clearUnknownCreate,
    /** Closing a finished flow forgets it; a flow in progress is kept (the dialog only hides). */
    reset: () => send({ type: "reset" }),
  };
}

export type PublishController = ReturnType<typeof createPublishController>;

const registry = new WeakMap<WebsitePublishPort, Map<string, PublishController>>();

/** The controller of `thread`'s Artifact `artifact` on `port`, made on first use and kept for the port's lifetime. */
export function publishFlows(port: WebsitePublishPort, thread: ThreadId, artifact: string): PublishController {
  let byArtifact = registry.get(port);
  if (!byArtifact) { byArtifact = new Map(); registry.set(port, byArtifact); }
  const id = `${thread}\u0000${artifact}`;
  let controller = byArtifact.get(id);
  if (!controller) { controller = createPublishController({ port, thread }); byArtifact.set(id, controller); }
  return controller;
}

/** Whether an artifact can be a website at all. */
export function publishOffered({ state, artifactKind }: Pick<ArtifactItem, "state" | "artifactKind">): boolean {
  return state === "active" && (artifactKind === "html" || artifactKind === "site");
}

/** The settings page's check before `saveCredential`: the format only (here.now checks the key when publishing). */
export function credentialFormatOk(value: string): boolean {
  return /^[A-Za-z0-9_-]{16,256}$/.test(value.trim());
}
