// Live-shaped harness for ComposerMenu.test.tsx:
// - Uses production Desktop (macOS) & MobileShell (iOS), with NO demo `skills` (matching real daemon).
// - Exposes real `listFiles`, `permissions`, `models`, `terminalTransport`, and configurable params:
//   - `files=slow`: holds listFiles until >350ms (verifies P4 quiet <300ms + skeleton after 300ms)
//   - `files=denied`: rejects first listFiles with ProtocolError("denied"), succeeds on retry
//   - `files=empty`: returns empty project tree
//   - `scratch=1`: marks the opened thread as a scratch thread (no project root -> no @)
//   - `view=new`: starts on NewThread view
import type { ModelEffort, RuntimeModel, RuntimeSummary } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { host, mount, signal, Text } from "nsh";
import { Desktop } from "../Desktop";
import { createFakePermissions } from "../src/data/fakePermissions";
import type { FileNode } from "../src/data/files";
import type { DataEvent, Machine, ThreadSnapshot } from "../src/data/types";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

const LIVE_TREE: FileNode[] = [
  {
    name: "src",
    path: "src",
    kind: "directory",
    children: [
      {
        name: "ui",
        path: "src/ui",
        kind: "directory",
        children: [
          { name: "Composer.tsx", path: "src/ui/Composer.tsx", kind: "file" },
          { name: "NewThread.tsx", path: "src/ui/NewThread.tsx", kind: "file" },
        ],
      },
      { name: "store.ts", path: "src/store.ts", kind: "file" },
    ],
  },
  {
    name: "My Folder",
    path: "My Folder",
    kind: "directory",
    children: [
      { name: "notes.md", path: "My Folder/notes.md", kind: "file" },
    ],
  },
  {
    name: "packages",
    path: "packages",
    kind: "directory",
    truncated: true,
    children: [],
  },
  // Include a synthetic denied path to verify client defense-in-depth never renders it.
  { name: ".env", path: ".env", kind: "file" },
  { name: "README.md", path: "README.md", kind: "file" },
  { name: "package.json", path: "package.json", kind: "file" },
];

const PACKAGES_SUBTREE: FileNode[] = [
  { name: "protocol.ts", path: "packages/protocol.ts", kind: "file" },
];

const MANY_TREE: FileNode[] = Array.from({ length: 12 }, (_, i) => ({
  name: `file-${String(i + 1).padStart(2, "0")}.ts`,
  path: `file-${String(i + 1).padStart(2, "0")}.ts`,
  kind: "file" as const,
}));

const levels: ModelEffort[] = ["low", "medium", "high"];

class LiveShapedSource extends FakeDataSource {
  readonly listCalls = signal(0);
  private failOnce = host.params.files === "denied";
  private failSubtreeOnce = host.params.files === "subtree-denied";
  private machineOnline = host.params.offline !== "1";

  override async machines(): Promise<Machine[]> {
    const models = (ids: [string, string][]): RuntimeModel[] =>
      ids.map(([id, label]) => ({ id, label, efforts: levels, defaultEffort: "medium" }));
    const runtimes: RuntimeSummary[] = [
      { id: "claude", version: "2.1.0", login: "logged_in", accountCount: 1, healthy: true, limits: [], models: models([["Opus", "Opus 4.5"], ["sonnet", "Sonnet 4.5"]]) },
      { id: "codex", version: "0.9.0", login: "logged_in", accountCount: 1, healthy: true, limits: [], models: models([["GPT-5", "GPT-5"]]) },
    ];
    return (await super.machines()).map((m) => {
      const online = m.id === "mac-mini" ? this.machineOnline : m.online;
      return {
        ...m,
        online,
        terminalSupported: true,
        runtimes: online ? runtimes : m.runtimes,
      };
    });
  }

  async setOnline(online: boolean) {
    this.machineOnline = online;
    const list = await this.machines();
    (this as unknown as { emit: (event: DataEvent) => void }).emit({ type: "machines", machines: list });
  }

  override async threads() {
    const list = await super.threads();
    return list.map((entry) => {
      const scratch = host.params.scratch === "1" && entry.id === "t-pay";
      return {
        ...entry,
        location: {
          ...entry.location,
          ...(scratch ? { scratch: true as const, path: "" } : entry.id === "t-pay" ? { projectId: "prj_pay" } : {}),
        },
      };
    });
  }

  override async thread(id: string): Promise<ThreadSnapshot> {
    const snap = await super.thread(id);
    // Real live daemon NEVER supplies demo `skills`.
    const scratch = host.params.scratch === "1" && id === "t-pay";
    return {
      ...snap,
      skills: undefined,
      summary: {
        ...snap.summary,
        location: {
          ...snap.summary.location,
          ...(scratch ? { scratch: true as const, path: "" } : { projectId: "prj_pay" }),
        },
      },
    };
  }

  override async listFiles(_threadId: string, _signal?: AbortSignal, path?: string): Promise<FileNode[]> {
    this.listCalls.update((n) => n + 1);
    if (!this.machineOnline) {
      if (host.params.offline === "1") {
        setTimeout(() => { void this.setOnline(true); }, 400);
      }
      throw new ProtocolError("offline", "Machine offline");
    }
    if (!path && host.params.files === "slow") {
      await new Promise((resolve) => setTimeout(resolve, 450));
    }
    if (!path && this.failOnce) {
      this.failOnce = false;
      throw new ProtocolError("denied", "Access denied");
    }
    if (host.params.files === "empty") return [];
    if (!path) return host.params.files === "many" ? MANY_TREE : LIVE_TREE;
    if (path === "packages") {
      if (host.params.files === "subtree-slow") {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      if (this.failSubtreeOnce) {
        this.failSubtreeOnce = false;
        throw new ProtocolError("denied", "Subtree denied");
      }
      return PACKAGES_SUBTREE;
    }
    let current = LIVE_TREE;
    for (const part of path.split("/")) {
      const next = current.find((node) => node.kind === "directory" && node.name === part);
      if (!next || next.kind !== "directory") return [];
      current = next.children;
    }
    return current;
  }
}

mount(() => {
  const permissions = createFakePermissions(["mac-mini", "dev-vm", "mbp"]);
  const source = new LiveShapedSource({ connectDelayMs: 0, tokensPerSecond: 6, permissions });
  return (
    <>
      <Desktop source={source} projectSource={new FakeProjectSource()} fixture />
      <Text testID="live-list-calls" class="absolute opacity-0">{`listFiles:${source.listCalls()}`}</Text>
    </>
  );
});
