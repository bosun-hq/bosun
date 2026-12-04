// Test harness for secret lifetime formatting on desktop and mobile SecretCard (#982).
import { host, mount, Scroll, View } from "nsh";
import { projectSecret } from "../src/data/secrets";
import type { SecretItem } from "../src/data/types";
import { createStore } from "../src/store";
import { SecretCard } from "../src/ui/cards/SecretCard";
import { MobileSecretCard } from "../src/ui/mobile/cards/SecretCard";
import { FakeDataSource } from "./fixtures/fake";

const WRITER = "dev_abcdefghijklmnopqrstuvwxyz";
const CASES: { id: string; ttlSec: number; fileOnly?: boolean }[] = [
  { id: "sec-45s", ttlSec: 45 },
  { id: "sec-60s", ttlSec: 60 },
  { id: "sec-75s", ttlSec: 75, fileOnly: true },
  { id: "sec-30m", ttlSec: 1800 },
  { id: "sec-1h", ttlSec: 3600 },
  { id: "sec-90m", ttlSec: 5400 },
  { id: "sec-24h", ttlSec: 86400 },
];

const items: SecretItem[] = CASES.map(({ id, ttlSec, fileOnly }) => {
  const projected = projectSecret(
    {
      item: id,
      kind: "secret_request",
      status: "waiting",
      ts: 1_760_000_000_000,
      data: {
        target: WRITER,
        label: `Token ${id}`,
        reason: `Lifetime ${ttlSec}s`,
        ttlSec,
        expiresAt: Date.now() + 3_600_000,
        request: `req_${id}`,
        bind: `bind_${id}`,
        runtimeGen: "gen_fixture",
        consumer: fileOnly ? null : { kind: "http", host: "api.example.test" },
        login: null,
      },
    },
    { writer: WRITER, runtime: "Claude Code" },
    1_760_000_000_000,
  )!;
  return { ...projected, machine: "dev-vm" };
});

const mobile = host.params.mobile === "1";

mount(() => {
  const store = createStore(new FakeDataSource({
    connectDelayMs: 0,
    timelineFixture: (thread, existing) => thread === "t-pay" ? items : existing,
  }));
  void store.load().then(() => store.select("t-pay"));
  const secrets = () => store.displayItems().filter((item): item is SecretItem => item.kind === "secret");
  return (
    <View class="min-h-0 flex-1 bg-background">
      <Scroll testID="secret-lifetimes" class="min-h-0 flex-1" contentClass="gap-3 p-4">
        <Each of={secrets()} key={(item) => item.id}>
          {(item) => mobile
            ? <MobileSecretCard item={item} store={store} />
            : <SecretCard item={item} store={store} />}
        </Each>
      </Scroll>
    </View>
  );
});
