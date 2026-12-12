import { cleanup, host, keymap, mount, signal, Storage, Text, View } from "nsh";
import type { UsageSourceReport } from "@bosun/protocol";
import type { CommandActions } from "../src/commands/types";
import { memoryChatSettings } from "../src/data/chatSettings";
import type { Machine } from "../src/data/types";
import { createStore } from "../src/store";
import { rectsOf } from "../src/ui/measure";
import { SettingsPage } from "../src/ui/settings/SettingsPage";
import { FakeDataSource } from "./fixtures/fake";

const unavailable = async () => { throw new Error("Unexpected operation"); };
mount(() => {
  let measurement = 0;
  cleanup(keymap.bind("alt+m", () => {
    void rectsOf("desk:modal").then(frames => Storage.setItem("source-geometry", JSON.stringify({ ...frames, measurement: ++measurement })));
  }));
  const reports: UsageSourceReport[] = [
    { id: "existing", host: "example.test", runtime: "all", values: host.params.money ? { balance: 42.8, used: 17.2, limit: 20 } : { balance: 42.8, tokens: 72500 }, at: Date.now() - 120_000 },
  ];
  const source = new FakeDataSource();
  source.machines = async (): Promise<Machine[]> => [{
    id: "mac-mini", name: "Mac mini", os: "macOS", online: !host.params.offline, lastSeen: "刚刚",
    machineSettings: { daemonVersion: "1", registeredProjects: 1, labelRevision: 1, usageSources: [...reports],
      ...(host.params.legacy ? {} : { usageSourceActions: true }) },
    runtimes: [
      { id: "claude", login: "logged_in", accountCount: 1, version: "1", limits: [] },
      { id: "codex", login: "logged_out", accountCount: 0, version: "1", limits: [] },
    ],
  }];
  const event = signal("");
  const commandActions: CommandActions = {
    createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable, answer: unavailable,
    provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
    async addUsageSource(machine, body) {
      const { key, ...publicData } = body;
      event.set(JSON.stringify({ machine, bearer: key === "Bearer sample", ...publicData }));
    },
    async removeUsageSource(machine, id) {
      event.set(`remove:${machine}:${id}`);
      reports.splice(0);
    },
    async refreshUsageSource(machine, id) { event.set(`refresh:${machine}:${id}`); },
  };
  Object.assign(source, { commandActions });
  const settings = memoryChatSettings();
  const chart = signal("");
  const store = createStore(source, undefined, undefined, {...settings, async writeAccount(value) {
    await settings.writeAccount(value);
    chart.set((await settings.readAccount()).usageChartStyle ?? "");
  }, async writeDevice(value) {
    await settings.writeDevice(value);
    chart.set((await settings.readDevice()).usageChartStyle);
  }});
  void store.load();
  cleanup(() => store.dispose());
  const closed = signal(false);
  return <View class="flex-1 bg-background">
    <If when={!closed()} else={<Text>{store.view()}</Text>}>
      <SettingsPage store={store} initialPage="usage-sources" close={() => closed.set(true)} />
    </If>
    <View class="absolute bottom-0 left-0">
      <Text testID="event">{event()}</Text>
      <Text testID="saved">{chart()}</Text>
    </View>
  </View>;
});
