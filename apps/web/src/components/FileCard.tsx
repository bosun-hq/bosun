import { useState } from "react";
import { attachmentTile, formatFileSize } from "./file-kind.ts";
import { Icon } from "./Icon.tsx";
import { Spinner } from "./kit.tsx";

export function FileTile({ name }: { name: string }) {
  const tile = attachmentTile(name);
  return <span className={`bosun-attachment__tile bosun-attachment__tile--${tile.tone}`} aria-hidden>{tile.label}</span>;
}

/** A file of a message, by name. With `onSave`, a press saves it to this device. */
export function FileCard({ name, bytes, onSave }: { name: string; bytes: number; onSave?: (() => Promise<unknown>) | undefined }) {
  const [state, setState] = useState<{ busy?: true; said?: string }>({});
  const size = bytes > 0 ? formatFileSize(bytes) : "";
  const inner = (
    <>
      <FileTile name={name} />
      <span className="bosun-attachment__text">
        <span className="bosun-attachment__name">{name}</span>
        <span className="bosun-attachment__status" role={state.said ? "status" : undefined}>{state.said ?? size}</span>
      </span>
    </>
  );
  if (!onSave) return <span className="bosun-attachment file-card" title={name}>{inner}</span>;
  const save = async () => {
    setState({ busy: true });
    try {
      setState(await onSave() ? { said: "已保存到“下载”" } : {});
    } catch (error) {
      setState({ said: error instanceof Error && error.message ? error.message : "保存失败，请重试" });
    }
  };
  return (
    <button type="button" className="bosun-attachment file-card" title={name} aria-label={`保存 ${name}`} disabled={state.busy} onClick={() => void save()}>
      {inner}
      {state.busy ? <Spinner size={14} /> : <Icon name="download" size={15} />}
    </button>
  );
}
