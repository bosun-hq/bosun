// The demo source with the 并行排查回调失败 thread: two native subagents, one waiting on an approval of its own.
import { mount } from "nsh";
import { FakeProjectSource } from "../testing/fixtures/projects";
import { Desktop } from "../Desktop";
import { FakeDataSource } from "../testing/fixtures/fake";

mount(() => <Desktop source={new FakeDataSource({ subagents: true, subtaskRunMs: 300 })} projectSource={new FakeProjectSource()} />);
