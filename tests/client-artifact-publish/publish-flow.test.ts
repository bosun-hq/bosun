// The 发布网站 confirmation flow without UI (apps/client/src/data/publish-flow.ts): nothing is published before 发布, 发布 sends the
// digest of the preview that was shown, a changed manifest needs a fresh preview and confirmation, and each failure offers its own
// next step. apps/client is ignored by `bun test` (bunfig.toml), so this file lives here. All data is synthetic; no network.
import { describe, expect, test } from "bun:test";
import { sha256 } from "@bosun/crypto";
import { b64u } from "@bosun/protocol";
import {
  createArtifactPublishPort, PublishFailure, publishFailureMessages, type ArtifactPublishPort, type PublishFailureCode,
  type PublishPreview, type PublishProgress, type PublishResult,
} from "../../apps/client/src/data/artifact-publish";
import { hereNowPublisher } from "../../apps/client/src/data/here-now";
import {
  canPublish, createPublishController, credentialFormatOk, failureOf, formatBytes, nextAfter, phaseLabel, pressAction,
  publishFlows, publishOffered, stale, step, totals, versionKey, type PublishFlow,
} from "../../apps/client/src/data/publish-flow";
import type { ArtifactItem } from "../../apps/client/src/data/types";

const html = new TextEncoder().encode("<!doctype html><title>synthetic</title>");
const artifact = (version = 1, bytes = html): ArtifactItem => ({
  kind: "artifact", id: `item-${version}`, artifact: "art_synthetic", version, state: "active", title: "Synthetic page",
  artifactKind: "html", entry: "index.html", bytes: bytes.length, sha256: b64u(sha256(bytes)), replies: false, updatedAt: 0,
});
const preview = (digest = "digest-1"): PublishPreview => ({
  id: "here.now", destination: "here.now · 个人站点", access: "public_link", digest,
  files: [{ path: "index.html", size: 1200, contentType: "text/html; charset=utf-8" }, { path: "app.js", size: 300, contentType: "text/javascript; charset=utf-8" }],
});

/** A fake port that records every call; `publish` resolves only when the test says so. */
function fakePort(options: { targets?: number; previews?: PublishPreview[]; previewError?: unknown } = {}) {
  const calls: string[] = [];
  const digests: string[] = [];
  const previews = [...(options.previews ?? [preview()])];
  let settle: ((result: PublishResult) => void) | undefined;
  let report: ((progress: PublishProgress) => void) | undefined;
  const port: ArtifactPublishPort = {
    async targets() { calls.push("targets"); return Array.from({ length: options.targets ?? 1 }, () => ({ id: "here.now", destination: "here.now · 个人站点", access: "public_link" as const })); },
    async preview() {
      calls.push("preview");
      if (options.previewError) throw options.previewError;
      return previews.length > 1 ? previews.shift()! : previews[0]!;
    },
    publish(_thread, _artifact, digest, progress) {
      calls.push("publish");
      digests.push(digest);
      report = progress;
      return new Promise(resolve => { settle = resolve; });
    },
    async clearUnknownCreate() { calls.push("clear"); },
    async saveCredential() { calls.push("save"); },
    async deleteCredential() { calls.push("delete"); },
  };
  return { port, calls, digests, settle: (result: PublishResult) => settle!(result), progress: (value: PublishProgress) => report!(value) };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const fail = (code: PublishFailureCode): PublishResult => ({ ok: false, code, message: publishFailureMessages[code] });

describe("what each failure offers", () => {
  test("every code has one next step, as the brief lists them", () => {
    expect(nextAfter("interrupted")).toBe("retry");
    expect(nextAfter("finalize_retry")).toBe("retry");
    expect(nextAfter("manifest_changed")).toBe("repreview");
    expect(nextAfter("no_credentials")).toBe("settings");
    expect(nextAfter("credentials_rejected")).toBe("settings");
    expect(nextAfter("create_unknown")).toBe("check_site");
    expect(nextAfter("busy")).toBe("wait");
    expect(nextAfter("too_large")).toBe("none");
    expect(nextAfter("unsupported_file")).toBe("none");
    expect(nextAfter("local_storage")).toBe("retry");
    expect(nextAfter("unavailable")).toBe("repreview");
  });

  test("a failure before there is a preview never offers a same-digest retry", () => {
    const failed = step({ step: "checking" }, { type: "failed", code: "local_storage", message: publishFailureMessages.local_storage });
    expect(failed).toMatchObject({ step: "failed", next: "repreview" });
    expect(canPublish(failed, versionKey(artifact()))).toBe(false);
  });
});

describe("the reducer", () => {
  const key = versionKey(artifact());
  const confirm: PublishFlow = { step: "confirm", preview: preview(), key };

  test("publishing is only reachable from a confirmation of the version on screen", () => {
    for (const flow of [{ step: "idle" }, { step: "checking" }, { step: "setup" }] as PublishFlow[]) {
      expect(canPublish(flow, key)).toBe(false);
      expect(step(flow, { type: "confirm", key })).toBe(flow);
    }
    expect(canPublish(confirm, key)).toBe(true);
    expect(step(confirm, { type: "confirm", key })).toMatchObject({ step: "publishing", key, progress: null });
  });

  test("a preview of another version is stale and must be previewed again", () => {
    const newer = versionKey(artifact(2));
    expect(stale(confirm, newer)).toBe(true);
    expect(canPublish(confirm, newer)).toBe(false);
    expect(step(confirm, { type: "confirm", key: newer })).toBe(confirm);
    expect(pressAction(confirm, newer)).toBe("start");
    expect(step(confirm, { type: "start" })).toEqual({ step: "checking" });
  });

  test("a running publish is not reset or restarted", () => {
    const running = step(confirm, { type: "confirm", key });
    expect(step(running, { type: "reset" })).toBe(running);
    expect(step(running, { type: "start" })).toBe(running);
    expect(pressAction(running, key)).toBe("show");
  });

  test("progress phases read as creating, uploading n/total, confirming", () => {
    expect(phaseLabel(null)).toBe("正在创建站点…");
    expect(phaseLabel({ phase: "uploading", uploaded: 2, total: 5 })).toBe("正在上传 2/5");
    expect(phaseLabel({ phase: "finalizing", uploaded: 5, total: 5 })).toBe("正在确认发布…");
  });

  test("the file list has a count and a total size", () => {
    expect(totals(preview())).toEqual({ files: 2, bytes: 1500 });
    expect(formatBytes(1500)).toBe("1.5 KB");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3 MB");
  });

  test("pressing 发布网站 again shows a result or a failure that must be read, and starts over otherwise", () => {
    expect(pressAction({ step: "idle" }, key)).toBe("start");
    expect(pressAction({ step: "setup" }, key)).toBe("start");
    expect(pressAction({ step: "published", preview: preview(), key, url: "https://synthetic.here.now/" }, key)).toBe("show");
    const failed = (code: PublishFailureCode): PublishFlow => ({ step: "failed", preview: preview(), key, code, message: "", next: nextAfter(code) });
    expect(pressAction(failed("interrupted"), key)).toBe("show");
    expect(pressAction(failed("create_unknown"), key)).toBe("show");
    expect(pressAction(failed("manifest_changed"), key)).toBe("start");
    expect(pressAction(failed("no_credentials"), key)).toBe("start");
  });
});

describe("the controller", () => {
  test("without a configured publisher it asks for setup and never previews or publishes", async () => {
    const fake = fakePort({ targets: 0 });
    const controller = createPublishController({ port: fake.port, thread: "t-synthetic" });
    await controller.start(artifact());
    expect(controller.flow()).toEqual({ step: "setup" });
    expect(fake.calls).toEqual(["targets"]);
  });

  test("nothing is published before 发布; 发布 sends the digest of the preview shown", async () => {
    const fake = fakePort({ previews: [preview("digest-shown")] });
    const controller = createPublishController({ port: fake.port, thread: "t-synthetic" });
    await controller.start(artifact());
    expect(controller.flow()).toMatchObject({ step: "confirm", preview: { digest: "digest-shown" } });
    expect(fake.calls).toEqual(["targets", "preview"]);

    const done = controller.confirm(artifact());
    expect(fake.digests).toEqual(["digest-shown"]);
    fake.progress({ phase: "uploading", uploaded: 1, total: 2 });
    expect(controller.flow()).toMatchObject({ step: "publishing", progress: { uploaded: 1, total: 2 } });
    // A second press while it runs does nothing.
    await controller.confirm(artifact());
    expect(fake.calls.filter(call => call === "publish")).toHaveLength(1);
    fake.settle({ ok: true, url: "https://synthetic.here.now/" });
    await done;
    expect(controller.flow()).toMatchObject({ step: "published", url: "https://synthetic.here.now/" });
  });

  test("an interrupted upload retries with the same digest", async () => {
    const fake = fakePort({ previews: [preview("digest-a")] });
    const controller = createPublishController({ port: fake.port, thread: "t-synthetic" });
    await controller.start(artifact());
    const first = controller.confirm(artifact());
    fake.settle(fail("interrupted"));
    await first;
    expect(controller.flow()).toMatchObject({ step: "failed", code: "interrupted", next: "retry" });
    const second = controller.confirm(artifact());
    fake.settle(fail("finalize_retry"));
    await second;
    const third = controller.confirm(artifact());
    fake.settle({ ok: true, url: "https://synthetic.here.now/" });
    await third;
    expect(fake.digests).toEqual(["digest-a", "digest-a", "digest-a"]);
    expect(fake.calls.filter(call => call === "preview")).toHaveLength(1);
  });

  test("a changed manifest needs a fresh preview and a new confirmation before it publishes again", async () => {
    const fake = fakePort({ previews: [preview("digest-old"), preview("digest-new")] });
    const controller = createPublishController({ port: fake.port, thread: "t-synthetic" });
    await controller.start(artifact());
    const first = controller.confirm(artifact());
    fake.settle(fail("manifest_changed"));
    await first;
    expect(controller.flow()).toMatchObject({ step: "failed", next: "repreview" });
    await controller.confirm(artifact());
    expect(fake.calls.filter(call => call === "publish")).toHaveLength(1);

    await controller.start(artifact());
    expect(controller.flow()).toMatchObject({ step: "confirm", preview: { digest: "digest-new" } });
    expect(fake.calls.filter(call => call === "publish")).toHaveLength(1);
    const second = controller.confirm(artifact());
    fake.settle({ ok: true, url: "https://synthetic.here.now/" });
    await second;
    expect(fake.digests).toEqual(["digest-old", "digest-new"]);
  });

  test("a new Artifact version after the preview is never published with the old digest", async () => {
    const fake = fakePort();
    const controller = createPublishController({ port: fake.port, thread: "t-synthetic" });
    await controller.start(artifact(1));
    await controller.confirm(artifact(2));
    expect(fake.calls).not.toContain("publish");
    expect(stale(controller.flow(), versionKey(artifact(2)))).toBe(true);
  });

  test("an unknown create result offers no retry", async () => {
    const fake = fakePort();
    const controller = createPublishController({ port: fake.port, thread: "t-synthetic" });
    await controller.start(artifact());
    const first = controller.confirm(artifact());
    fake.settle(fail("create_unknown"));
    await first;
    expect(controller.flow()).toMatchObject({ step: "failed", next: "check_site", message: publishFailureMessages.create_unknown });
    await controller.confirm(artifact());
    expect(fake.calls.filter(call => call === "publish")).toHaveLength(1);
  });

  test("busy and missing keys point at waiting and the settings", async () => {
    for (const [code, next] of [["busy", "wait"], ["no_credentials", "settings"], ["credentials_rejected", "settings"]] as const) {
      const fake = fakePort();
      const controller = createPublishController({ port: fake.port, thread: "t-synthetic" });
      await controller.start(artifact());
      const run = controller.confirm(artifact());
      fake.settle(fail(code));
      await run;
      expect(controller.flow()).toMatchObject({ step: "failed", code, next });
      expect(canPublish(controller.flow(), versionKey(artifact()))).toBe(false);
    }
  });

  test("only the port's fixed wording is shown, never an error's own text", async () => {
    const leaky = "PUT https://bucket.r2.cloudflarestorage.com/x?X-Amz-Signature=synthetic failed";
    const fake = fakePort({ previewError: new Error(leaky) });
    const controller = createPublishController({ port: fake.port, thread: "t-synthetic" });
    await controller.start(artifact());
    expect(controller.flow()).toMatchObject({ step: "failed", code: "unavailable", message: publishFailureMessages.unavailable });

    const other = fakePort();
    const second = createPublishController({ port: other.port, thread: "t-synthetic" });
    await second.start(artifact());
    const run = second.confirm(artifact());
    other.settle({ ok: false, code: "interrupted", message: leaky });
    await run;
    expect(second.flow()).toMatchObject({ message: publishFailureMessages.interrupted });
    expect(failureOf(new PublishFailure("busy")).message).toBe(publishFailureMessages.busy);
  });

  test("the flow outlives the dialog: one controller per port, thread and Artifact", () => {
    const { port } = fakePort();
    expect(publishFlows(port, "t-1", "art_a")).toBe(publishFlows(port, "t-1", "art_a"));
    expect(publishFlows(port, "t-1", "art_a")).not.toBe(publishFlows(port, "t-1", "art_b"));
    expect(publishFlows(port, "t-1", "art_a")).not.toBe(publishFlows(fakePort().port, "t-1", "art_a"));
  });

  test("subscribers see every step", async () => {
    const fake = fakePort();
    const controller = createPublishController({ port: fake.port, thread: "t-synthetic" });
    const seen: string[] = [];
    const stop = controller.subscribe(flow => seen.push(flow.step));
    await controller.start(artifact());
    stop();
    await controller.start(artifact());
    expect(seen).toEqual(["checking", "confirm"]);
  });
});

describe("when 发布网站 is offered", () => {
  test("only with a port, a writable thread and an active page or site", () => {
    const base = { port: true, readOnly: false, artifact: { state: "active" as const, artifactKind: "html" as const } };
    expect(publishOffered(base)).toBe(true);
    expect(publishOffered({ ...base, artifact: { state: "active", artifactKind: "site" } })).toBe(true);
    expect(publishOffered({ ...base, port: false })).toBe(false);
    expect(publishOffered({ ...base, readOnly: true })).toBe(false);
    expect(publishOffered({ ...base, artifact: { state: "deleted", artifactKind: "html" } })).toBe(false);
    expect(publishOffered({ ...base, artifact: { state: "active", artifactKind: "markdown" } })).toBe(false);
    expect(publishOffered({ ...base, artifact: undefined })).toBe(false);
  });
});

describe("with the real port and here.now publisher (synthetic key, no network)", () => {
  function realPort() {
    const stored = new Map<string, string>();
    const vault = {
      async get(slot: string) { return stored.get(slot) ?? null; },
      async set(slot: string, value: string) { stored.set(slot, value); },
      async delete(slot: string) { stored.delete(slot); },
    };
    const requests: string[] = [];
    const publisher = hereNowPublisher({
      vault, scope: "synthetic-scope", testOrigin: "http://127.0.0.1:9",
      request: async url => { requests.push(url); throw new Error("no network in this test"); },
    });
    const port = createArtifactPublishPort({
      vault, scope: "synthetic-scope", publisher, load: async () => html, check: async () => {},
    });
    return { port, requests, stored };
  }

  test("the settings check and the port agree on the key format", async () => {
    const { port } = realPort();
    for (const value of ["short", "has space in it 1234", "x".repeat(257), "synthetic_key-0123456789", "  synthetic_key-0123456789  "]) {
      const ok = credentialFormatOk(value);
      if (ok) await port.saveCredential(value);
      else await expect(port.saveCredential(value)).rejects.toMatchObject({ code: "invalid_credential_format" });
    }
  });

  test("targets() and preview() make no request; the first request follows 发布", async () => {
    const { port, requests } = realPort();
    const controller = createPublishController({ port, thread: "t-synthetic" });
    await controller.start(artifact());
    expect(controller.flow()).toEqual({ step: "setup" });
    await port.saveCredential("synthetic_key-0123456789");
    await controller.start(artifact());
    expect(controller.flow()).toMatchObject({ step: "confirm", preview: { destination: "here.now · 个人站点", access: "public_link" } });
    expect(requests).toEqual([]);
    await controller.confirm(artifact());
    expect(requests.length).toBeGreaterThan(0);
    const { digest } = await port.preview("t-synthetic", artifact());
    const before = requests.length;
    expect(await port.publish("t-synthetic", artifact(), digest)).toMatchObject({ code: "create_unknown" });
    expect(requests).toHaveLength(before);
    await controller.clearUnknownCreate(artifact());
    expect(controller.flow().step).toBe("confirm");
    expect(requests).toHaveLength(before);
    await controller.confirm(artifact());
    expect(requests).toHaveLength(before + 1);
    // The request failed before anything is known to exist: the create result is unknown, and no retry is offered.
    expect(controller.flow()).toMatchObject({ step: "failed", code: "create_unknown", next: "check_site" });
  });

  test("deleting the key brings the flow back to setup", async () => {
    const { port } = realPort();
    await port.saveCredential("synthetic_key-0123456789");
    await port.deleteCredential();
    expect(await port.targets()).toEqual([]);
  });
});
