import { localStore } from "bosun/local-store";
import { secureStore } from "bosun/native";
import { mount, platform, signal, Text } from "nsh";
import { nshSink } from "../src/notify/sink";

async function probe() {
  if (platform.os !== "linux") throw new Error("GTK host required");
  const backend = await secureStore.backend();
  const slot = "pending-enrollment-acc_abcdefghijklmnopqrstuvwxyz";
  if (await secureStore.get(slot) !== null) throw new Error("Expected a disposable credential store");
  await secureStore.set(slot, "synthetic native smoke fixture");
  try {
    if (await secureStore.get(slot) !== "synthetic native smoke fixture") {
      throw new Error("Credential round trip failed");
    }
  } finally {
    await secureStore.delete(slot);
  }

  const setting = "linux-native-smoke";
  await localStore.setSetting(null, setting, "fixture");
  try {
    if (await localStore.getSetting(null, setting) !== "fixture") {
      throw new Error("SQLCipher round trip failed");
    }
  } finally {
    await localStore.setSetting(null, setting, null);
  }

  if (backend === "secret-service") {
    const sink = nshSink();
    if (await sink.permission() !== "granted") throw new Error("Notification service unavailable");
    const notification = { id: "linux-native-smoke", title: "Bosun smoke test", body: "Synthetic notification" };
    if (!await sink.show(notification)) throw new Error("Native notification failed");
    await sink.close(notification.id);
  }
  return backend;
}

mount(() => {
  const result = signal({ id: "linux-native-running", text: "Running native probes" });
  void probe().then(
    backend => result.set({ id: "linux-native-complete", text: backend }),
    error => {
      console.error(String(error));
      result.set({ id: "linux-native-failed", text: String(error) });
    },
  );
  return <Text testID={result().id}>{result().text}</Text>;
});
