import { PhonePage } from "../PhonePage.tsx";
import { PrPanel, type PrPanelProps } from "./PrPanel.tsx";

/** A pull request or issue over the whole window, on a phone. */
export function PrPage({ onClose, ...shown }: PrPanelProps & { onClose: () => void }) {
  const { kind, repo, number } = shown.target;
  return (
    <PhonePage title={`${kind === "pr" ? "PR" : "Issue"} #${number}`} testId="pr-page" onClose={onClose}>
      <PrPanel key={`${kind}:${repo}#${number}`} {...shown} />
    </PhonePage>
  );
}
