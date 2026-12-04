import { localStore } from "bosun/local-store";
import { cleanup, mount, signal, Text, View } from "nsh";
import { Desktop } from "./Desktop";
import { LiveSession } from "./src/data/live-session";
import { rasterizePdf } from "./src/data/native-pdf-preview";
import { loadNativeIdentity, loadNativeIdentityForDevJoin } from "./src/identity/native";

const recoverySetting = "relay-chain-recovery-required";

function LiveApp() {
  const session = signal<LiveSession | null>(null);
  const proof = signal("");
  const error = signal(false);
  const { BOSUN_CLIENT_RELAY_URL: url, BOSUN_CLIENT_RELAY_TOKEN: token, BOSUN_CLIENT_ACCOUNT: account,
    BOSUN_DEV_JOIN: devJoin, BOSUN_SHARED_TOKEN_RELAY: sharedToken } = process.env;
  let closed = false;
  let unsubscribe: (() => void) | undefined;

  cleanup(() => {
    closed = true;
    unsubscribe?.();
    session()?.stop();
  });

  void (async () => {
    let failureCode = "missing_live_configuration";
    try {
      if (!url || (sharedToken === "1" && !token)) throw new Error(failureCode);
      failureCode = "native_identity_unavailable";
      const identity = devJoin === "1" && account
        ? await loadNativeIdentityForDevJoin(account)
        : await loadNativeIdentity();
      const required = await localStore.getSetting(identity.account, recoverySetting) === true;
      if (closed) return;
      failureCode = "live_session_start_failed";
      if (devJoin === "1" && account) proof.set(JSON.stringify(identity.devJoinRequest()));
      const live = new LiveSession({
        identity, store: localStore, rasterizePdf, url, ...(sharedToken === "1" && token ? { token } : {}), allowInsecureLoopback: devJoin === "1",
        recovery: { required,
          remember: () => localStore.setSetting(identity.account, recoverySetting, true),
          complete: () => localStore.setSetting(identity.account, recoverySetting, false),
        },
      });
      unsubscribe = live.source.subscribe(event => {
        if (event.type !== "connection") return;
        if (event.state === "connected") proof.set("");
      });
      session.set(live);
      live.start();
    } catch {
      if (!closed) {
        console.error(`Bosun live startup: ${failureCode}`);
        error.set(true);
      }
    }
  })();

  return (
    <View class="flex-1 bg-background">
      <If when={session()} else={
        <Text testID={error() ? "live-source-unavailable" : "live-source-loading"} class="p-6 text-sm text-description">
          {error() ? "无法读取实时连接配置或设备身份" : "正在读取设备身份…"}
        </Text>
      }>
        {(live) => (
          <>
            <If when={proof()}>
              <View class="gap-2 border-b border-hairline p-4" selectable>
                <Text class="text-sm text-title">请在可信客户端批准此设备</Text>
                <Text class="font-mono text-xs text-description">{proof()}</Text>
              </View>
            </If>
            <Desktop source={live().source} />
          </>
        )}
      </If>
    </View>
  );
}

mount(LiveApp);
