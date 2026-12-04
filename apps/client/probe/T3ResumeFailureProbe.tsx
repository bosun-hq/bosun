import { mount } from "nsh";
import { FakeProjectSource } from "../testing/fixtures/projects";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "../testing/fixtures/fake";
import { createStore } from "../src/store";

const source = new FakeDataSource({ connectDelayMs: 0 });
const continueThread = source.continueImportedThread.bind(source);
let nativeAttempts = 0;
source.continueImportedThread = async (id, method) => {
  if (method === "context") return continueThread(id, method);
  if (++nativeAttempts === 1) throw new Error("Native outcome is unknown");
  return { ok: false, reason: "failed" };
};
const store = createStore(source);
void store.load();
mount(() => <AppShell store={store} projectSource={new FakeProjectSource()} />);
