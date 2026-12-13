import { host, mount, signal, Text } from "nsh";
import { addEntry, buildCommand, createDevice, deviceSigner, joinRequest, openCommand } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { createIsolatedLocalModeStore } from "../src/enrollment/local-session";
import { RecordProjection } from "../src/data/record-projection";
import { createFakeClientIdentity } from "../src/identity/fake";
import { FirstMessageJournal } from "../src/commands/first-message-journal";
import { AppShell } from "../src/AppShell";
import { CommandClient } from "../src/commands/client";
import { SignedCommandDataSource } from "../src/commands/data-source";
import { resultCommandId } from "../src/commands/result";
import type { Machine } from "../src/data/types";
import type { Project } from "../src/data/projects";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";

// Real signing, local deletion checks and command receipts. Only the transport, rendered history
// and metadata sink are fixtures. No account, model, socket or system credential store is touched.
type IdentityFixture = Awaited<ReturnType<typeof createFakeClientIdentity>>;
mount(() => {
  const fixture = signal<IdentityFixture | null>(null);
  void createFakeClientIdentity().then(fixture.set);
  return <If when={fixture()}>{ready => <Todo fixture={ready()} />}</If>;
});
function Todo(props: { fixture: IdentityFixture }) {
  const trace = signal("");
  const step = (label: string) => trace.update(value => value + "|" + label);
  const { client: identity, machine: mini, list, stores, inviter } = props.fixture;
  const local = createIsolatedLocalModeStore(stores.localStore, "todo-fixture:");
  const projection = new RecordProjection(local);
  const scenario = host.params.scenario;
  let titleAttempts = 0;
  const client = new CommandClient(identity, {
    send(envelope) {
      const { body } = openCommand(envelope, { list, me: mini });
      step(String(body.op) + ":" + String(body.runtime) + ":" + String(body.project));
      if (scenario === "transport") throw new ProtocolError("list_behind", "simulated post-sign failure");
      const reply = buildCommand({
        list, from: mini, to: identity.deviceId, id: resultCommandId(envelope),
        body: { op: "command_result", replyTo: envelope.id, thread: body.thread, outcome: "accepted", disposition: "applied", at: 1 },
      });
      void Promise.resolve().then(() => client.receiveResult(reply));
      return true;
    },
  }, undefined, new FirstMessageJournal(local, identity), undefined, thread => projection.isDeleted(thread));
  const miniMachine: Machine = { id: mini.device, name: "Mini", online: true, lastSeen: "", scratchThreads: true,
    worktreeWorkspace: true, runtimes: [{ id: "codex", version: "0.172.0", login: "logged_in", accountCount: 1, limits: [],
      models: [{ id: "gpt-6.2-sol", label: "gpt-6.2-sol", default: true, efforts: ["medium", "high"], defaultEffort: "medium", fast: true }] }] };
  const project: Project = { id: "prj_berth", name: "berth", machineId: mini.device, runtimes: ["Codex"],
    remote: null, branch: null, lastUsedAt: 1 };
  const fake = new FakeDataSource({ connectDelayMs: 0 });
  const read = fake.thread.bind(fake);
  const services = Object.assign(fake, {
    projectSource: { projects: async () => [project] },
    machines: async () => [miniMachine], connection: () => "connected" as const,
    async thread(id: string) {
      const state = await read("t-pay");
      return { ...state, summary: { ...state.summary, id, location: { ...state.summary.location, machineId: mini.device } } };
    },
    async setThreadTitle(id: string, title: string) {
      if (scenario === "metadata-sync") {
        titleAttempts++;
        if (titleAttempts === 1) throw new ProtocolError("list_behind", "pending identity write");
        if (titleAttempts === 2) identity.recordContext(id); // The new thread has no key grant yet.
      }
      step(title);
    },
    async setThreadWorkStatus(_id: string, status: string | null) {
      if (scenario === "metadata-failure") throw new Error("fixture-only metadata exception");
      step(String(status));
    },
  });
  const source = new SignedCommandDataSource(services, {
    async record() { return undefined; }, async reference() { return undefined; }, async activeRun() { return undefined; },
  }, client);
  const store = createStore(source);
  if (scenario === "busy" || scenario === "paused") {
    // Stay connected while the real identity is committing another verified device-list entry.
    const save = store.createTodoThread;
    store.createTodoThread = async input => {
      if (scenario === "paused") identity.pause();
      else {
        const write = stores.localStore.setSetting;
        stores.localStore.setSetting = async (...args) => {
          await new Promise(resolve => setTimeout(resolve, 20));
          return write(...args);
        };
        const entry = addEntry(list, deviceSigner(inviter), joinRequest(createDevice("client"), identity.account), 4);
        list.append(entry);
        void identity.applyDeviceEntry(entry);
      }
      return save(input);
    };
  }
  void store.load().then(() => store.view.set("new"));
  store.sidebarOpen.set(false);
  return <><AppShell store={store} /><Text testID="fixture-trace">{trace()}</Text></>;
}
