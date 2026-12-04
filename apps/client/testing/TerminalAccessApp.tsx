import { mount } from "nsh";
import { Desktop } from "../Desktop";
import type { DataEvent, ThreadSummary } from "../src/data/types";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

function withProject<T extends ThreadSummary>(summary: T): T {
  if (summary.id !== "t-pay" && summary.id !== "t-web") return summary;
  return { ...summary, location: { ...summary.location, projectId: `prj_${summary.location.project}` } };
}

class TerminalAccessSource extends FakeDataSource {
  private enabled = false;
  private observers = new Set<(event: DataEvent) => void>();
  readonly terminalClientId = "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  readonly localTerminalAccess = {
    identify: async () => "mac-mini",
    allow: async (machine: string, project: string) => {
      if (machine !== "mac-mini" || project !== "prj_pay-gateway") throw new Error("Unexpected grant target");
      this.enabled = true;
      const machines = await this.machines();
      for (const observer of this.observers) observer({ type: "machines", machines });
    },
  };

  override async machines() {
    return (await super.machines()).map(machine => machine.id === "mac-mini" && !this.enabled
      ? { ...machine, terminalInstance: undefined } : machine);
  }

  override async threads() { return (await super.threads()).map(withProject); }

  override async thread(id: string) {
    const snapshot = await super.thread(id);
    return { ...snapshot, summary: withProject(snapshot.summary) };
  }

  override subscribe(listener: (event: DataEvent) => void) {
    this.observers.add(listener);
    const stop = super.subscribe(listener);
    return () => { this.observers.delete(listener); stop(); };
  }
}

mount(() => <Desktop source={new TerminalAccessSource()} projectSource={new FakeProjectSource()} />);
