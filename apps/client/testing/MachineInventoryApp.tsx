import { mount } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import type { Machine } from "../src/data/types";
import { createStore } from "../src/store";
import { MachinesView } from "../src/ui/ThreadView";

class MachineInventorySource extends FakeDataSource {
  override async machines(): Promise<Machine[]> {
    return [
      { id: "mini", name: "Fixture Mini", online: true, lastSeen: "", runtimes: [
        { id: "codex", version: "0.134.0", login: "logged_in", accountCount: 1, healthy: true,
          limits: [{ window: "five_hour", remaining: 0.75, resetAt: null, observedAt: Date.now(), limited: false }] },
        { id: "dsh", version: null, login: "unknown", accountCount: null, limits: [],
          privacy: { sessionLogUpload: false, telemetry: false } },
      ] },
      { id: "peer", name: "Fixture Peer", online: false, presenceUnknown: true, lastSeen: "", runtimes: null },
      { id: "older", name: "Fixture Older", online: false, lastSeen: "", runtimes: [
        { id: "dsh", version: "0.2.2", login: "logged_out", accountCount: 0, limits: [] },
      ] },
    ];
  }
}

mount(() => {
  const store = createStore(new MachineInventorySource());
  store.view.set("machines");
  void store.load();
  return <MachinesView store={store} />;
});
