import { host, mount } from "nsh";
import { Desktop } from "./Desktop";
import { FakeDataSource } from "./testing/fixtures/fake";
import { FakeProjectSource } from "./testing/fixtures/projects";

// Only the test harness opts into native calls with mocked host modules.
mount(() => <Desktop fixture={host.params.mockDesktopHost !== "1"}
  source={new FakeDataSource()} projectSource={new FakeProjectSource()} />);
