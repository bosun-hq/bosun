// Deterministic UI harness with scripted turns, independent of the host database.
import { host, mount } from "nsh";
import { Desktop } from "./Desktop";
import { FakeDataSource } from "./testing/fixtures/fake";
import { FakePreviews } from "./testing/fixtures/prPanelPreviews";
import { FakeProjectSource } from "./testing/fixtures/projects";
import { wirePlan } from "./testing/wirePlan";

// The only entry that runs on invented data; no production entry imports it.
mount(() => <Desktop fixture source={new FakeDataSource({ githubPreviews: new FakePreviews(),
  ...(host.params.wirePlan === "1" && { timelineFixture: wirePlan }),
})} projectSource={new FakeProjectSource()} />);
