import { signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { EDITOR_IDS, EDITOR_LABELS } from "../editorTargets";
import type { Editors, EditorSelection } from "../editors";
import { Button, Icon, ink } from "./kit";

export function OpenInEditor(props: { editors: Editors; selection: () => EditorSelection | undefined }) {
  const editors = props.editors;
  const menu = signal(false);
  const editing = signal(false);
  const command = signal("");
  const error = signal("");
  const target = () => {
    const selection = props.selection();
    return selection && editors.target(selection);
  };
  const label = () => {
    const id = editors.preferred(target());
    if (id === "custom") return "用自定义命令打开";
    return id ? `在 ${EDITOR_LABELS[id]} 中打开` : "用编辑器打开";
  };
  const beginCustom = () => {
    command.set(editors.preference().custom ?? "");
    error.set("");
    menu.set(false);
    editing.set(true);
  };
  const saveCustom = async () => {
    const result = await editors.saveCustom(command());
    if (result) error.set(result);
    else editing.set(false);
  };

  return (
    <View class="gap-1">
      <View class="min-h-10 flex-row items-center rounded-lg active:bg-fill-weak">
        <View
          role="button"
          testID="open-editor"
          class="min-w-0 flex-1 flex-row items-center gap-3 py-1"
          disabled={editors.loading() || editors.busy()}
          onPress={() => void editors.open(props.selection())}
        >
          <View class="w-4 shrink-0 items-center"><Icon name="external" size={15} color={ink.description} /></View>
          <Text class="min-w-0 flex-1 truncate text-sm text-body">{label()}</Text>
        </View>
        <View
          role="button"
          testID="editor-dropdown"
          accessibilityLabel="选择默认编辑器"
          accessibilityState={{ expanded: menu() }}
          disabled={editors.loading() || editors.busy()}
          onPress={() => {
            if (!menu()) void editors.refreshHost();
            menu.update((open) => !open);
          }}
          class="h-8 w-8 shrink-0 items-center justify-center rounded-md"
        >
          <Icon name="chevronDown" size={14} color={ink.description} />
        </View>
      </View>
      <If when={menu()}>
        <View class="gap-1 rounded-lg border border-hairline p-1">
          <Each of={EDITOR_IDS} key={(id) => id}>
            {(id) => (
              <View
                role="button"
                testID={`editor:${id()}`}
                disabled={!!editors.unavailable(id(), target())}
                onPress={() => {
                  menu.set(false);
                  void editors.open(props.selection(), id());
                }}
                class="rounded-md px-2 py-1 active:bg-fill-weak"
              >
                <Text class="text-sm text-body">
                  {`${editors.preference().defaultEditor === id() ? "✓ " : ""}${EDITOR_LABELS[id()]}`}
                </Text>
                <If when={editors.unavailable(id(), target())}>
                  {(reason) => <Text class="text-xs text-helper">{reason()}</Text>}
                </If>
              </View>
            )}
          </Each>
          <Button testID="configure-editor" label="配置自定义命令" variant="tertiary" onPress={beginCustom} />
        </View>
      </If>
      <If when={editing()}>
        <View class="gap-2 rounded-lg border border-hairline p-2">
          <Text class="text-xs text-description">输入 JSON 参数数组。用绝对路径指定可执行文件。{"{path}"} 为文件或项目路径，{"{line}"} 为行号。</Text>
          <Input
            testID="custom-editor-command"
            accessibilityLabel="自定义编辑器参数"
            value={command()}
            onChange={({ value }) => command.set(value)}
            placeholder={'["/path/to/editor","--","{path}"]'}
            class="min-w-0 rounded-md border border-hairline p-2 font-mono text-xs text-body"
          />
          <If when={error()}>{(message) => <Text class="text-xs text-danger">{message()}</Text>}</If>
          <View class="flex-row flex-wrap gap-1">
            <Button label="保存为默认" testID="save-custom-editor" variant="primary" disabled={editors.busy()} onPress={() => void saveCustom()} />
            <Button label="取消" onPress={() => editing.set(false)} />
          </View>
        </View>
      </If>
    </View>
  );
}
