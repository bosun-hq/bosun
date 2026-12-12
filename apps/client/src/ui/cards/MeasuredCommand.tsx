import { cleanup, type ViewRef } from "nsh";
import { ApprovalCommand } from "./ApprovalCommand";
import type { createCommandLock } from "./commandLock";

/** The command's preview shows this many lines; 展开 appears only when the text really has more. */
const COMMAND_LINES = 3;

/** A native text layout can arrive after a row retires. Measure the exact
 * rendering for this key, leaving verification tied to the live command. */
export function MeasuredCommand(props: {
  id: () => string;
  command: () => string;
  unfolded: () => boolean;
  cmd: ReturnType<typeof createCommandLock>;
  viewportRef: () => ViewRef | undefined;
}) {
  const { cmd, viewportRef } = props;
  return (
    <Each of={[cmd.stateKey()]} key={(k) => k}>
      {(k) => {
        const key = k();
        const text = props.command();
        const itemId = props.id();
        const folded = !props.unfolded();
        const onRendered = cmd.onRenderedFor(key);
        let mounted = true;
        cleanup(() => { mounted = false; });
        return (
          <ApprovalCommand
            text={text}
            testID={`full-command:${itemId}`}
            clampLines={folded ? COMMAND_LINES : undefined}
            onClamp={folded ? wrapped => { if (mounted && cmd.stateKey() === key) cmd.setWrapped(wrapped); } : undefined}
            onRendered={verified => { if (verified === null || mounted) onRendered(verified); }}
            viewportRef={viewportRef}
          />
        );
      }}
    </Each>
  );
}
