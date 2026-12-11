// The demo threads on a source without `fetchFile`, as the live source is: no operation pulls a file kept on a machine.
import { mount } from "nsh";
import { Desktop } from "../Desktop";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

const source = new FakeDataSource();
Object.defineProperty(source, "fetchFile", { value: undefined });
mount(() => <Desktop fixture source={source} projectSource={new FakeProjectSource()} />);
