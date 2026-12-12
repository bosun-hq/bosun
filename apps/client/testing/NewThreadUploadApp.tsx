// Manual upload progress and inventory changes against both production composers.
import { cleanup, keymap, mount, platform, signal, Text } from "nsh";
import { AppShell } from "../src/AppShell";
import type { CommandActions } from "../src/commands/types";
import { createFakePermissions } from "../src/data/fakePermissions";
import type { AttachmentStorageAvailability } from "../src/data/attachment-storage";
import type { ProjectSource } from "../src/data/projects";
import { createStore } from "../src/store";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { ProjectModelSource } from "./fixtures/projectModels";
import { seedProjects } from "./fixtures/projects";

mount(() => {
  const sent = signal<string[]>([]);
  const actions: Pick<CommandActions, "startProjectThread"> = {
    async startProjectThread(input, text, _queued, _prepared, files) {
      sent.update(log => [...log, JSON.stringify({ ...input, text, files: files?.map(file => file.id) })]);
      return { thread: "t-sync", message: "unconfirmed" };
    },
  };
  const permissions = createFakePermissions(["mac-mini", "dev-vm", "mbp"]);
  const source = new ProjectModelSource({ permissions, connectDelayMs: 0 });
  const original = source.machines.bind(source);
  source.machines = async () => {
    const machines = await original();
    const runtimes = machines.flatMap(m => m.runtimes ?? []).filter(rt => rt.id === "codex" || rt.id === "claude");
    return machines.map(m => ({ ...m, worktreeWorkspace: true, runtimes: [...new Map(runtimes.map(rt => [rt.id, rt])).values()] }));
  };
  const projects: ProjectSource = {
    projects: async () => seedProjects(Date.now()).map(project => ({ ...project, runtimes: ["Claude Code", "Codex"] })),
  };
  let finishStorage: (() => void) | undefined;
  const store = createStore(Object.assign(source, {
    commandActions: actions as CommandActions,
    checkAttachmentStorage: () => new Promise<AttachmentStorageAvailability>(resolve => {
      finishStorage = () => resolve({ available: true, backend: "local" });
    }),
  }));
  cleanup(() => store.dispose());
  void store.load();
  const attachments = store.newThreadAttachments;
  keymap.bind({
    f5: () => attachments.set([{ id: "original", name: "notes.txt", bytes: 4, kind: "file", status: "uploading", progress: 0 }]),
    f6: () => store.machines.update(items => items.map(item => ({ ...item,
      runtimes: item.runtimes?.map(rt => rt.id === "claude" ? { ...rt, login: "logged_out" as const } : rt),
    }))),
    f7: () => attachments.update(items => items.map(file => ({ ...file, id: "replacement" }))),
    f8: () => attachments.update(items => items.map(file => ({ ...file, progress: 1, status: "encrypted",
      committed: { blob: `blob_${file.id}`, fileKey: `key_${file.id}`, size: file.bytes },
    }))),
    f9: () => attachments.update(items => items.map(file => ({ ...file, progress: 0.5 }))),
    f10: () => finishStorage?.(),
  }, { when: "always" });
  return <>
    {platform.desktop ? <AppShell store={store} projectSource={projects} /> : <MobileShell store={store} projectSource={projects} />}
    <Text class="absolute opacity-0">{`sent:${sent().length}:${sent().join("|")}`}</Text>
    <Text class="absolute opacity-0">{`files:${attachments().map(file => file.id + "/" + file.status).join(",")}`}</Text>
  </>;
});
