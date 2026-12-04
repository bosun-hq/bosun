// Full Desktop & Mobile live app harness using the REAL native `bosun/artifact-host` and REAL <WebView incognito>,
// for real-window macOS E2E smoke tests and light/dark screenshot capture (`ArtifactsScreenshots.test.tsx`).
import { host, mount } from "nsh";
import { Desktop } from "../Desktop";
import { nativeArtifactHost } from "../src/net/native-artifact-host";
import { createStore } from "../src/store";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { ArtifactFixtureSource } from "./fixtures/artifacts";
import { FakeProjectSource } from "./fixtures/projects";

const params = host.params;
const mode = String(params.mode ?? "desktop");
const autoReply = params.autoreply === "1";

mount(() => {
  const source = new ArtifactFixtureSource({
    host: nativeArtifactHost,
    autoReplyHtml: autoReply,
  });

  if (mode === "mobile") {
    const store = createStore(source, undefined, undefined, undefined, async () => true);
    void store.load();
    return <MobileShell store={store} projectSource={new FakeProjectSource()} />;
  }

  return <Desktop source={source} projectSource={new FakeProjectSource()} fixture />;
});
