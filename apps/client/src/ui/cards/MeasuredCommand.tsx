import { cleanup, platform, type ViewRef } from "nsh";
import { ApprovalCommand } from "./ApprovalCommand";
import { PREVIEW_LINES } from "./approvalView";
import type { createCommandLock } from "./commandLock";

/** The command's preview shows this many lines; 展开 appears only when the text really has more. */
const COMMAND_LINES = PREVIEW_LINES;

// Apple text layout includes the hanging space's advance in a soft-wrapped
// line. Reserve room inside the drawing layer so the complete measured line
// fits without changing the layout verifier or the text under review.
const paddedCommandText = "pr-3 select-text font-mono text-[13px] leading-[18px] text-title";
export const commandTextClass = platform.os === "ios" ? paddedCommandText : undefined;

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
            textClass={platform.os === "macos" && !folded ? paddedCommandText : commandTextClass}
            text={text}
            testID={`full-command:${itemId}`}
            clampLines={folded ? COMMAND_LINES : undefined}
            onClamp={folded ? wrapped => { if (mounted && cmd.stateKey() === key) cmd.setWrapped(wrapped); } : undefined}
            onRendered={(verified, reason) => { if (mounted) onRendered(verified, reason); else if (verified === null) onRendered(null); }}
            viewportRef={viewportRef}
          />
        );
      }}
    </Each>
  );
}
