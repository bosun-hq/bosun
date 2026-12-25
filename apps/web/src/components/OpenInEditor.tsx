import { useRef, useState } from "react";
import type { Editors } from "../editors/editors.ts";
import { EDITOR_IDS, EDITOR_LABELS, type EditorPlace } from "../editors/targets.ts";
import { Icon } from "./Icon.tsx";
import { ActionButton, Button, ErrorLine, Field, Modal } from "./kit.tsx";
import { Menu } from "./Menu.tsx";

/** Opens the project in an editor of this computer. The arrow beside it picks another one, which stays the default. */
export function OpenInEditor({ editors, place }: { editors: Editors; place: EditorPlace | undefined }) {
  const row = useRef<HTMLDivElement>(null);
  const [choosing, setChoosing] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [error, setError] = useState<string>();
  const { known, choice } = editors.snapshot();
  const preferred = editors.preferred(place);
  const label = preferred === "custom" ? "用自定义命令打开" : preferred ? `在 ${EDITOR_LABELS[preferred]} 中打开` : "用编辑器打开";
  const open = async () => {
    setError(undefined);
    try {
      if (!place) throw new Error("无法确定项目或文件位置");
      await editors.open(place);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <div className="bosun-details__editor">
      <div ref={row}>
        <ActionButton className="bosun-details__row" data-testid="open-editor" disabled={!known} onClick={open}>
          <Icon name="external" size={15} color="var(--description)" />
          <span className="truncate">{label}</span>
        </ActionButton>
        <button
          type="button" className="bosun-chrome-icon-btn" data-testid="editor-dropdown" aria-label="选择默认编辑器" title="选择默认编辑器"
          aria-haspopup="menu" aria-expanded={choosing} disabled={!known}
          onClick={() => {
            void editors.refresh();
            setChoosing(now => !now);
          }}
        >
          <Icon name="chevron-down" size={14} />
        </button>
      </div>
      {error && <ErrorLine>{error}</ErrorLine>}
      {choosing && (
        <Menu
          label="选择默认编辑器" testId="editor-menu" anchor={row} width={row.current?.offsetWidth} onClose={() => setChoosing(false)}
          items={[
            ...EDITOR_IDS.map(id => {
              const reason = editors.whyNot(id, place);
              return {
                id: `editor:${id}`,
                label: EDITOR_LABELS[id],
                ...(choice === id ? { hint: "默认" } : {}),
                ...(reason ? { note: reason, disabled: true } : {}),
                onSelect: () => {
                  setError(undefined);
                  return editors.open(place!, id);
                },
              };
            }),
            "rule",
            { id: "configure-editor", label: "配置自定义命令", onSelect: () => setConfiguring(true) },
          ]}
        />
      )}
      {configuring && <CustomCommand editors={editors} onClose={() => setConfiguring(false)} />}
    </div>
  );
}

function CustomCommand({ editors, onClose }: { editors: Editors; onClose: () => void }) {
  const [before] = useState(() => editors.snapshot().host.customCommand ?? "");
  const [value, setValue] = useState(before);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await editors.saveCommand(value);
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal
      id="custom-editor" title="自定义编辑器" busy={busy} dirty={value !== before} onClose={onClose}
      footer={request => (
        <>
          <Button label="取消" disabled={busy} onClick={request} />
          <Button label="保存为默认" variant="primary" testId="save-custom-editor" busy={busy} disabled={!value.trim()} onClick={() => void save()} />
        </>
      )}
    >
      <p style={{ margin: 0 }}>输入 JSON 参数数组。用绝对路径指定可执行文件。{"{path}"} 为文件或项目路径，{"{line}"} 为行号。</p>
      <Field
        id="custom-editor-command" label="自定义编辑器参数" mono autoFocus value={value} disabled={busy}
        placeholder={'["/path/to/editor","--","{path}"]'} onChange={setValue} onSubmit={() => void save()}
      />
      {error && <ErrorLine>{error}</ErrorLine>}
    </Modal>
  );
}
