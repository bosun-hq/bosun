import { isAbsolute, relative, resolve, sep } from "node:path";

// Make control and formatting characters visible without changing the bound action.
export function visibleApprovalText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}

// Keep real LF newlines in multiline shell scripts while still exposing every other control/bidi character.
export function visibleApprovalCommandText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
    char === "\n" ? "\n" : `\\u{${char.codePointAt(0)!.toString(16)}}`);
}

export function approvalCommand(command: string[] | { shell: string }): { shell: string } {
  // Render argv boundaries explicitly, including empty arguments. This is a display string.
  return { shell: Array.isArray(command) ? command.map(arg => JSON.stringify(visibleApprovalText(arg))).join(" ") : visibleApprovalCommandText(command.shell) };
}

export function approvalPath(path: string, root: string, cwd = root): string {
  const absolute = resolve(cwd, path);
  const suffix = relative(root, absolute);
  return visibleApprovalText(suffix === ".." || suffix.startsWith(".." + sep) || isAbsolute(suffix) ? absolute : suffix || ".");
}

// Leave an unambiguous distinction between a literal escape and a control character.
const visiblePatchLine = (line: string) => visibleApprovalText(line.replaceAll("\\", "\\\\"));

/** Project native new-file content into a hunk for the approval card. The binding uses the original bytes. */
export function approvalAddition(content: string) {
  if (!content) return { additions: 0, deletions: 0 };
  const endsInNewline = content.endsWith("\n");
  const lines = (endsInNewline ? content.slice(0, -1) : content).split("\n");
  const rows = lines.map(line => "+" + visiblePatchLine(line)).join("\n");
  const end = endsInNewline ? "\n" : "\n\\ No newline at end of file\n";
  return { additions: lines.length, deletions: 0, diff: `@@ -0,0 +1,${lines.length} @@\n${rows}${end}` };
}

export function approvalDiffStats(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (line.startsWith("diff --git ")) inHunk = false;
    else if (inHunk && line.startsWith("+")) additions++;
    else if (inHunk && line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

/** Show native unified hunks under the verified display path. File headers can contain a different path spelling. */
export function approvalPatch(diff: string) {
  const stats = approvalDiffStats(diff);
  const lines = diff.split("\n");
  const first = lines.findIndex(line => line.startsWith("@@ "));
  if (first < 0) return stats;
  const hunks = lines.slice(first).map(line => /^[ +\-]/.test(line)
    ? line[0] + visiblePatchLine(line.slice(1)) : line);
  return { ...stats, diff: hunks.join("\n") };
}
