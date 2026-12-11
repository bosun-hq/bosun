import { cleanup, host, mount, signal, Text, View } from "nsh";
import { AppShell } from "../src/AppShell";
import { memoryChatSettings } from "../src/data/chatSettings";
import { createStore } from "../src/store";
import { FakeDataSource } from "../testing/fixtures/fake";
import { FakeProjectSource } from "../testing/fixtures/projects";

const repository = memoryChatSettings();
const projects = new FakeProjectSource();
const params = host.params as Record<string, string | undefined>;
let available = false;

function Session() {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const machines = source.machines.bind(source);
  source.machines = async () => (await machines()).map(machine => machine.id === "mac-mini"
    ? { ...machine, worktreeWorkspace: true as const, ...(params.noattach !== "1" && { workspaceAttach: true as const }) } : machine);
  const resume = source.continueImportedThread.bind(source);
  source.continueImportedThread = (id, method) => available
    ? resume(id, method) : Promise.resolve({ ok: false, reason: "session-unavailable" });
  const store = createStore(source, undefined, undefined, repository);
  cleanup(() => store.dispose());
  void store.load().then(() => store.select("t-imp-retry"));
  return <AppShell store={store} projectSource={projects} />;
}

mount(() => {
  const generation = signal(1);
  return (
    <View class="flex-1">
      <View role="button" testID="reload-fixture" onPress={() => generation.update(value => value + 1)}><Text>Reload fixture</Text></View>
      <View role="button" testID="restore-session" onPress={() => { available = true; }}><Text>Restore session</Text></View>
      <Each of={[generation()]} key={value => value}>{() => <Session />}</Each>
    </View>
  );
});
