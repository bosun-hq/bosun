import { cleanup, host, mount, View } from "nsh";
import { ProtocolError } from "@bosun/protocol";
import { CommandNotSubmittedError } from "../src/commands/client";
import type { DraftRecoveryCopy } from "../src/data/composer-draft-journal";
import type { ThreadSnapshot } from "../src/data/types";
import { createStore } from "../src/store";
import { Composer } from "../src/ui/Composer";
import { ThreadView } from "../src/ui/ThreadView";
import { MobileComposer } from "../src/ui/mobile/MobileComposer";
import { createMobileNav } from "../src/ui/mobile/nav";
import { FakeDataSource } from "./fixtures/fake";

mount(() => {
  const thread = "t-pay";
  const intent = host.params.intent;
  let copies: DraftRecoveryCopy[] = [{ receipt: "res_fixture", text: "  Recover this exact text\n",
    ...(host.params.chips && { chips: [
      { kind: "attachment", label: "fixture.pdf", replayable: true },
      { kind: "reference", label: "fixture.ts L1–2", replayable: false },
    ] as const }),
    ...(intent === "retired"
      ? { retiredSender: true as const }
      : intent && { retryUntil: Date.now() + (intent === "expired" ? -100 : 60_000) }) }];
  class Source extends FakeDataSource {
    override async thread(id: string): Promise<ThreadSnapshot> {
      const snap = await super.thread(id);
      if (host.params.revoked) return { ...snap, summary: { ...snap.summary, writerRevoked: true, historyUnavailable: true } };
      return snap;
    }
  }
  const store = createStore(Object.assign(new Source({ connectDelayMs: 0 }), {
    composerDraftStorage: {
      async read() { return "New editable draft"; },
      async write() {},
      async recoveryCopies(id: string) {
        return id === thread ? copies : [];
      },
      async dismiss() { copies = []; },
    },
    async retryComposerSend() {
      if (intent === "refused") {
        copies = copies.map(({ receipt, text }) => ({ receipt, text, refusal: "busy" }));
        throw new CommandNotSubmittedError("Fixture refusal", undefined, "busy");
      }
      if (intent === "relay-revoked") {
        throw new ProtocolError("revoked", "dev_relay_fixture: Recover this exact text");
      }
      if (intent === "sender-revoked") {
        throw new ProtocolError("sender_revoked", "dev_sender_fixture: Recover this exact text");
      }
      copies = [];
    },
  }));
  cleanup(store.dispose);
  void store.select(thread);
  if (host.params.revoked) return <ThreadView store={store} />;
  if (host.params.mobile) {
    const env = { store, nav: createMobileNav(), now: Date.now, bottomInset: () => 0 };
    return <View class="flex-1 justify-end bg-background"><MobileComposer env={env} thread={thread} /></View>;
  }
  return <View class="flex-1 justify-end bg-background pb-5"><Composer store={store} compact /></View>;
});
