import { mount } from "nsh";
import { FakeProjectSource } from "../testing/fixtures/projects";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "../testing/fixtures/fake";
import { createStore } from "../src/store";

const source = new FakeDataSource({ connectDelayMs: 60_000 });
source.setConnection("offline");
const store = createStore(source);
void store.load();
mount(() => <AppShell store={store} projectSource={new FakeProjectSource()} />);
