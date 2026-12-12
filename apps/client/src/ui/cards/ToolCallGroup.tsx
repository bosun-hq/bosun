import { cleanup, Clipboard, platform, signal, Text, token, View } from "nsh";
import type { ToolCall } from "../../data/types";
import { Glyph } from "../glyphs";
import { Icon, ink } from "../kit";
import { DisclosureArrow } from "./CardMotion";

const verbs = { read: "读取文件", search: "搜索", list: "列出目录" } as const;
type ReadGroup = { id: string; title: string; calls: ToolCall[] };

function readKind(call: ToolCall) {
  if (call.status !== "ok" || call.exitCode || call.thought || call.attachments?.length || call.generatedImage) return;
  if (call.kind === "read" || call.kind === "search" || call.kind === "list") return call.kind;
}

/** Only known, completed read operations coalesce. An omitted step in a window
 * also breaks adjacency. An all-read run already has its own outer disclosure. */
export function readGroups(calls: ToolCall[], gap: (id: string) => boolean, fullRun: boolean) {
  const groups = new Map<string, ReadGroup>();
  for (let start = 0; start < calls.length;) {
    const first = calls[start]!;
    const kind = readKind(first);
    let end = start + 1;
    while (kind && end < calls.length && !gap(calls[end]!.id) && readKind(calls[end]!) === kind) end++;
    const count = end - start;
    if (kind && count >= 3 && !(fullRun && count === calls.length)) {
      const group = { id: first.id, title: `${verbs[kind]} · ${count} 次`, calls: calls.slice(start, end) };
      for (const call of group.calls) groups.set(call.id, group);
    }
    start = end;
  }
  return groups;
}

export function ToolCallGroup(props: { run: string; group: ReadGroup; open: boolean; onPress: () => void }) {
  return (
    <View role="button" testID={`read-group:${props.run}:${props.group.id}`} onPress={props.onPress}
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: -1, outlineColor: token("ring") }}
      accessibilityLabel={props.group.title} accessibilityState={{ expanded: props.open }}
      class="min-w-0 flex-row items-center gap-2 rounded-lg px-2.5 hover:bg-fill-weak active:bg-fill"
      style={{ minHeight: platform.desktop ? 30 : 44 }}>
      <Icon name="check" size={14} color={ink.successFg} />
      <Text class="min-w-0 flex-1 truncate text-[13px] tabular-nums text-subtitle">{props.group.title}</Text>
      <DisclosureArrow open={props.open} />
    </View>
  );
}

/** Confirm only an actual write. A slow, superseded write cannot shorten a
 * subsequent confirmation or leave a timer attached to an unmounted row. */
export function CopyToolText(props: { id: string; text: string; label: string }) {
  const result = signal<"copied" | "failed" | undefined>(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ticket = 0;
  const copy = async () => {
    const mine = ++ticket;
    let ok = false;
    try { await Clipboard.writeText(props.text); ok = true; } catch { /* native clipboard unavailable */ }
    if (mine !== ticket) return;
    clearTimeout(timer);
    result.set(ok ? "copied" : "failed");
    timer = setTimeout(() => result.set(undefined), 1400);
  };
  cleanup(() => { ++ticket; clearTimeout(timer); });
  const label = () => result() === "copied" ? "已复制" : result() === "failed" ? "无法复制" : "复制";
  return (
    <View testID={props.id} role="button" accessibilityLabel={result() ? label() : props.label}
      focusVisibleStyle={{ outlineWidth: 2, outlineOffset: -1, outlineColor: token("ring") }}
      onPress={() => void copy()} class="w-[78px] shrink-0 flex-row items-center justify-center gap-1 rounded-md hover:bg-fill-weak active:bg-fill"
      style={{ height: platform.desktop ? 26 : 44 }}>
      <If when={result() === "copied"} else={<Glyph name="copy" size={13} />}>
        <Icon name="check" size={13} color={ink.successFg} />
      </If>
      <Text class="text-xs text-description" classList={{ "text-success-fg": result() === "copied", "text-danger": result() === "failed" }}>{label()}</Text>
    </View>
  );
}
