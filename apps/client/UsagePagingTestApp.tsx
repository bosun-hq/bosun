// Places the grouped attempts across raw timeline pages for the windowed usage test.
import { mount } from "nsh";
import { FakeProjectSource } from "./testing/fixtures/projects";
import { Desktop } from "./Desktop";
import { FakeDataSource } from "./testing/fixtures/fake";
import type { TimelineItem } from "./src/data/types";

const source = new FakeDataSource({
  timelineFixture: (thread, items) => {
    if (thread !== "t-lim-multi") return items;
    const history: TimelineItem[] = Array.from({ length: 240 }, (_, index) => ({
      kind: "user", id: `paged-${index}`, md: `Usage history ${index}`, meta: "",
    }));
    return [...history.slice(0, 42), ...items.slice(0, 7), ...history.slice(42, 115), ...items.slice(7), ...history.slice(115)];
  },
});

mount(() => <Desktop source={source} projectSource={new FakeProjectSource()} />);
