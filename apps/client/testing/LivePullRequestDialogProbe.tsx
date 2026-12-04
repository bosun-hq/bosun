import { mount } from "nsh";
import { FakeProjectSource } from "./fixtures/projects";
import { Desktop } from "../Desktop";
import { FakeDataSource } from "./fixtures/fake";
import { FakePreviews } from "./fixtures/prPanelPreviews";

class TrackedPullRequests extends FakeDataSource {
  readonly canMergeLivePullRequests = true;

  override async thread(id: string) {
    const thread = await super.thread(id);
    if (thread.details) thread.details = {
      ...thread.details,
      pullRequests: thread.details.pullRequests.map(pr => ({
        ...pr, files: [], snapshot: { source: "record", syncFailed: false },
      })),
    };
    return thread;
  }
}

mount(() => <Desktop source={new TrackedPullRequests({ connectDelayMs: 0, githubPreviews: new FakePreviews({ delayMsFor: { diff: 1_500 } }) })} projectSource={new FakeProjectSource()} />);
