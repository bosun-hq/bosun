// The composer's mode pill over a fake source whose machine advertises permission modes; the buttons stand in for
// what the machine or the writer does (lower its cap, drop a mode, start a run, answer busy or refuse a change).
//   nsh test ModePicker.test.tsx
import { cleanup, mount, signal, Text, View } from "nsh";
import { createFakePermissions } from "../src/data/fakePermissions";
import { FakeDataSource } from "./fixtures/fake";
import type { PermissionMode } from "../src/data/permissions";
import { createStore } from "../src/store";
import { Composer } from "../src/ui/Composer";
import { Button } from "../src/ui/kit";

const ALL: PermissionMode[] = ["read_only", "approval_required", "auto_edit", "full_access"];
const THREAD = "t-sync";

mount(() => {
  const permissions = createFakePermissions(["dev-vm"]);
  const source = new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 20, permissions });
  const sent = signal<string[]>([]);
  const refuse = signal(false);
  const send = permissions.setMode.bind(permissions);
  // What reached the writer, and a writer that refuses a change.
  permissions.setMode = async (machine, thread, mode) => {
    sent.update((all) => [...all, mode]);
    if (refuse()) throw Object.assign(new Error("refused"), { code: "read_only_thread" });
    return send(machine, thread, mode);
  };
  const store = createStore(source);
  cleanup(() => store.dispose());
  void store.load().then(() => store.select(THREAD));
  const initialCaps = permissions.caps("dev-vm", "codex")!;
  const caps = () => permissions.caps("dev-vm", "codex") ?? initialCaps;
  return (
    <View class="flex-1 gap-2 p-4">
      <Text testID="open-title" class="text-sm text-title">{store.summary()?.title ?? ""}</Text>
      <Text testID="sent" class="text-xs text-description">{`sent:${sent().join(",")}`}</Text>
      <Composer store={store} />
      <View class="flex-row flex-wrap gap-2">
        <Button testID="cap-approval" label="cap 需审批" onPress={() => permissions.setCaps("dev-vm", { ...caps(), cap: "approval_required" })} />
        <Button testID="cap-auto-edit" label="cap 自动编辑" onPress={() => permissions.setCaps("dev-vm", { ...caps(), cap: "auto_edit" })} />
        <Button testID="drop-read-only" label="drop 只读" onPress={() => permissions.setCaps("dev-vm", { ...caps(), modes: ALL.filter((m) => m !== "read_only") })} />
        <Button testID="no-caps" label="no caps" onPress={() => permissions.setCaps("dev-vm", null)} />
        <Button testID="run" label="run" onPress={() => void source.sendMessage(THREAD, "go")} />
        <Button testID="busy" label="busy" onPress={() => { permissions.busy.value = true; }} />
        <Button testID="not-busy" label="not busy" onPress={() => { permissions.busy.value = false; }} />
        <Button testID="refuse-mode" label="refuse" onPress={() => refuse.set(true)} />
        <Button testID="report-full" label="report full" onPress={() => source.reportMode(THREAD, "完全放行")} />
      </View>
    </View>
  );
});
