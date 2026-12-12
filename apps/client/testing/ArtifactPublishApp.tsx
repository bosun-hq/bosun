// Headless NSH test harness for 发布网站 (`ArtifactPublish.test.tsx`): the Artifact fixtures with a fake `artifactPublisher` whose
// calls are counted on screen, and whose publish waits for a probe press, so a test can close the dialog mid-publish and reopen it.
// Synthetic data only; nothing here talks to here.now.
//   ?publisher=none   no publish port (the button must not exist)
//   ?publisher=unset  a port without a configured key (targets() is empty)
//   ?fail=<code>      the first publish fails with this code, later ones succeed
//   ?mode=settings    设置 › 发布网站 instead of the Artifact panel
import { cleanup, host, mount, signal, Text, View, type WebViewProps } from "nsh";
import {
  PublishFailure, publishFailureMessages, type ArtifactPublishPort, type PublishFailureCode, type PublishProgress, type PublishResult,
} from "../src/data/artifact-publish";
import type { ArtifactHostModule } from "../src/data/artifacts";
import { createStore } from "../src/store";
import { ArtifactPanel } from "../src/ui/ArtifactPanel";
import { PublishPage } from "../src/ui/settings/PublishPage";
import { TimelineRow } from "../src/ui/Timeline";
import { ArtifactFixtureSource } from "./fixtures/artifacts";

const params = host.params;
const publisherMode = String(params.publisher ?? "set");
const failCode = params.fail ? (String(params.fail) as PublishFailureCode) : undefined;
const mode = String(params.mode ?? "panel");

class PublishFixtureSource extends ArtifactFixtureSource {
  artifactPublisher?: ArtifactPublishPort;
}

mount(() => {
  const stats = signal({ targets: 0, previews: 0, publishes: 0, saves: 0, deletes: 0, digest: "" });
  const cleared = signal(false);
  const configured = signal(publisherMode !== "unset");
  const manifest = signal(1);
  let failNext = failCode;
  let finish: ((result: PublishResult) => void) | undefined;
  let report: ((progress: PublishProgress) => void) | undefined;
  const bump = (key: "targets" | "previews" | "publishes" | "saves" | "deletes") => stats.update(s => ({ ...s, [key]: s[key] + 1 }));

  const port: ArtifactPublishPort = {
    async targets() {
      bump("targets");
      return configured() ? [{ id: "here.now", destination: "here.now · 个人站点", access: "public_link" }] : [];
    },
    async preview(_thread, artifact) {
      bump("previews");
      if (!configured()) throw new PublishFailure("no_credentials");
      return {
        id: "here.now", destination: "here.now · 个人站点", access: "public_link", digest: `digest-${artifact.artifact}-${manifest()}`,
        files: [
          { path: "index.html", size: 2_048, contentType: "text/html; charset=utf-8" },
          ...Array.from({ length: 24 }, (_, i) => ({ path: `assets/chunk-${String(i).padStart(2, "0")}.js`, size: 1_000 + i, contentType: "text/javascript; charset=utf-8" })),
        ],
      };
    },
    publish(_thread, _artifact, digest, progress) {
      bump("publishes");
      stats.update(s => ({ ...s, digest }));
      if (digest !== `digest-art_dashboard-${manifest()}` && digest !== `digest-art_site-${manifest()}`) {
        return Promise.resolve({ ok: false, code: "manifest_changed", message: publishFailureMessages.manifest_changed });
      }
      if (failNext) {
        const code = failNext;
        failNext = undefined;
        return Promise.resolve({ ok: false, code, message: publishFailureMessages[code] });
      }
      report = progress;
      progress?.({ phase: "creating", uploaded: 0, total: 25 });
      return new Promise(resolve => { finish = resolve; });
    },
    async clearUnknownCreate() { cleared.set(true); },
    async saveCredential(value) {
      bump("saves");
      if (!/^[A-Za-z0-9_-]{16,256}$/.test(value.trim())) throw new PublishFailure("invalid_credential_format");
      configured.set(true);
    },
    async deleteCredential() { bump("deletes"); configured.set(false); },
  };

  const stubHost: ArtifactHostModule = {
    available: () => true,
    writeCache: (_acc, art, ver) => `/tmp/fake-${art}-v${ver}.html`,
    clearCache: () => {},
    deleteCacheEntry: () => {},
    start: (opts) => ({ id: 1, origin: "http://127.0.0.1:49999", shellUrl: `http://127.0.0.1:49999/shell/s#${opts.artifactId}`, hostToken: "h", channelToken: "c" }),
    updateTheme: () => {},
    stop: () => {},
  };
  const source = new PublishFixtureSource({ host: stubHost });
  if (publisherMode !== "none") source.artifactPublisher = port;
  const store = createStore(source, undefined, undefined, undefined, async () => true);
  void store.load();

  const StubWeb = (_props: WebViewProps) => <View testID="artifact-webview" class="flex-1 bg-fill-weak" />;
  const activeArtifact = () => {
    const tab = store.split.active();
    return store.split.layout().open && tab?.kind === "artifact" ? tab : null;
  };

  // Publisher events can arrive while a modal owns the entire window.
  const progress = () => report?.({ phase: "uploading", uploaded: 3, total: 25 });
  const complete = () => finish?.({ ok: true, url: "https://synthetic-site.here.now/" });
  const changeManifest = () => manifest.update(n => n + 1);
  cleanup(host.on("progress", progress));
  cleanup(host.on("finish", complete));
  cleanup(host.on("change-manifest", changeManifest));

  const Stats = () => (
    <Text testID="publish-stats">
      {`targets=${stats().targets} previews=${stats().previews} publishes=${stats().publishes} saves=${stats().saves} deletes=${stats().deletes} digest=${stats().digest}${cleared() ? " cleared=true" : ""}`}
    </Text>
  );

  if (mode === "settings") {
    return (
      <View class="flex-1 bg-background p-6">
        <Stats />
        <PublishPage store={store} />
      </View>
    );
  }

  return (
    <View testID="publish-harness" class="flex-1 bg-background p-3">
      <Stats />
      <Text testID="requested-settings">{`settings=${store.requestedSettingsSection() ?? ""}`}</Text>
      <View class="flex-row gap-2">
        <View role="button" testID="probe-progress" onPress={progress}><Text>Progress</Text></View>
        <View role="button" testID="probe-finish" onPress={complete}><Text>Finish</Text></View>
        <View role="button" testID="probe-change-manifest" onPress={changeManifest}><Text>Change manifest</Text></View>
        <View role="button" testID="probe-close-panel" onPress={() => store.split.close()}><Text>Close panel</Text></View>
      </View>
      <View class="min-h-0 flex-1 flex-row gap-3">
        <View class="min-w-0 flex-1 gap-2">
          <Each of={store.displayItems().filter((i) => i.kind === "artifact")} key={(i) => i.id}>
            {(item) => <TimelineRow item={item} store={store} />}
          </Each>
        </View>
        <View testID="harness-panel" class="w-[520px] border border-hairline bg-surface">
          <If when={activeArtifact()}>
            {(tab) => (
              <Each of={[`${tab().threadId}:${tab().artifactId}`]} key={(k) => k}>
                {() => <ArtifactPanel store={store} threadId={tab().threadId} artifactId={tab().artifactId} web={StubWeb} />}
              </Each>
            )}
          </If>
        </View>
      </View>
    </View>
  );
});
