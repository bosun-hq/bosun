// Invented `files` and `diff` rows for the 代码 view's tests and screenshots (PrPanel.test.tsx, PrCodeScreenshots.test.tsx):
// the patch of Desktop-PR-Issue figures 3 and 4, the other states a diff row can be in (binary, too large, no patch, rename only),
// a hostile patch, many files (a second page of each section) and one big patch for the scrolling. Never imported by a production path.
import type { GitHubDiff, GitHubFile } from "@bosun/protocol";

type Line = string;

/** One hunk: ` ` context, `-` deleted, `+` added lines, with the header counted from them. */
function hunk(oldStart: number, newStart: number, context: string, lines: readonly Line[]): string {
  const old = lines.filter((line) => line[0] !== "+").length;
  const next = lines.filter((line) => line[0] !== "-").length;
  const head = `@@ -${old === 0 ? oldStart - 1 : oldStart},${old} +${next === 0 ? newStart - 1 : newStart},${next} @@${context ? ` ${context}` : ""}`;
  return [head, ...lines].join("\n");
}

/** A file's patch as the machine returns it: the git header lines, then the hunks. */
export function patchOf(path: string, hunks: readonly string[], head: readonly string[] = []): string {
  return [`diff --git a/${path} b/${path}`, ...head, `--- a/${path}`, `+++ b/${path}`, ...hunks].join("\n") + "\n";
}

const added = (lines: readonly string[]) => lines.map((line) => `+${line}`);

export const NETWORK_GRANT = patchOf("daemon/src/network_grant.rs", [
  hunk(41, 41, "impl Grant", [
    " pub fn network_rules(&self) -> Vec<Rule> {",
    "     let mut rules = Vec::new();",
    "-    if self.packaged {",
    "-        rules.push(Rule::deny_all());",
    "+    if self.packaged && !self.staging {",
    "+        rules.push(Rule::deny_all());",
    "+    } else if self.packaged {",
    "+        // staging 包需要访问中继和 STUN",
    "+        rules.extend(Rule::allow_hosts(STAGING_HOSTS));",
    "     }",
    "     if let Some(extra) = &self.extra {",
    "-        rules.push(Rule::allow(extra));",
    "+        rules.push(Rule::allow(extra.trim()));",
    "     }",
    "     rules",
    " }",
  ]),
  hunk(88, 91, "pub const STAGING_HOSTS", [
    " ",
    "-pub const STAGING_HOSTS: &[&str] = &[\"relay.staging.example.test\"];",
    ...added([
      "/// Hosts a packaged staging build may reach: the relay and the STUN server.",
      "pub const STAGING_HOSTS: &[&str] = &[",
      "    \"relay.staging.example.test\",",
      "    \"stun.staging.example.test\",",
      "];",
      "",
      "#[cfg(test)]",
      "mod tests {",
      "    use super::*;",
      "",
      "    #[test]",
      "    fn staging_hosts_are_listed() {",
    ]),
    " ",
  ]),
]);

const NSH = patchOf("daemon/src/nsh.rs", [
  hunk(12, 12, "fn spawn", [
    " fn spawn(grant: &Grant) -> Command {",
    "-    let mut command = Command::new(\"nsh\");",
    "-    command.arg(\"run\");",
    ...added([
      "    let mut command = Command::new(\"nsh\");",
      "    command.arg(\"run\");",
      "    // The child gets the grant the daemon holds, not the ambient one.",
      "    for rule in grant.network_rules() {",
      "        command.env(rule.env_name(), rule.env_value());",
      "    }",
      "    command.arg(\"--grant-network\");",
      "    command.arg(grant.summary());",
      "    command.arg(\"--\");",
    ]),
    "     command",
    " }",
  ]),
]);

const TESTS_ADDED = patchOf("daemon/tests/network_grant.rs", [
  hunk(1, 1, "", added([
    "use bosun_daemon::network_grant::{Grant, Rule};",
    "",
    "#[test]",
    "fn production_packages_deny_everything() {",
    "    let grant = Grant { packaged: true, staging: false, extra: None };",
    "    assert_eq!(grant.network_rules(), vec![Rule::deny_all()]);",
    "}",
    "",
    "#[test]",
    "fn staging_packages_allow_the_relay() {",
    "}",
  ])),
], ["new file mode 100644"]).replace("--- a/daemon/tests/network_grant.rs", "--- /dev/null");

const PLIST = patchOf("app/Info.plist", [
  hunk(24, 24, "", [
    "     <key>NSAppTransportSecurity</key>",
    "     <dict>",
    "-        <key>NSAllowsArbitraryLoads</key>",
    ...added([
      "        <key>NSAllowsLocalNetworking</key>",
      "        <true/>",
      "        <key>NSAllowsArbitraryLoads</key>",
    ]),
    "         <false/>",
    "     </dict>",
  ]),
]);

const STAGING_DOC = patchOf("docs/staging.md", [
  hunk(7, 7, "", [
    " ## Network",
    "",
    "-Packaged builds cannot reach any host.",
    "-Use the dev build to test the relay.",
    "+Packaged staging builds reach `relay.staging.example.test` and the STUN host; production packages keep `deny_all`.",
    " ",
  ]),
]);

/** What the board's figure 3 and 4 draw: five files, the first one's patch is the figure's. */
export const BOARD_FILES: GitHubFile[] = [
  { path: "daemon/src/network_grant.rs", previousPath: null, status: "modified", additions: 18, deletions: 4 },
  { path: "daemon/src/nsh.rs", previousPath: null, status: "modified", additions: 9, deletions: 2 },
  { path: "daemon/tests/network_grant.rs", previousPath: null, status: "added", additions: 11, deletions: 0 },
  { path: "app/Info.plist", previousPath: null, status: "modified", additions: 3, deletions: 1 },
  { path: "docs/staging.md", previousPath: null, status: "modified", additions: 1, deletions: 2 },
];

export const BOARD_DIFF: GitHubDiff[] = [
  { path: "daemon/src/network_grant.rs", state: "complete", patch: NETWORK_GRANT },
  { path: "daemon/src/nsh.rs", state: "complete", patch: NSH },
  { path: "daemon/tests/network_grant.rs", state: "complete", patch: TESTS_ADDED },
  { path: "app/Info.plist", state: "complete", patch: PLIST },
  { path: "docs/staging.md", state: "complete", patch: STAGING_DOC },
];

/** A patch a stranger could write: Markdown with a link and an image, raw HTML and a script link. Everything must stay text. */
const HOSTILE_PATCH = patchOf("docs/hostile.md", [
  hunk(1, 1, "", [
    " # Notes",
    ...added([
      "[fixture](https://example.test/patch)",
      "![tracking pixel](https://evil.example/pixel.png)",
      "<img src=\"https://evil.example/html.png\">",
      "<script>alert(1)</script>",
      "[click](javascript:alert(1))",
    ]),
  ]),
]);

/** The states a `diff` row can be in, beside the board's five files. */
export const STATE_FILES: GitHubFile[] = [
  { path: "app/assets/logo.png", previousPath: null, status: "modified", additions: 0, deletions: 0 },
  { path: "daemon/src/generated.rs", previousPath: null, status: "modified", additions: 9120, deletions: 4 },
  { path: "docs/new-name.md", previousPath: "docs/old-name.md", status: "renamed", additions: 0, deletions: 0 },
  { path: "scripts/release.sh", previousPath: null, status: "modified", additions: 2, deletions: 1 },
  { path: "docs/hostile.md", previousPath: null, status: "added", additions: 5, deletions: 0 },
];

export const STATE_DIFF: GitHubDiff[] = [
  { path: "app/assets/logo.png", state: "binary", patch: null },
  { path: "daemon/src/generated.rs", state: "too_large", patch: null },
  { path: "docs/new-name.md", state: "complete", patch: "diff --git a/docs/old-name.md b/docs/new-name.md\nsimilarity index 100%\nrename from docs/old-name.md\nrename to docs/new-name.md\n" },
  { path: "scripts/release.sh", state: "unavailable", patch: null },
  { path: "docs/hostile.md", state: "complete", patch: HOSTILE_PATCH },
];

/** Thirty more small files: the section's second page (25 rows a page), so the selected file may be on a later one. */
export const MANY = 30;
export const manyFiles = (): GitHubFile[] =>
  Array.from({ length: MANY }, (_, i) => ({ path: `src/generated/part-${String(i).padStart(2, "0")}.ts`, previousPath: null, status: "added", additions: 2, deletions: 0 }));
export const manyDiff = (): GitHubDiff[] =>
  manyFiles().map((file, i) => ({
    path: file.path, state: "complete" as const,
    patch: patchOf(file.path, [hunk(1, 1, "", added([`export const part${i} = ${i};`, `export const label${i} = "part ${i}";`]))], ["new file mode 100644"]),
  }));

/** One big patch (about 1,800 rows, under the 64 KiB bound) for scrolling. */
export const BIG_PATH = "src/big/table.ts";
export const BIG_ROWS = 1_700;
export const bigFile = (): GitHubFile => ({ path: BIG_PATH, previousPath: null, status: "added", additions: BIG_ROWS, deletions: 0 });
export const bigDiff = (): GitHubDiff => ({
  path: BIG_PATH, state: "complete",
  patch: patchOf(BIG_PATH, [hunk(1, 1, "", added(Array.from({ length: BIG_ROWS }, (_, i) => `export const row${i} = ${i};`)))], ["new file mode 100644"]),
});
