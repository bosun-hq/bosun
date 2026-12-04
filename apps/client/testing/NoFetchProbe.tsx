// Test app for NoRemoteFetch.test.tsx: message content pointing at the loopback listener of
// testing/loopback.mjs, rendered with the client's own components, beside a plain `TextView` (the
// control, which does fetch) and an attachment from verified local bytes. Two seconds after it
// rendered, it asks the listener which paths it saw and shows the answer ("seen:[...]").
import { cleanup, mount, signal, Text, View } from "nsh";
import { TextView } from "nsh/base";
import { type LocalImage, verifyAttachment } from "../src/data/attachments";
import type { ImageRef } from "../src/data/types";
import { ImageFill } from "../src/ui/media/Images";
import { SafeMarkdown } from "../src/ui/SafeMarkdown";
import { FakeDataSource } from "./fixtures/fake";
import { createStore } from "../src/store";
import { connectSplit, SplitPane } from "../src/ui/SplitPane";

// A 1×1 PNG and its SHA-256.
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

function ServerPreviewProbe(props: { imageUrl: string }) {
  const address = "localhost:5173";
  class PreviewSource extends FakeDataSource {
    override async thread(id: string) {
      const snapshot = await super.thread(id);
      const details = snapshot.details;
      if (details) {
        snapshot.details = { ...details, servers: details.servers.map((server) =>
          server.address === address ? { ...server, preview: `![server preview](${props.imageUrl})` } : server,
        ) };
      }
      return snapshot;
    }
  }
  const source = new PreviewSource();
  const main = createStore(source);
  const right = createStore(source, undefined, main);
  cleanup(() => { main.dispose(); right.dispose(); });
  connectSplit(main, right);
  void main.select("t-pay").then(() => main.split.open({ kind: "preview", threadId: "t-pay", address }));
  return (
    <View class="h-40">
      <SplitPane main={main} right={right} />
    </View>
  );
}

function Probe() {
  const port = () => "47913";
  const local = signal<LocalImage | null>(null);
  const seen = signal<string | null>(null);
  setTimeout(() => {
    fetch(`http://127.0.0.1:${port()}/__seen`)
      .then((r) => r.text())
      .then((t) => seen.set(`seen:${t}`), () => seen.set("seen:unreachable"));
  }, 2_000);
  void crypto.subtle.digest("SHA-256", PNG).then(async (d) => {
    const hex = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
    local.set(await verifyAttachment(PNG, hex, "image/png"));
  });
  const at = (path: string) => `http://127.0.0.1:${port()}/${path}`;
  const image = (id: string, extra: Partial<ImageRef>): ImageRef => ({ id, name: `${id}.png`, width: 1, height: 1, bytes: 1, ...extra });
  return (
    <If when={port()}>
      <View class="flex-1 gap-2 p-4">
        <If when={seen()}>{(t) => <Text testID="seen">{t()}</Text>}</If>
        <TextView testID="control" markdown={`![control](${at("control.png")})`} />
        <SafeMarkdown
          testID="message"
          markdown={[
            `![md](${at("md.png")})`,
            `<img src="${at("html.png")}">`,
            `<svg><image href="${at("svg.png")}"/></svg>`,
            `[a link](${at("link.png")}) <${at("autolink.png")}>`,
            `![ref][r]\n\n[r]: ${at("ref.png")}`,
          ].join("\n\n")}
        />
        <ServerPreviewProbe imageUrl={at("server-preview.png")} />
        <View style={{ width: 40, height: 40 }}>
          {/* A message-supplied handle that was never verified: not loaded. */}
          <ImageFill testID="forged" height={40} image={() => image("forged", { local: { url: at("forged.png"), sha256: "00", bytes: 1 } })} />
        </View>
        <If when={local()}>
          {(l) => (
            <View style={{ width: 40, height: 40 }}>
              <ImageFill testID="verified" height={40} image={() => image("verified", { local: l() })} />
            </View>
          )}
        </If>
      </View>
    </If>
  );
}

mount(Probe);
