import { cleanup, mount, signal, Text } from "nsh";
import { localStore } from "bosun/local-store";
import { ClientIdentity } from "../../apps/client/src/identity";
import { LiveSession } from "../../apps/client/src/data/live-session";
import { createStore, type Store } from "../../apps/client/src/store";
import type { ComposerFixture } from "./composer-fixture";

const bridge = {
  applyProjection: localStore.applyProjection,
  listThreads: localStore.listThreads,
  threadState: localStore.threadState,
  timeline: localStore.timeline,
  timelineAfter: localStore.timelineAfter,
  timelineAround: localStore.timelineAround,
  search: localStore.search,
  searchThread: localStore.searchThread,
  getSetting: localStore.getSetting,
  setSetting: localStore.setSetting,
} as const;

function NativeLiveStore() {
  const url = process.env.BOSUN_LOCAL_STORE_TEST_URL;
  if (!process.env.BOSUN_LOCAL_STORE_TEST_DIR || !url || !/^ws:\/\/127\.0\.0\.1:\d+\/[a-z0-9-]+$/.test(url)) {
    throw new Error("Native live-store smoke requires its isolated loopback fixture");
  }
  const state = signal("starting");
  const socket = new WebSocket(url);
  let live: LiveSession | undefined;
  let composer: Store | undefined;
  cleanup(() => {
    composer?.dispose();
    live?.stop();
    socket.close();
  });
  const operations = {
    ...bridge,
    async openComposer(input: ComposerFixture) {
      if (live || !/^ws:\/\/127\.0\.0\.1:\d+\/ws$/.test(input.url)) throw new Error("Expected a disposable signed relay");
      const keys = new Map([["device-signing-key", input.signingKey], ["device-encryption-key", input.encryptionKey]]);
      const identity = await ClientIdentity.load({
        localStore, devJoin: { enabled: true, account: input.account },
        secureStore: {
          async get(key) { return keys.get(key) ?? null; },
          async set() { throw new Error("Expected pre-seeded fixture keys"); },
        },
      });
      const store = new Proxy(localStore, {
        get(target, property) {
          if (property === "setSetting" && input.failSendOutcomeWrites) {
            return async (account: string | null, key: string, value: unknown) => {
              if (account === input.account &&
                  ((key === `composer.draft.v1:${input.thread}` && value === null) ||
                   (key.startsWith("composer.draft.receipt.v1:") &&
                    (value === null || (value as { outcome?: string }).outcome === "accepted")))) {
                throw new Error("Fixture refused a post-send write");
              }
              await target.setSetting(account, key, value);
            };
          }
          return Reflect.get(target, property);
        },
      });
      live = new LiveSession({ identity, store, url: input.url, allowInsecureLoopback: true });
      composer = createStore(live.source);
      live.start();
      await composer.select(input.thread);
    },
    async composerState() {
      if (!composer) throw new Error("Expected an open composer");
      return {
        draft: composer.draft(),
        recoveries: composer.unresolvedDrafts().length,
        synced: composer.preferences.state().value.account.syncDrafts,
        ready: composer.settled() && composer.connection() === "connected",
        messages: composer.items().flatMap(item => item.kind === "user" ? [item.md] : []),
      };
    },
    async typeDraft(text: string) { composer!.draft.set(text); },
    async sendDraft(newer?: string) {
      const sent = composer!.submit(composer!.draft().trim());
      if (newer !== undefined) composer!.draft.set(newer);
      await sent;
    },
  };
  socket.onopen = () => {
    // Startup succeeds only if the real SQLCipher store opened.
    void localStore.listThreads().then(
      () => socket.send(JSON.stringify({ type: "ready" })),
      error => {
        socket.send(JSON.stringify({ type: "startup_error", error: String(error) }));
        state.set("failed");
      },
    );
  };
  socket.onmessage = ({ data }) => {
    const request = JSON.parse(String(data)) as { type: string; id: number; method: string; args: unknown[] };
    if (request.type === "close") {
      socket.close();
      state.set("closed");
      return;
    }
    const method = request.method as keyof typeof operations;
    if (!Object.hasOwn(operations, method)) throw new Error("Unexpected native store operation");
    // Each operation's arguments are serialized by the typed test caller.
    const call = operations[method] as (...args: unknown[]) => Promise<unknown>;
    void call(...request.args).then(
      value => socket.send(JSON.stringify({ id: request.id, value })),
      error => socket.send(JSON.stringify({ id: request.id, error: String(error) })),
    );
  };
  return <Text testID={state() === "starting" ? "running" : "finished"}>{state()}</Text>;
}

mount(NativeLiveStore);
