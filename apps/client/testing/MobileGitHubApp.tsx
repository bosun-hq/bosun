// The iPhone shell with the fake GitHub preview source (testing/fixtures/githubPreviews.ts), for the PR and issue page's tests. Params:
// `mode=ready|loading|offline|offline-cold|error`, `code=<failure>`, `checks=ok|failing`, `pageSize=<n>`, `comments=<n>`, `failOnce=<section>,…`,
// `state=open|merged|closed`, `previews=0` (a source that cannot read GitHub previews). A readout lists what the page asked the source for.
import { host, mount, View } from "nsh";
import type { GitHubSection } from "@bosun/protocol";
import { createStore } from "../src/store";
import { openMessageLink } from "../src/ui/links";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeGitHubPreviews, type FakeGitHubOptions } from "./fixtures/githubPreviews";
import { FakeProjectSource } from "./fixtures/projects";
import { TouchProbe } from "./touchProbe";

const params = host.params;
const options: FakeGitHubOptions = {
  ...(params.mode && { mode: params.mode as FakeGitHubOptions["mode"] }),
  ...(params.code && { code: String(params.code) }),
  ...(params.retryAt && { retryAt: Date.now() + Number(params.retryAt) }),
  ...(params.checks && { checks: params.checks as FakeGitHubOptions["checks"] }),
  ...(params.pageSize && { pageSize: Number(params.pageSize) }),
  ...(params.comments && { comments: Number(params.comments) }),
  ...(params.failOnce && { failOnce: String(params.failOnce).split(",") as GitHubSection[] }),
  ...(params.state && { state: params.state as FakeGitHubOptions["state"] }),
};

class Source extends FakeDataSource {
  readonly previews = new FakeGitHubPreviews(options);
  readonly githubPreviews = params.previews === "0" ? undefined : this.previews;
}

mount(() => {
  const source = new Source({ connectDelayMs: 0 });
  const store = createStore(source);
  void store.load();
  return (
    <>
      <MobileShell store={store} projectSource={new FakeProjectSource()} />
      <TouchProbe />
      {/* A link in a message of the open thread, as a press on it would route it. */}
      <View class="absolute top-0" style={{ left: 3, width: 6, height: 1 }}>
        <View testID="probe-link-issue" onPress={() => openMessageLink(store, "https://github.com/example/pay-gateway/issues/296")} style={{ width: 2, height: 1 }} />
        <View testID="probe-link-pr" onPress={() => openMessageLink(store, "https://github.com/example/pay-gateway/pull/88")} style={{ width: 2, height: 1 }} />
      </View>
      <View class="absolute top-0" style={{ left: 12, width: 1, height: 1 }} accessibilityLabel={`asked:${source.previews.log().join("|")}`} />
    </>
  );
});
