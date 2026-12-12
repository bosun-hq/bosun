// Deterministic UI harness with scripted turns, independent of the host database.
import { host, mount } from "nsh";
import { Desktop } from "./Desktop";
import { FakeDataSource } from "./testing/fixtures/fake";
import { statusInventory } from "./testing/fixtures/fakeStatus";
import { FakePreviews } from "./testing/fixtures/prPanelPreviews";
import { FakeProjectSource } from "./testing/fixtures/projects";
import { wirePlan } from "./testing/wirePlan";

// The split-composer scenario includes authenticated runtimes on both writers.
// Other scenarios use the original demo's account snapshots without inventory.
class DemoSource extends FakeDataSource {
  override async machines() {
    const machines = await super.machines();
    if (host.params.inventory !== "1") return machines;
    return machines.map(m => ({ ...m, runtimes: statusInventory }));
  }
}

// The only entry that runs on invented data; no production entry imports it.
mount(() => <Desktop fixture source={new DemoSource({ githubPreviews: new FakePreviews(),
  ...(host.params.slowStream === "1" && { tokensPerSecond: 6 }),
  ...(host.params.wirePlan === "1" && { timelineFixture: wirePlan }),
})} projectSource={new FakeProjectSource()} />);
