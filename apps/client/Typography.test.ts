// Inline code in every message typography is a chip (#578), as in the T3 reference: mono at the 12/14 ratio, a rounded box with
// tight horizontal padding (4pt; more than that leaves a stub of padding at a line end when the chip wraps), on `nsh test Typography.test.ts`.
import { expect, test } from "nsh/test";
import { bubbleMarkdown, cardMarkdown, phoneBubbleMarkdown, phoneCardMarkdown, phoneReplyMarkdown, replyMarkdown } from "./src/ui/markdown";

test("inline code is a rounded chip with 4pt padding in every typography, mono at 12pt (14pt in the iPhone reply)", () => {
  for (const parts of [replyMarkdown, bubbleMarkdown, cardMarkdown, phoneReplyMarkdown, phoneBubbleMarkdown, phoneCardMarkdown]) {
    expect(parts.code).toContain("font-mono");
    expect(parts.code).toContain("rounded-md");
    expect(parts.code).toContain("px-1");
    expect(parts.code).toContain("text-code-fg");
  }
  for (const parts of [replyMarkdown, bubbleMarkdown, cardMarkdown, phoneCardMarkdown]) expect(parts.code).toContain("text-xs");
  for (const parts of [phoneReplyMarkdown, phoneBubbleMarkdown]) expect(parts.code).toContain("text-sm");
});
