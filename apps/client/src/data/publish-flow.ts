// The "发布网站" confirmation flow of one Artifact version, without UI: when publishing is allowed, what a failure offers next, and
// that a changed manifest sends the person back to a fresh preview and confirmation. Nothing here talks to the network: the
// controller calls only `targets()` and `preview()` (local: the vault, the Artifact's own bytes and the Bosun relay's check) until the
// person presses 发布, and only then `publish()` with the digest of the preview they saw. No nsh imports, so a root `bun test` covers it
// (tests/client-artifact-publish).
import {
  PublishFailure, publishFailureMessages, type ArtifactPublishPort, type PublishFailureCode, type PublishPreview,
  type PublishProgress,
} from "./artifact-publish";
import type { ArtifactItem, ThreadId } from "./types";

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

/** The Artifact version a preview was made for: a preview of another version (or other bytes) is never published. */
export function versionKey(artifact: Pick<ArtifactItem, "artifact" | "version" | "sha256" | "artifactKind" | "entry">): string {
  return [artifact.artifact, artifact.version, artifact.sha256 ?? "", artifact.artifactKind, artifact.entry ?? ""].join(":");
}

export type PublishFlow =
  | { step: "idle" }
  /** `targets()` then `preview()` in flight. */
  | { step: "checking" }
  /** No publisher is configured on this Mac. */
  | { step: "setup" }
  /** The preview is on screen; nothing has left the Mac. */
  | { step: "confirm"; preview: PublishPreview; key: string }
  | { step: "publishing"; preview: PublishPreview; key: string; progress: PublishProgress | null }
  | { step: "published"; preview: PublishPreview; key: string; url: string }
  /** A failure; `preview` is absent when it happened before there was one (in `targets()` or `preview()`). */
  | { step: "failed"; preview?: PublishPreview; key?: string; code: PublishFailureCode; message: string; next: PublishNext };

export type PublishEvent =
  | { type: "start" }
  | { type: "no_targets" }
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
    case "no_targets":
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

/** The fixed wording of a failure: the port's own message for a known code, never an exception's text (it could hold a signed URL). */
export function failureOf(error: unknown): { code: PublishFailureCode; message: string } {
  if (error instanceof PublishFailure) return { code: error.code, message: publishFailureMessages[error.code] };
  return { code: "unavailable", message: publishFailureMessages.unavailable };
}

/** A publish result's message, checked against the code: a message that is not the port's wording for its code is replaced by it. */
function resultMessage(code: PublishFailureCode, message: string): string {
  return message === publishFailureMessages[code] ? message : publishFailureMessages[code];
}

export function phaseLabel(progress: PublishProgress | null): string {
  if (!progress || progress.phase === "creating") return "正在创建站点…";
  if (progress.phase === "uploading") return `正在上传 ${progress.uploaded}/${progress.total}`;
  return "正在确认发布…";
}

/** "1.2 MB": the dialog's sizes, in the same units as the Artifact header. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} MB`;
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
  port: ArtifactPublishPort; thread: ThreadId;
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

  /** The first press of 发布网站, 重新预览, or after setting up the key: local calls only (`targets()` and `preview()`). */
  async function start(artifact: ArtifactItem): Promise<void> {
    if (!canStart(flow)) return;
    const mine = ++run;
    send({ type: "start" });
    try {
      const targets = await options.port.targets();
      if (mine !== run) return;
      if (targets.length === 0) { send({ type: "no_targets" }); return; }
      const preview = await options.port.preview(options.thread, artifact);
      if (mine !== run) return;
      send({ type: "previewed", preview, key: versionKey(artifact) });
    } catch (error) {
      if (mine === run) send({ type: "failed", ...failureOf(error) });
    }
  }

  /** 发布 (or 重试): the one call that leaves the Mac, with the digest of the preview the person confirmed. */
  async function confirm(artifact: ArtifactItem): Promise<void> {
    const key = versionKey(artifact);
    if (!canPublish(flow, key) || (flow.step !== "confirm" && flow.step !== "failed") || !flow.preview) return;
    const digest = flow.preview.digest;
    send({ type: "confirm", key });
    const mine = ++run;
    try {
      const result = await options.port.publish(options.thread, artifact, digest, progress => {
        if (mine === run) send({ type: "progress", progress });
      });
      if (mine !== run) return;
      if (result.ok) send({ type: "published", url: result.url });
      else send({ type: "failed", code: result.code, message: resultMessage(result.code, result.message) });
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

const registry = new WeakMap<ArtifactPublishPort, Map<string, PublishController>>();

/** The controller of `thread`'s Artifact `artifact` on `port`, made on first use and kept for the port's lifetime. */
export function publishFlows(port: ArtifactPublishPort, thread: ThreadId, artifact: string): PublishController {
  let byArtifact = registry.get(port);
  if (!byArtifact) { byArtifact = new Map(); registry.set(port, byArtifact); }
  const id = `${thread}\u0000${artifact}`;
  let controller = byArtifact.get(id);
  if (!controller) { controller = createPublishController({ port, thread }); byArtifact.set(id, controller); }
  return controller;
}

/** Whether 发布网站 is offered for this Artifact at all: a port exists, the Artifact is an active page or site, the thread is writable. */
export function publishOffered(input: { port: boolean; readOnly: boolean; artifact: Pick<ArtifactItem, "state" | "artifactKind"> | undefined }): boolean {
  const artifact = input.artifact;
  return input.port && !input.readOnly && !!artifact && artifact.state === "active" &&
    (artifact.artifactKind === "html" || artifact.artifactKind === "site");
}

/** The settings page's check before `saveCredential`: the format only (here.now checks the key when publishing). */
export function credentialFormatOk(value: string): boolean {
  return /^[A-Za-z0-9_-]{16,256}$/.test(value.trim());
}
