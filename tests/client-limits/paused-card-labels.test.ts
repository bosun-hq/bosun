// Usage-Limit board (C1-C6): a paused or limit subtask card carries no secondary `更新于 hh:mm` line (the boards draw none;
// the wording lives only in the status-bar popover and the quota page, where a reading is stale). The card sources neither
// contain the text nor import the helpers that produce it.
import { expect, test } from "bun:test";

const dir = `${import.meta.dir}/../../apps/client/src/ui`;

for (const file of ["limits/PausedCard.tsx", "limits/ParentPausedCard.tsx", "SubtaskCard.tsx"]) {
  test(`${file} draws no 更新于 observation line`, async () => {
    const source = await Bun.file(`${dir}/${file}`).text();
    expect(source).not.toContain("更新于");
    expect(source).not.toMatch(/quotaUpdatedText|quotaStaleText|quotaStaleLine/);
  });
}
