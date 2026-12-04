import { mount } from "nsh";
import { FakeProjectSource } from "../testing/fixtures/projects";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "../testing/fixtures/fake";
import { createStore } from "../src/store";

// The live daemon has no continuation command yet (#306): the source offers none.
const source = new FakeDataSource({ connectDelayMs: 0 });
Object.defineProperty(source, "continueImportedThread", { value: undefined });
const store = createStore(source);
void store.load();
mount(() => <AppShell store={store} projectSource={new FakeProjectSource()} />);
