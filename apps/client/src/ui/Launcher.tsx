// The right panel's launcher (Desktop-Panels figure 3): 打开面板, one row per real view with its
// single-key shortcut. Entries that cannot open a real view for this thread are not listed.
import { effect, keymap, Text, View } from "nsh";
import { launcherEntries, launcherForKey, type LauncherEntry } from "../data/rightPanel";
import type { Store } from "../store";
import { Button, Icon, ink } from "./kit";

export function Launcher(props: { store: Store }) {
  const s = props.store;
  const preview = () => (s.readOnly() ? undefined : s.details()?.servers.find((entry) => entry.preview));
  const hasPr = () => (s.details()?.pullRequests.length ?? 0) > 0;
  // 已关联项, 设备 and 侧聊 are not listed: no data of this thread backs them yet. 浏览器's ⌄ is not drawn either: the client keeps
  // no recent addresses, and the details card already lists every server to pick from.
  const entries = () => launcherEntries({
    browser: !!preview(),
    files: s.canBrowseFiles(),
    // 差异 is the PR panel's 代码 view, which only a client that can read the PR from its machine has.
    diff: hasPr() && !!s.source.githubPreviews,
    pr: hasPr(),
    terminal: s.terminalEntry(),
  });
  const open = (entry: LauncherEntry) => {
    const thread = s.selectedId();
    if (!thread) return;
    if (entry.id === "browser") {
      const server = preview();
      if (server) s.split.open({ kind: "preview", threadId: thread, address: server.address });
    } else if (entry.id === "terminal") {
      s.openTerminal("right");
    } else if (entry.id === "files") {
      s.openFiles();
    } else if (entry.id === "pr" || entry.id === "diff") {
      const first = s.details()?.pullRequests[0];
      if (first) s.openPr(first, entry.id === "diff" ? "code" : "summary");
    }
  };
  // Single keys work while the launcher shows and no text field has the focus.
  effect(() => {
    const listed = entries();
    return keymap.bind(
      Object.fromEntries(listed.map((entry) => [entry.key, () => {
        const hit = launcherForKey(entries(), entry.key);
        if (hit) open(hit);
      }])),
      { when: "notEditing" },
    );
  });
  return (
    <View testID="launcher" class="flex-1 items-center justify-center px-6">
      <View class="w-full max-w-[288px] gap-0.5">
        <If when={entries().length > 0} else={
          <View testID="launcher-empty" class="items-center gap-2">
            <Text class="text-center text-sm font-semibold text-title">此线程暂无可用面板</Text>
            <If when={s.summary()?.location.scratch}>
              <Text class="text-center text-sm leading-[22px] text-description">临时目录未关联项目。要浏览项目文件，请切换到对应项目的线程。</Text>
            </If>
            <Button testID="launcher-empty-close" compact variant="tertiary" label="关闭右栏" onPress={s.split.hide} />
          </View>
        }>
          <Text class="pb-2.5 text-center text-sm font-semibold text-title">打开面板</Text>
        </If>
        <Each of={entries()} key={(entry) => entry.id}>
          {(entry) => (
            <View
              role="button"
              testID={`launcher:${entry().id}`}
              accessibilityLabel={`${entry().label} ${entry().key.toUpperCase()}`}
              onPress={() => open(entry())}
              class="min-h-9 flex-row items-center gap-3 rounded-lg px-1 active:bg-fill-weak"
            >
              <View class="shrink-0"><Icon name={entry().icon} size={16} color={ink.subtitle} /></View>
              <Text class="min-w-0 flex-1 truncate text-sm text-title">{entry().label}</Text>
              <View class="h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-md bg-fill-weak px-1.5">
                <Text class="font-mono text-[11px] text-description">{entry().key.toUpperCase()}</Text>
              </View>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}
