import { mount } from "nsh";
import { FakeProjectSource } from "../testing/fixtures/projects";
import { AppShell } from "../src/AppShell";
import { statusInventory } from "../testing/fixtures/fakeStatus";
import { FakeDataSource } from "../testing/fixtures/fake";
import { createStore } from "../src/store";

class StatusProbeSource extends FakeDataSource {
  /** The away machine was last verified two hours ago, as a live directory reports it. */
  async machines() {
    return (await super.machines()).map(machine => ({
      ...machine, runtimes: statusInventory,
      ...(!machine.online && { lastSeenAt: this.limits.now() - 2 * 3_600_000 - 5_000 }),
    }));
  }

  status() {
    const snapshot = super.status();
    snapshot.accounts = [...snapshot.accounts, {
      account: "old-codex", runtime: "Codex", label: "上次登录", machines: ["mbp"],
      billing: "window", limited: null, windows: [], updatedAt: this.limits.now() - 7_200_000,
    }];
    // A reading 3 h old under a fresh account of the same runtime: the popover names its age on its own row.
    snapshot.accounts.push({
      account: "claude-old", runtime: "Claude Code", label: "旧账号", machines: ["mbp"],
      billing: "window", limited: null, updatedAt: this.limits.now() - 3 * 3_600_000,
      windows: [{ window: "five_hour", lengthMin: 300, used: 0.3, resetAt: this.limits.now() + 3_600_000, observedAt: this.limits.now() - 3 * 3_600_000 }],
    });
    const approval = snapshot.waiting.find((task) => task.itemId === "pay-ap1");
    if (approval) snapshot.waiting = [approval, ...snapshot.waiting.filter((task) => task !== approval)];
    return snapshot;
  }
}

mount(() => {
  const source = new StatusProbeSource({ connectDelayMs: 60_000 });
  source.setConnection("reconnecting");
  const store = createStore(source);
  void store.load();
  return <AppShell store={store} projectSource={new FakeProjectSource()} settingsAccount={{ relay: "staging-relay.example.test" }} />;
});
